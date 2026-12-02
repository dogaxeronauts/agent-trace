"""
LlamaIndex → our Turn model, through LlamaIndex's own instrumentation API:
one span handler and one event handler on the root dispatcher
(``llama_index.core.instrumentation.get_dispatcher()``).

  Workflow ``*.run`` span (FunctionAgent, ReActAgent, AgentWorkflow, …)
      without an enclosing run              → turn (key = run span id,
                                              session = start_event.memory.session_id)
      under a tool                          → subagent under that tool (agent-as-tool)
  LLMChatStart / LLMChatEnd events          → generation (message delta, model, usage)
  ``call_tool`` step span (ToolCall event)  → tool, keyed by the model's tool-call id
  ``*Tool.call/acall`` span outside a step  → tool (no model call id available)
  LLM call inside a tool without a run      → that tool becomes a subagent boundary
  ``StopEvent`` step output / failed step   → end of that run (workflow run spans never exit)
"""

from __future__ import annotations

import inspect
import threading
import types
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional, Union

from .._util import first_str, get, jsonable, text_of
from ..runtime import tracer_for
from ..tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, TurnHandle, Usage, make_usage
from ._common import HistoryTrimmer

AGENT = "llamaindex"

RunScope = Union[TurnHandle, SubagentScope]


@dataclass
class _Node:
    """One dispatcher span we keep (only those that matter for the tree)."""

    id: str
    parent: Optional[str]
    root: Optional[str]
    kind: str  # "run" | "tool" | "other"
    scope: Optional[RunScope] = None
    tool: Optional[ToolHandle] = None
    tool_scope: Optional[Scope] = None
    #: Subagent opened lazily when an LLM is called directly inside this tool.
    boundary: Optional[SubagentScope] = None
    name: str = ""
    call_id: Optional[str] = None


def _role(value: Any) -> str:
    role = get(value, "value") if not isinstance(value, str) else value
    return str(role or "user")


def _message(m: Any) -> dict[str, Any]:
    """A LlamaIndex ``ChatMessage`` as a ``{role, content, tool_calls?, tool_call_id?}`` dict."""
    if isinstance(m, Mapping):
        return {k: jsonable(v) for k, v in m.items() if v is not None}
    msg: dict[str, Any] = {"role": _role(get(m, "role")), "content": text_of(get(m, "content")) or ""}
    extra = get(m, "additional_kwargs")
    if isinstance(extra, Mapping):
        calls = extra.get("tool_calls")
        if calls:
            msg["tool_calls"] = jsonable(list(calls))
        call_id = first_str(extra.get("tool_call_id"))
        if call_id:
            msg["tool_call_id"] = call_id
        name = first_str(extra.get("name"))
        if name and msg["role"] == "tool":
            msg["name"] = name
    return msg


def _usage(response: Any) -> Optional[Usage]:
    for raw in (get(response, "additional_kwargs"), get(get(response, "raw"), "usage")):
        if raw is None:
            continue
        prompt = get(raw, "prompt_tokens", "input_tokens")
        completion = get(raw, "completion_tokens", "output_tokens")
        if prompt is not None or completion is not None:
            cached = get(get(raw, "prompt_tokens_details"), "cached_tokens") or 0
            return make_usage(max(0, int(prompt or 0) - int(cached)), completion, cached)
    return None


def _model_of(event: Any) -> Optional[str]:
    md = get(event, "model_dict")
    return first_str(get(md, "model"), get(md, "model_name")) if md is not None else None


def _method(span_id: str) -> str:
    """``FunctionAgent.run-<uuid>`` → ``FunctionAgent.run``."""
    # The dispatcher appends "-" + uuid4 (which itself contains four dashes).
    parts = span_id.split("-")
    return "-".join(parts[:-5]) if len(parts) > 5 else span_id


def _is_workflow(instance: Any) -> bool:
    for cls in type(instance).__mro__:
        if cls.__name__ == "Workflow" and cls.__module__.split(".")[0] in ("workflows", "llama_index"):
            return True
    return False


class LlamaIndexTracer:
    """Turns dispatcher spans + events into turns. Every entry point is guarded."""

    def __init__(self, report: Callable[[str], None]) -> None:
        self._lock = threading.RLock()
        self._report = report
        self._nodes: dict[str, _Node] = {}
        self._gens: dict[str, tuple[GenerationHandle, Scope]] = {}
        self._history = HistoryTrimmer()

    def _guard(self, what: str, fn: Callable[[], None]) -> None:
        try:
            with self._lock:
                fn()
        except Exception as err:  # noqa: BLE001 - tracing must never break the app
            self._report(f"llamaindex {what} failed: {type(err).__name__}: {err}")

    # ---- tree lookups ---------------------------------------------------------------------------

    def _enclosing(self, parent: Optional[str]) -> Optional[_Node]:
        """Nearest kept ancestor that is a run or a tool."""
        seen = 0
        while parent and seen < 512:
            node = self._nodes.get(parent)
            if node is None:
                return None
            if node.kind in ("run", "tool"):
                return node
            parent = node.parent
            seen += 1
        return None

    def _scope_for(self, parent: Optional[str]) -> Optional[Scope]:
        """Where a generation / tool under ``parent`` belongs (opens a tool boundary if needed)."""
        node = self._enclosing(parent)
        if node is None:
            return None
        if node.kind == "run":
            return node.scope
        if node.boundary is None and node.tool is not None and node.tool_scope is not None:
            node.boundary = node.tool_scope.start_subagent(
                node.name or "tool", type="agent-as-tool", id=f"{node.call_id or node.id}:llm", parent_tool=node.tool
            )
        return node.boundary

    # ---- spans ----------------------------------------------------------------------------------

    def span_enter(self, id_: str, bound_args: inspect.BoundArguments, instance: Any, parent_id: Optional[str]) -> None:
        def run() -> None:
            parent = self._nodes.get(parent_id) if parent_id else None
            root = parent.root if parent is not None else None
            method = _method(id_)
            args = bound_args.arguments if bound_args is not None else {}
            if method.endswith(".run") and _is_workflow(instance):
                self._enter_run(id_, parent_id, root, instance, args)
                return
            ev = args.get("ev")
            if ev is not None and type(ev).__name__ == "ToolCall" and parent is not None:
                self._enter_tool(id_, parent_id, root, first_str(get(ev, "tool_name")) or "tool", get(ev, "tool_kwargs"), first_str(get(ev, "tool_id")))
                return
            if parent is not None and method.rsplit(".", 1)[-1] in ("call", "acall") and "Tool" in method.split(".", 1)[0]:
                host = self._enclosing(parent_id)
                if host is None or host.kind != "tool":
                    name = first_str(get(get(instance, "metadata"), "name")) or method.split(".", 1)[0]
                    self._enter_tool(id_, parent_id, root, name, jsonable(args.get("kwargs") or {k: v for k, v in args.items() if k != "self"}), None)
                    return
            if parent is not None:
                self._nodes[id_] = _Node(id=id_, parent=parent_id, root=root, kind="other")

        self._guard("span.enter", run)

    def _enter_run(self, id_: str, parent_id: Optional[str], root: Optional[str], instance: Any, args: Mapping[str, Any]) -> None:
        start = args.get("start_event")
        prompt = get(start, "user_msg")
        prompt_text = _message(prompt)["content"] if prompt is not None and not isinstance(prompt, str) else (prompt or "")
        name = first_str(get(instance, "name")) or type(instance).__name__
        host = self._enclosing(parent_id) if parent_id else None
        if host is None:
            session = first_str(get(get(start, "memory"), "session_id"), get(start, "session_id"), get(start, "thread_id"))
            tracer = tracer_for(AGENT)
            turn = tracer.start_turn(prompt_text, session_id=session, key=id_, metadata={"workflow": type(instance).__name__, "agent": name})
            self._nodes[id_] = _Node(id=id_, parent=None, root=id_, kind="run", scope=turn, name=name)
            return
        if host.kind == "tool" and host.tool is not None and host.tool_scope is not None:
            sub = host.tool_scope.start_subagent(name, task=prompt_text, type="agent-as-tool", id=host.call_id or id_, parent_tool=host.tool)
        else:
            parent_scope = host.scope if host.scope is not None else None
            if parent_scope is None:
                return
            sub = parent_scope.start_subagent(name, task=prompt_text, type="subgraph", id=id_)
        self._nodes[id_] = _Node(id=id_, parent=parent_id, root=root, kind="run", scope=sub, name=name)

    def _enter_tool(self, id_: str, parent_id: Optional[str], root: Optional[str], name: str, args: Any, call_id: Optional[str]) -> None:
        scope = self._scope_for(parent_id)
        if scope is None:
            return
        handle = scope.start_tool(name, jsonable(args), id=call_id)
        self._nodes[id_] = _Node(id=id_, parent=parent_id, root=root, kind="tool", tool=handle, tool_scope=scope, name=name, call_id=call_id)

    def span_exit(self, id_: str, result: Any) -> None:
        def run() -> None:
            node = self._nodes.get(id_)
            if node is None:
                return
            if node.kind == "tool":
                self._end_tool(node, result)
            elif node.kind == "run" and node.scope is not None:
                self._end_run(node, result)

        self._guard("span.exit", run)

    def span_drop(self, id_: str, err: Optional[BaseException]) -> None:
        def run() -> None:
            node = self._nodes.get(id_)
            if node is None:
                return
            if node.kind == "tool":
                if node.boundary is not None and not node.boundary.is_ended:
                    node.boundary.end(None, status="error", error=err)
                if node.tool is not None:
                    node.tool.fail(err or "tool failed")
                return
            if node.kind == "run":
                self._end_run(node, None, error=err or "run failed")
                return
            # A failed workflow step ends its run.
            owner = self._nodes.get(node.parent) if node.parent else None
            if owner is not None and owner.kind == "run" and err is not None and not _is_cancel(err):
                self._end_run(owner, None, error=err)

        self._guard("span.drop", run)

    def _end_tool(self, node: _Node, result: Any) -> None:
        output = get(result, "tool_output") if type(result).__name__ == "ToolCallResult" else result
        content = first_str(get(output, "content")) if output is not None else None
        value: Any = content if content is not None else jsonable(get(output, "raw_output") if output is not None else result)
        if node.boundary is not None and not node.boundary.is_ended:
            node.boundary.end(value)
        if node.tool is None:
            return
        if bool(get(output, "is_error")):
            node.tool.fail(value or "tool error")
        else:
            node.tool.end(value)

    def _end_run(self, node: _Node, result: Any, *, error: Any = None) -> None:
        scope = node.scope
        if scope is None or scope.is_ended:
            return
        response = get(result, "response")
        output = _message(response)["content"] if response is not None else text_of(result)
        if isinstance(scope, TurnHandle):
            if error is not None:
                scope.end(output, status="error", error=error)
            else:
                scope.end(output)
            self._forget(node.id)
        elif error is not None:
            scope.end(output, status="error", error=error)
        else:
            scope.end(output)

    def _forget(self, root: str) -> None:
        for key in [k for k, n in self._nodes.items() if n.root == root]:
            node = self._nodes.pop(key)
            if node.scope is not None:
                self._history.forget(id(node.scope))
            if node.boundary is not None:
                self._history.forget(id(node.boundary))

    # ---- events ---------------------------------------------------------------------------------

    def event(self, event: Any) -> None:
        name = type(event).__name__
        if name not in ("LLMChatStartEvent", "LLMChatEndEvent", "WorkflowStepOutputEvent", "ExceptionEvent"):
            return

        def run() -> None:
            span_id = first_str(get(event, "span_id"))
            if not span_id:
                return
            if name == "LLMChatStartEvent":
                self._llm_start(span_id, event)
            elif name == "LLMChatEndEvent":
                self._llm_end(span_id, event)
            elif name == "WorkflowStepOutputEvent":
                self._step_output(span_id, get(event, "output"))

        self._guard(name, run)

    def _llm_start(self, span_id: str, event: Any) -> None:
        node = self._nodes.get(span_id)
        if node is None or span_id in self._gens:
            return
        scope = self._scope_for(node.parent)
        if scope is None:
            return
        full = [_message(m) for m in get(event, "messages") or []]
        keep_all = True
        if isinstance(scope, TurnHandle):
            keep_all = self._history.first_turn_of(scope.session_id)
        msgs = self._history.new_messages(id(scope), full, keep_all=keep_all)
        gen = scope.start_generation(model=_model_of(event), request_id=span_id)
        gen.set_input(msgs, delta=False)
        self._gens[span_id] = (gen, scope)

    def _llm_end(self, span_id: str, event: Any) -> None:
        entry = self._gens.pop(span_id, None)
        if entry is None:
            return
        gen, _ = entry
        response = get(event, "response")
        message = get(response, "message")
        if response is None or message is None:
            gen.fail("no response")
            return
        out = _message(message)
        out["role"] = "assistant"
        gen.end(out, usage=_usage(response))

    def _step_output(self, span_id: str, output: Any) -> None:
        if type(output).__name__ != "StopEvent" and not any(c.__name__ == "StopEvent" for c in type(output).__mro__):
            return
        step = self._nodes.get(span_id)
        owner = self._nodes.get(step.parent) if step is not None and step.parent else None
        if owner is None or owner.kind != "run":
            return
        self._end_run(owner, get(output, "result") if get(output, "result") is not None else output)


def _is_cancel(err: BaseException) -> bool:
    return type(err).__name__ in ("CancelledError", "WorkflowCancelledByUser")


def _handler_classes(tracer: LlamaIndexTracer) -> tuple[Any, Any]:
    from llama_index.core.instrumentation.event_handlers import BaseEventHandler
    from llama_index.core.instrumentation.span_handlers import BaseSpanHandler

    class AgentTraceSpanHandler(BaseSpanHandler[Any]):  # type: ignore[misc, valid-type]
        """Forwards span lifecycle to ``LlamaIndexTracer``; keeps no spans of its own."""

        @classmethod
        def class_name(cls) -> str:
            return "AgentTraceSpanHandler"

        def span_enter(self, id_: str, bound_args: inspect.BoundArguments, instance: Optional[Any] = None, parent_id: Optional[str] = None, tags: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
            tracer.span_enter(id_, bound_args, instance, parent_id)

        def span_exit(self, id_: str, bound_args: inspect.BoundArguments, instance: Optional[Any] = None, result: Optional[Any] = None, **kwargs: Any) -> None:
            tracer.span_exit(id_, result)

        def span_drop(self, id_: str, bound_args: inspect.BoundArguments, instance: Optional[Any] = None, err: Optional[BaseException] = None, **kwargs: Any) -> None:
            tracer.span_drop(id_, err)

        def new_span(self, id_: str, bound_args: inspect.BoundArguments, instance: Optional[Any] = None, parent_span_id: Optional[str] = None, tags: Optional[dict[str, Any]] = None, **kwargs: Any) -> None:
            return None

        def prepare_to_exit_span(self, id_: str, bound_args: inspect.BoundArguments, instance: Optional[Any] = None, result: Optional[Any] = None, **kwargs: Any) -> None:
            return None

        def prepare_to_drop_span(self, id_: str, bound_args: inspect.BoundArguments, instance: Optional[Any] = None, err: Optional[BaseException] = None, **kwargs: Any) -> None:
            return None

    class AgentTraceEventHandler(BaseEventHandler):  # type: ignore[misc]
        @classmethod
        def class_name(cls) -> str:
            return "AgentTraceEventHandler"

        def handle(self, event: Any, **kwargs: Any) -> None:
            tracer.event(event)

    return AgentTraceSpanHandler, AgentTraceEventHandler


def install(module: types.ModuleType) -> bool:
    """Adds one span handler and one event handler to LlamaIndex's root dispatcher."""
    get_dispatcher: Any = getattr(module, "get_dispatcher", None)
    if not callable(get_dispatcher):
        return False
    tracer = LlamaIndexTracer(tracer_for(AGENT).report)
    span_cls, event_cls = _handler_classes(tracer)
    dispatcher = get_dispatcher()
    dispatcher.add_span_handler(span_cls())
    dispatcher.add_event_handler(event_cls())
    return True


__all__ = ["LlamaIndexTracer", "install"]
