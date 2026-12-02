"""
LangChain / LangGraph (Python) → our Turn model, through LangChain's own
callback API. A ``BaseCallbackHandler`` is registered process-wide with
``langchain_core.tracers.context.register_configure_hook`` (inheritable), so
every run — chains, graphs, models, tools — reports to it with no app change.
Port of ``src/adapters/langchain.ts``:

  top-level run (graph / chain / bare model call)  → turn  (key = root run id)
  LangGraph thread_id / session_id                 → session
  chat model / LLM run                             → generation (message delta only)
  tool run                                         → tool, owned by the generation that called it,
                                                     keyed by the model's tool-call id (stable)
  LangGraph subgraph (deeper checkpoint_ns)        → subagent
  model calls inside a tool (agent-as-tool)        → subagent under that tool
"""

from __future__ import annotations

import re
import threading
import types
import uuid
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Sequence

from langchain_core.callbacks.base import BaseCallbackHandler

from .._util import error_message, first_str, get, jsonable, parse_json_maybe
from ..runtime import tracer_for
from ..tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, TurnHandle, Usage, make_usage

_ROLES = {"human": "user", "ai": "assistant", "system": "system", "tool": "tool", "function": "tool", "developer": "system"}
_GENERIC_CHAIN = re.compile(r"^(LangGraph|chain|Runnable\w*|__start__|__end__)$")
_GRAPH_IDS = re.compile(r"langgraph|Pregel|StateGraph", re.IGNORECASE)


def to_chat_message(m: Any) -> dict[str, Any]:
    """BaseMessage (or dict / str) → plain, JSON-safe chat message."""
    if isinstance(m, str):
        return {"role": "user", "content": m}
    if isinstance(m, Mapping):
        kind = first_str(m.get("type"), m.get("role"))
        content = m.get("content", "")
        out: dict[str, Any] = {"role": _ROLES.get(kind or "", kind or "user"), "content": jsonable(content if content is not None else "")}
        calls = m.get("tool_calls")
        tool_call_id = m.get("tool_call_id")
        name = m.get("name")
    else:
        kind = first_str(getattr(m, "type", None), getattr(m, "role", None))
        content = getattr(m, "content", "")
        out = {"role": _ROLES.get(kind or "", kind or "user"), "content": jsonable(content if content is not None else "")}
        calls = getattr(m, "tool_calls", None)
        tool_call_id = getattr(m, "tool_call_id", None)
        name = getattr(m, "name", None)
    if isinstance(calls, list) and calls:
        out["tool_calls"] = [
            {"id": get(c, "id"), "name": get(c, "name"), "args": jsonable(get(c, "args"))} if isinstance(c, Mapping) or hasattr(c, "id") else jsonable(c)
            for c in calls
        ]
    if isinstance(tool_call_id, str) and tool_call_id:
        out["tool_call_id"] = tool_call_id
    if isinstance(name, str) and name:
        out["name"] = name
    return out


def _usage_of(message: Any, llm_output: Any) -> Optional[Usage]:
    um = get(message, "usage_metadata")
    if isinstance(um, Mapping):
        details = um.get("input_token_details") or {}
        cache_read = int(details.get("cache_read") or 0) if isinstance(details, Mapping) else 0
        cache_write = int(details.get("cache_creation") or 0) if isinstance(details, Mapping) else 0
        return make_usage(max(0, int(um.get("input_tokens") or 0) - cache_read - cache_write), um.get("output_tokens"), cache_read, cache_write)
    if isinstance(llm_output, Mapping):
        t = llm_output.get("token_usage") or llm_output.get("usage") or llm_output.get("tokenUsage")
        if isinstance(t, Mapping):
            return make_usage(
                t.get("prompt_tokens") or t.get("input_tokens") or t.get("promptTokens"),
                t.get("completion_tokens") or t.get("output_tokens") or t.get("completionTokens"),
            )
    return None


def _name_of(serialized: Any, run_name: Any, fallback: str) -> str:
    if isinstance(run_name, str) and run_name:
        return run_name
    if isinstance(serialized, Mapping):
        if isinstance(serialized.get("name"), str) and serialized["name"]:
            return str(serialized["name"])
        ids = serialized.get("id")
        if isinstance(ids, list) and ids:
            return str(ids[-1])
    return fallback


def _ns_of(metadata: Optional[Mapping[str, Any]]) -> Optional[str]:
    if not isinstance(metadata, Mapping):
        return None
    return first_str(metadata.get("langgraph_checkpoint_ns"), metadata.get("checkpoint_ns"))


def _tool_output(output: Any) -> Any:
    """Tool results arrive as ToolMessage / Command / plain values."""
    if getattr(output, "tool_call_id", None) is not None and hasattr(output, "content"):
        return jsonable(output.content)
    return jsonable(output)


def _last_ai_text(outputs: Any) -> Any:
    msgs = get(outputs, "messages")
    if isinstance(msgs, Sequence) and not isinstance(msgs, str):
        for m in reversed(list(msgs)):
            cm = to_chat_message(m)
            if cm["role"] == "assistant" and cm["content"] not in ("", None):
                return cm["content"]
    if isinstance(outputs, Mapping):
        for k in ("output", "answer", "result"):
            if k in outputs:
                return jsonable(outputs[k])
    return jsonable(outputs)


def _prompt_of(inputs: Any) -> Any:
    msgs = get(inputs, "messages")
    if isinstance(msgs, Sequence) and not isinstance(msgs, str):
        for m in reversed(list(msgs)):
            cm = to_chat_message(m)
            if cm["role"] == "user":
                return cm["content"]
    if isinstance(inputs, Mapping):
        for k in ("input", "question", "query"):
            if k in inputs:
                return jsonable(inputs[k])
    return jsonable(inputs)


@dataclass
class _Run:
    id: str
    kind: str  # "chain" | "llm" | "tool"
    name: str
    parent: Optional["_Run"]
    turn: TurnHandle
    ns: Optional[str]
    boundary: bool = False
    sub: Optional[SubagentScope] = None
    gen: Optional[GenerationHandle] = None
    tool: Optional[ToolHandle] = None
    call_id: Optional[str] = None


class AgentTraceCallbackHandler(BaseCallbackHandler):
    """One shared instance for the whole process; LangChain calls it synchronously (``run_inline``)."""

    name = "agent_trace"
    raise_error = False
    run_inline = True

    def __init__(self) -> None:
        super().__init__()
        self._lock = threading.RLock()
        self._runs: dict[str, _Run] = {}
        #: Per session: how many history messages earlier turns already stored.
        self._session_seen: dict[str, int] = {}
        #: tool_call id → generation that requested it.
        self._call_owner: dict[str, GenerationHandle] = {}

    def __deepcopy__(self, memo: dict[int, Any]) -> "AgentTraceCallbackHandler":
        return self

    def __copy__(self) -> "AgentTraceCallbackHandler":
        return self

    # ------------------------------------------------------------- chains

    def on_chain_start(self, serialized: Any, inputs: Any, *, run_id: uuid.UUID, parent_run_id: Optional[uuid.UUID] = None, tags: Any = None, metadata: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        def op() -> None:
            name = _name_of(serialized, kwargs.get("name"), "chain")
            rid = str(run_id)
            parent = self._runs.get(str(parent_run_id)) if parent_run_id else None
            if parent is None:
                turn = self._open_turn(name, serialized, inputs, rid, metadata)
                self._runs[rid] = _Run(rid, "chain", name, None, turn, _ns_of(metadata))
                return
            run = _Run(rid, "chain", name, parent, parent.turn, _ns_of(metadata))
            self._runs[rid] = run
            self._mark_subgraph(run)

        self._safe("chainStart", op)

    def on_chain_end(self, outputs: Any, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        self._safe("chainEnd", lambda: self._close_run(str(run_id), output=outputs))

    def on_chain_error(self, error: BaseException, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        self._safe("chainError", lambda: self._close_run(str(run_id), error=error))

    # ------------------------------------------------------------- models

    def on_chat_model_start(self, serialized: Any, messages: list[list[Any]], *, run_id: uuid.UUID, parent_run_id: Optional[uuid.UUID] = None, tags: Any = None, metadata: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        def op() -> None:
            batch = messages[0] if messages else []
            self._start_model(serialized, [to_chat_message(m) for m in batch], str(run_id), parent_run_id, kwargs, metadata)

        self._safe("chatModelStart", op)

    def on_llm_start(self, serialized: Any, prompts: list[str], *, run_id: uuid.UUID, parent_run_id: Optional[uuid.UUID] = None, tags: Any = None, metadata: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        self._safe(
            "llmStart",
            lambda: self._start_model(serialized, [{"role": "user", "content": p} for p in prompts or []], str(run_id), parent_run_id, kwargs, metadata),
        )

    def on_llm_end(self, response: Any, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        def op() -> None:
            rid = str(run_id)
            run = self._runs.get(rid)
            if run is None or run.gen is None:
                return
            generations = get(response, "generations") or []
            first = generations[0][0] if generations and generations[0] else None
            message = get(first, "message")
            out = to_chat_message(message) if message is not None else {"role": "assistant", "content": get(first, "text") or ""}
            for c in out.get("tool_calls") or []:
                if isinstance(c, Mapping) and isinstance(c.get("id"), str) and c["id"]:
                    self._call_owner[c["id"]] = run.gen
            meta = get(message, "response_metadata") or {}
            meta = meta if isinstance(meta, Mapping) else {}
            extra: dict[str, Any] = {}
            if meta.get("finish_reason"):
                extra["finish_reason"] = meta["finish_reason"]
            run.gen.end(
                out,
                model=first_str(meta.get("model_name"), meta.get("model")),
                usage=_usage_of(message, get(response, "llm_output")),
                request_id=first_str(get(message, "id")),
                extra=extra or None,
            )
            self._close_run(rid)

        self._safe("llmEnd", op)

    def on_llm_error(self, error: BaseException, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        def op() -> None:
            run = self._runs.get(str(run_id))
            if run is not None and run.gen is not None:
                run.gen.fail(error)
            self._close_run(str(run_id), error=error)

        self._safe("llmError", op)

    # ------------------------------------------------------------- tools

    def on_tool_start(self, serialized: Any, input_str: str, *, run_id: uuid.UUID, parent_run_id: Optional[uuid.UUID] = None, tags: Any = None, metadata: Optional[dict[str, Any]] = None, inputs: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
        def op() -> None:
            name = _name_of(serialized, kwargs.get("name"), "tool")
            rid = str(run_id)
            call_id = first_str(kwargs.get("tool_call_id"))
            parent = self._runs.get(str(parent_run_id)) if parent_run_id else None
            tool_input = inputs if inputs is not None else parse_json_maybe(input_str)
            turn = parent.turn if parent is not None else self._open_turn(name, serialized, tool_input, rid, metadata)
            run = _Run(rid, "tool", name, parent, turn, _ns_of(metadata), call_id=call_id)
            self._runs[rid] = run
            self._mark_subgraph(run)
            scope = self._scope_of(run)
            owner = self._call_owner.get(call_id) if call_id else None
            run.tool = scope.start_tool(name, tool_input, id=call_id, generation=owner)

        self._safe("toolStart", op)

    def on_tool_end(self, output: Any, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        def op() -> None:
            run = self._runs.get(str(run_id))
            if run is None or run.tool is None:
                return
            out = _tool_output(output)
            if run.sub is not None:
                run.sub.end(out)
            run.tool.end(out)
            self._close_run(str(run_id), output=output)

        self._safe("toolEnd", op)

    def on_tool_error(self, error: BaseException, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        def op() -> None:
            run = self._runs.get(str(run_id))
            if run is not None:
                if run.sub is not None:
                    run.sub.end(error=error)
                if run.tool is not None:
                    run.tool.fail(error, interrupt="Interrupt" in type(error).__name__)
            self._close_run(str(run_id), error=error)

        self._safe("toolError", op)

    def on_custom_event(self, name: str, data: Any, *, run_id: uuid.UUID, **kwargs: Any) -> None:
        def op() -> None:
            run = self._runs.get(str(run_id))
            if run is not None:
                self._scope_of(run).event(name, data if isinstance(data, Mapping) else {"data": data})

        self._safe("customEvent", op)

    # ------------------------------------------------------------- internals

    def _start_model(self, serialized: Any, messages: list[dict[str, Any]], rid: str, parent_run_id: Optional[uuid.UUID], kwargs: Mapping[str, Any], metadata: Optional[Mapping[str, Any]]) -> None:
        parent = self._runs.get(str(parent_run_id)) if parent_run_id else None
        name = _name_of(serialized, kwargs.get("name"), "llm")
        turn = parent.turn if parent is not None else self._open_turn(name, serialized, {"messages": messages}, rid, metadata, messages)
        run = _Run(rid, "llm", name, parent, turn, _ns_of(metadata))
        self._runs[rid] = run
        self._mark_subgraph(run)
        scope = self._scope_of(run)
        params = kwargs.get("invocation_params") or {}
        params = params if isinstance(params, Mapping) else {}
        meta = metadata or {}
        model = first_str(params.get("model"), params.get("model_name"), meta.get("ls_model_name"))
        run.gen = scope.start_generation(messages=messages, model=model, extra={"provider": first_str(meta.get("ls_provider")) or name})

    def _open_turn(self, name: str, serialized: Any, inputs: Any, rid: str, metadata: Optional[Mapping[str, Any]], messages: Optional[list[dict[str, Any]]] = None) -> TurnHandle:
        meta = metadata or {}
        configurable = meta.get("configurable") if isinstance(meta.get("configurable"), Mapping) else {}
        thread = first_str(meta.get("thread_id"), configurable.get("thread_id"), meta.get("session_id"), meta.get("conversation_id"))
        ids = ".".join(str(i) for i in serialized.get("id", [])) if isinstance(serialized, Mapping) and isinstance(serialized.get("id"), list) else ""
        graph = thread is not None or name == "LangGraph" or bool(_GRAPH_IDS.search(ids)) or any(str(k).startswith("langgraph_") for k in meta)
        tracer = tracer_for("langgraph" if graph else "langchain")
        if messages is not None:
            prompt: Any = next((m["content"] for m in reversed(messages) if m.get("role") == "user"), "")
        else:
            prompt = _prompt_of(inputs)
        turn = tracer.start_turn(prompt, key=rid, session_id=thread, metadata={"framework": "langgraph" if graph else "langchain", "root_run": name})
        turn.seen = self._session_seen.get(f"{tracer.agent}\0{turn.session_id}", 0)
        return turn

    def _mark_subgraph(self, run: _Run) -> None:
        """A run deeper in LangGraph's checkpoint namespace marks the ancestor chain hosting its subgraph."""
        if not run.ns:
            return
        parts = run.ns.split("|")
        if len(parts) < 2:
            return
        host = "|".join(parts[:-1])
        top: Optional[_Run] = None
        r = run.parent
        while r is not None:
            # A graph invoked inside a tool belongs to that tool (agent-as-tool), not to the node above it.
            if r.kind == "tool":
                r.boundary = True
                return
            if r.kind == "chain" and r.ns == host:
                top = r
            r = r.parent
        if top is not None:
            top.boundary = True

    def _scope_of(self, run: _Run) -> Scope:
        """Where a run's generations / tools belong: the turn, a subgraph or an agent-as-tool subagent."""
        via = run
        r = run.parent
        while r is not None:
            if r.kind == "tool" and run.kind == "llm":
                r.boundary = True
            if r.boundary:
                return self._subagent_of(r, via)
            via = r
            r = r.parent
        return run.turn

    def _subagent_of(self, host: _Run, via: _Run) -> SubagentScope:
        if host.sub is not None:
            return host.sub
        outer = self._scope_of(host)
        name = via.name if host.kind == "tool" and via.kind == "chain" and not _GENERIC_CHAIN.match(via.name) else host.name
        host.sub = outer.start_subagent(
            name,
            id=host.call_id or host.id,
            type="agent-as-tool" if host.kind == "tool" else "subgraph",
            parent_tool=host.tool if host.kind == "tool" else None,
        )
        return host.sub

    def _close_run(self, rid: str, *, output: Any = None, error: Optional[BaseException] = None) -> None:
        run = self._runs.pop(rid, None)
        if run is None:
            return
        if run.kind == "chain" and run.sub is not None:
            if error is not None:
                run.sub.end(error=error)
            else:
                run.sub.end(_last_ai_text(output))
        if run.parent is not None:
            return
        # Root run finished: the turn ends with it.
        turn = run.turn
        if turn.is_ended:
            return
        self._session_seen[f"{turn.tracer.agent}\0{turn.session_id}"] = turn.seen
        if error is not None:
            if "Interrupt" in type(error).__name__:
                turn.end(error_message(error), status="interrupted")
            else:
                turn.end(error=error)
        elif run.kind == "chain":
            turn.end(_last_ai_text(output))
        elif output is not None:
            turn.end(_tool_output(output))
        else:
            turn.end(run.gen.gen["output"].get("content") if run.gen is not None else None)
        gens = turn.draft["generations"]
        for cid, owner in list(self._call_owner.items()):
            if any(owner.gen is g for g in gens):
                del self._call_owner[cid]

    def _safe(self, op: str, fn: Any) -> None:
        try:
            with self._lock:
                fn()
        except Exception as err:  # noqa: BLE001 - never break the app's run
            tracer_for("langgraph").report(f"langchain {op} failed: {type(err).__name__}: {err}")


_handler: Optional[AgentTraceCallbackHandler] = None


def handler() -> AgentTraceCallbackHandler:
    global _handler
    if _handler is None:
        _handler = AgentTraceCallbackHandler()
    return _handler


def install(module: types.ModuleType) -> bool:
    """Registers the handler for every run (``ContextVar`` default ⇒ visible in every thread and task)."""
    from langchain_core.tracers.context import register_configure_hook

    var: ContextVar[Optional[BaseCallbackHandler]] = ContextVar("agent_trace_langchain_handler", default=handler())
    register_configure_hook(var, True)
    return True
