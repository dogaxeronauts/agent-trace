"""
OpenAI Agents SDK → our Turn model, through the SDK's own tracing API:
``agents.add_trace_processor(TracingProcessor)``. Every run reports its trace /
spans to every registered processor, so nothing in the app changes.

  trace (one ``Runner.run``)                 → turn   (key = trace id, session = RunConfig.group_id)
  generation span                            → generation (message delta, model, usage)
  function span                              → tool, keyed by the model's tool-call id
  handoff span                               → tool (the ``transfer_to_*`` call) with the
                                               receiving agent as a subagent under it
  agent span under a function span           → subagent under that tool (``Agent.as_tool``)
  first agent span                           → the turn itself
"""

from __future__ import annotations

import threading
import types
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Optional

from .._util import first_str, get, jsonable, parse_json_maybe, text_of, to_ms
from ..runtime import tracer_for
from ..tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, TurnHandle, Usage, make_usage
from ._common import HistoryTrimmer

AGENT = "openai-agents"


@dataclass
class _Span:
    kind: str
    parent_id: Optional[str]
    scope: Optional[Scope] = None
    gen: Optional[GenerationHandle] = None
    tool: Optional[ToolHandle] = None
    #: Agent spans hosted as a subagent: the scope to close and the tool that carries it.
    sub: Optional[SubagentScope] = None
    host_tool: Optional[ToolHandle] = None
    host_output: Any = None


@dataclass
class _Trace:
    turn: TurnHandle
    spans: dict[str, _Span] = field(default_factory=dict)
    #: Latest generation per scope (id(scope)) — owner of the next tool calls.
    last_gen: dict[int, GenerationHandle] = field(default_factory=dict)
    consumed: set[str] = field(default_factory=set)
    #: Handoff target agent name → (tool carrying the subagent, scope the handoff happened in).
    handoffs: dict[str, tuple[ToolHandle, Scope]] = field(default_factory=dict)
    last_text: Optional[str] = None
    prompt_set: bool = False
    has_root_agent: bool = False
    first_turn: bool = True


def _kind(span: Any) -> str:
    data = get(span, "span_data")
    kind = first_str(get(data, "type")) or "custom"
    if kind == "custom":
        name = first_str(get(get(data, "data"), "sdk_span_type"), get(data, "name"))
        return f"custom:{name or ''}"
    return kind


def _message(out: Any) -> dict[str, Any]:
    """First assistant message of a Chat Completions / Responses style output list."""
    items = out if isinstance(out, list) else [out]
    msg: dict[str, Any] = {"role": "assistant", "content": ""}
    texts: list[str] = []
    calls: list[Any] = []
    for item in items:
        if not isinstance(item, Mapping):
            t = text_of(item)
            if t:
                texts.append(t)
            continue
        content = item.get("content")
        if isinstance(content, str) and content:
            texts.append(content)
        elif isinstance(content, list):
            texts.extend(t for t in (text_of(get(p, "text")) for p in content) if t)
        if isinstance(item.get("tool_calls"), list):
            calls.extend(item["tool_calls"])
        if item.get("type") == "function_call":
            calls.append({"id": item.get("call_id"), "type": "function", "function": {"name": item.get("name"), "arguments": item.get("arguments")}})
    msg["content"] = "\n".join(texts)
    if calls:
        msg["tool_calls"] = jsonable(calls)
    return msg


def _clean_inputs(messages: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for m in messages if isinstance(messages, list) else []:
        if isinstance(m, Mapping):
            out.append({k: jsonable(v) for k, v in m.items() if v is not None})
        else:
            out.append({"role": "user", "content": text_of(m) or ""})
    return out


def _usage(raw: Any) -> Optional[Usage]:
    if not isinstance(raw, Mapping):
        return None
    details = raw.get("input_tokens_details")
    cached = int(get(details, "cached_tokens") or 0) if details is not None else 0
    inp = int(raw.get("input_tokens") or raw.get("prompt_tokens") or 0)
    return make_usage(max(0, inp - cached), raw.get("output_tokens") or raw.get("completion_tokens"), cached)


def _calls_of(gen: Optional[GenerationHandle]) -> list[dict[str, Any]]:
    if gen is None:
        return []
    calls = gen.gen.get("output", {}).get("tool_calls")
    return [c for c in calls if isinstance(c, dict)] if isinstance(calls, list) else []


def _call_name(call: Mapping[str, Any]) -> Optional[str]:
    return first_str(get(call.get("function"), "name"), call.get("name"))


class AgentTraceProcessor:
    """A ``TracingProcessor`` (duck-typed and also registered as its subclass at install)."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._traces: dict[str, _Trace] = {}
        self._history = HistoryTrimmer()

    # ------------------------------------------------------------ TracingProcessor

    def on_trace_start(self, trace: Any) -> None:
        def op() -> None:
            tid = str(get(trace, "trace_id"))
            if tid in self._traces:
                return
            tracer = tracer_for(AGENT)
            session = first_str(get(trace, "group_id"))
            meta: dict[str, Any] = {"framework": "openai-agents", "workflow": first_str(get(trace, "name")) or "Agent workflow"}
            if isinstance(get(trace, "metadata"), Mapping):
                meta["trace_metadata"] = jsonable(get(trace, "metadata"))
            turn = tracer.start_turn("", key=tid, session_id=session, metadata=meta)
            st = _Trace(turn)
            st.first_turn = self._history.first_turn_of((tracer.agent, turn.session_id))
            self._traces[tid] = st

        self._safe("traceStart", op)

    def on_trace_end(self, trace: Any) -> None:
        def op() -> None:
            st = self._traces.pop(str(get(trace, "trace_id")), None)
            if st is None:
                return
            for key in [id(st.turn)] + [id(s.sub) for s in st.spans.values() if s.sub is not None]:
                self._history.forget(key)
            st.turn.end(st.last_text)

        self._safe("traceEnd", op)

    def on_span_start(self, span: Any) -> None:
        self._safe("spanStart", lambda: self._span_start(span))

    def on_span_end(self, span: Any) -> None:
        self._safe("spanEnd", lambda: self._span_end(span))

    def shutdown(self) -> None:
        self._safe("shutdown", lambda: tracer_for(AGENT).flush(5.0))

    def force_flush(self) -> None:
        self._safe("flush", lambda: tracer_for(AGENT).flush(5.0))

    # ------------------------------------------------------------ spans

    def _span_start(self, span: Any) -> None:
        st = self._traces.get(str(get(span, "trace_id")))
        if st is None:
            return
        sid = str(get(span, "span_id"))
        kind = _kind(span)
        info = _Span(kind, first_str(get(span, "parent_id")))
        st.spans[sid] = info
        data = get(span, "span_data")
        start = to_ms(get(span, "started_at"))
        if kind == "agent":
            self._agent_start(st, info, sid, first_str(get(data, "name")) or "agent", start)
        elif kind == "generation":
            scope = self._scope_of(st, info.parent_id)
            info.scope = scope
            info.gen = scope.start_generation(model=first_str(get(data, "model")), start_ms=start, extra={"provider": "openai-agents"})
            st.last_gen[id(scope)] = info.gen
        elif kind == "function":
            scope = self._scope_of(st, info.parent_id)
            info.scope = scope
            name = first_str(get(data, "name")) or "tool"
            owner = st.last_gen.get(id(scope))
            call_id = next(
                (c["id"] for c in _calls_of(owner) if isinstance(c.get("id"), str) and c["id"] not in st.consumed and _call_name(c) == name),
                None,
            )
            if call_id:
                st.consumed.add(call_id)
            mcp = get(data, "mcp_data")
            info.tool = scope.start_tool(
                name,
                None,
                id=call_id,
                server=first_str(get(mcp, "server")) if isinstance(mcp, Mapping) else None,
                start_ms=start,
                generation=owner,
            )

    def _span_end(self, span: Any) -> None:
        st = self._traces.get(str(get(span, "trace_id")))
        if st is None:
            return
        sid = str(get(span, "span_id"))
        info = st.spans.get(sid)
        if info is None:
            return
        data = get(span, "span_data")
        end = to_ms(get(span, "ended_at"))
        error = get(span, "error")
        err_text = first_str(get(error, "message")) if error is not None else None
        if info.kind == "generation" and info.gen is not None and info.scope is not None:
            self._generation_end(st, info, data, end, err_text)
        elif info.kind == "function" and info.tool is not None:
            info.tool.set_input(parse_json_maybe(get(data, "input")))
            if err_text:
                info.tool.fail(err_text, end_ms=end)
            else:
                info.tool.end(jsonable(parse_json_maybe(get(data, "output"))), end_ms=end)
        elif info.kind == "handoff":
            self._handoff_end(st, info, span, data)
        elif info.kind == "agent" and info.sub is not None:
            out = None
            last = st.last_gen.get(id(info.sub))
            if last is not None:
                out = last.gen.get("output", {}).get("content") or None
            if err_text:
                info.sub.end(error=err_text, end_ms=end)
            else:
                info.sub.end(out, end_ms=end)
            if info.host_tool is not None and info.kind == "agent" and info.host_output is not None:
                info.host_tool.end(info.host_output, end_ms=end)

    def _generation_end(self, st: _Trace, info: _Span, data: Any, end: Optional[int], err_text: Optional[str]) -> None:
        assert info.gen is not None and info.scope is not None
        scope = info.scope
        full = _clean_inputs(get(data, "input"))
        keep_all = scope is st.turn and st.first_turn
        info.gen.set_input(self._history.new_messages(id(scope), full, keep_all=keep_all), delta=False)
        if not st.prompt_set and scope is st.turn:
            prompt = next((m.get("content") for m in reversed(full) if m.get("role") == "user"), None)
            if prompt is not None:
                st.turn.set_prompt(prompt)
                st.prompt_set = True
        if err_text:
            info.gen.fail(err_text, end_ms=end)
            return
        out = _message(get(data, "output"))
        info.gen.end(out, model=first_str(get(data, "model")), usage=_usage(get(data, "usage")), end_ms=end)
        if out.get("content"):
            st.last_text = str(out["content"])

    def _handoff_end(self, st: _Trace, info: _Span, span: Any, data: Any) -> None:
        to_agent = first_str(get(data, "to_agent"))
        scope = self._scope_of(st, info.parent_id)
        owner = st.last_gen.get(id(scope))
        calls = [c for c in _calls_of(owner) if isinstance(c.get("id"), str) and c["id"] not in st.consumed]
        wanted = f"transfer_to_{to_agent}".lower() if to_agent else ""
        call = next((c for c in calls if (_call_name(c) or "").lower() == wanted), calls[0] if calls else None)
        call_id = call["id"] if call else None
        if call_id:
            st.consumed.add(call_id)
        args = get(call.get("function"), "arguments") if call else None
        tool = scope.start_tool(
            (_call_name(call) if call else None) or f"handoff:{to_agent or 'agent'}",
            jsonable(parse_json_maybe(args)) if args not in (None, "") else {},
            id=call_id,
            start_ms=to_ms(get(span, "started_at")),
            generation=owner,
            extra={"handoff": {"from": first_str(get(data, "from_agent")), "to": to_agent}},
        )
        if to_agent:
            st.handoffs[to_agent] = (tool, scope)
        else:
            tool.end({"assistant": None}, end_ms=to_ms(get(span, "ended_at")))

    def _agent_start(self, st: _Trace, info: _Span, sid: str, name: str, start: Optional[int]) -> None:
        parent = st.spans.get(info.parent_id or "")
        # Agent.as_tool: the agent runs inside a function span.
        host = self._nearest(st, info.parent_id, ("function",))
        if host is not None and host.tool is not None and host.scope is not None:
            info.sub = host.scope.start_subagent(name, id=sid, type="agent-as-tool", start_ms=start, parent_tool=host.tool)
            info.scope = info.sub
            return
        if name in st.handoffs:
            tool, scope = st.handoffs.pop(name)
            info.sub = scope.start_subagent(name, id=sid, type="handoff", start_ms=start, parent_tool=tool)
            info.scope = info.sub
            info.host_tool = tool
            info.host_output = {"assistant": name}
            return
        if not st.has_root_agent:
            st.has_root_agent = True
            info.scope = st.turn
            st.turn.draft["metadata"]["agent_name"] = name
            return
        outer = info.parent_id and parent is not None and parent.kind != "agent"
        scope = self._scope_of(st, info.parent_id) if outer else st.turn
        info.sub = scope.start_subagent(name, id=sid, type="agent", start_ms=start)
        info.scope = info.sub

    def _nearest(self, st: _Trace, span_id: Optional[str], kinds: tuple[str, ...]) -> Optional[_Span]:
        """Nearest ancestor of one of ``kinds``, stopping at the first agent span."""
        hops = 0
        while span_id and hops < 64:
            s = st.spans.get(span_id)
            if s is None:
                return None
            if s.kind in kinds:
                return s
            if s.kind == "agent":
                return None
            span_id = s.parent_id
            hops += 1
        return None

    def _scope_of(self, st: _Trace, span_id: Optional[str]) -> Scope:
        """The scope of the nearest enclosing agent span (the turn when there is none)."""
        hops = 0
        while span_id and hops < 64:
            s = st.spans.get(span_id)
            if s is None:
                break
            if s.kind == "agent" and s.scope is not None:
                return s.scope
            span_id = s.parent_id
            hops += 1
        return st.turn

    def _safe(self, op: str, fn: Callable[[], None]) -> None:
        try:
            with self._lock:
                fn()
        except Exception as err:  # noqa: BLE001 - never break the app's run
            tracer_for(AGENT).report(f"openai-agents {op} failed: {type(err).__name__}: {err}")


def install(module: types.ModuleType) -> bool:
    """Registers one processor next to the SDK's own (``agents.add_trace_processor``)."""
    try:
        from agents.tracing.processor_interface import TracingProcessor
    except ImportError:  # an unrelated top-level ``agents`` package, or an SDK without tracing
        return False

    processor_cls = type("AgentTraceTracingProcessor", (AgentTraceProcessor, TracingProcessor), {})
    add: Any = getattr(module, "add_trace_processor", None)
    if not callable(add):
        from agents.tracing import add_trace_processor as add
    add(processor_cls())
    return True
