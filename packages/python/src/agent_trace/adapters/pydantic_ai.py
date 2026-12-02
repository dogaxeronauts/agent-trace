"""
Pydantic AI → our Turn model, through Pydantic AI's own capability hooks
(``pydantic_ai.capabilities.AbstractCapability``). The capability is added to every agent via
the framework's list of auto-injected infrastructure capabilities, so no application code changes.

  agent run (``wrap_run``) without an enclosing tool → turn (key = run_id, session = conversation_id)
  agent run inside another agent's tool              → subagent under that tool (agent-as-tool)
  model request (``wrap_model_request``)             → generation (message delta, model, usage)
  tool execution (``wrap_tool_execute``)             → tool, keyed by the model's tool_call_id

Nesting follows the asyncio context: a ``ContextVar`` holds the active run scope and tool.
"""

from __future__ import annotations

import asyncio
import contextvars
import threading
import types
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Optional, Sequence, Union

from .._util import first_str, get, jsonable, parse_json_maybe, text_of
from ..runtime import tracer_for
from ..tracer import Scope, SubagentScope, ToolHandle, TurnHandle, Usage, make_usage
from ._common import HistoryTrimmer

AGENT = "pydantic-ai"

RunScope = Union[TurnHandle, SubagentScope]


@dataclass(frozen=True)
class _Active:
    scope: Scope
    tool: Optional[ToolHandle] = None
    tool_scope: Optional[Scope] = None
    call_id: Optional[str] = None


_ACTIVE: contextvars.ContextVar[Optional[_Active]] = contextvars.ContextVar("agent_trace_pydantic_ai", default=None)
_HISTORY = HistoryTrimmer()
_LOCK = threading.RLock()


def _report(message: str) -> None:
    try:
        tracer_for(AGENT).report(message)
    except Exception:  # noqa: BLE001 - reporting is best effort
        return


def _guarded(what: str, fn: Callable[[], Any]) -> Any:
    try:
        with _LOCK:
            return fn()
    except Exception as err:  # noqa: BLE001 - tracing must never break the app
        _report(f"pydantic-ai {what} failed: {type(err).__name__}: {err}")
        return None


def _call_dict(part: Any) -> dict[str, Any]:
    args = get(part, "args")
    arguments = args if isinstance(args, str) else jsonable(args or {})
    return {
        "id": first_str(get(part, "tool_call_id")) or "",
        "type": "function",
        "function": {"name": first_str(get(part, "tool_name")) or "", "arguments": arguments if isinstance(arguments, str) else _dumps(arguments)},
    }


def _dumps(value: Any) -> str:
    import json

    return json.dumps(value, ensure_ascii=False, default=str)


def _response_message(response: Any) -> dict[str, Any]:
    """A ``ModelResponse`` as one assistant message."""
    text: list[str] = []
    thinking: list[str] = []
    calls: list[dict[str, Any]] = []
    for part in get(response, "parts") or []:
        kind = get(part, "part_kind")
        if kind == "text":
            text.append(first_str(get(part, "content")) or "")
        elif kind == "thinking":
            thinking.append(first_str(get(part, "content")) or "")
        elif kind in ("tool-call", "builtin-tool-call"):
            calls.append(_call_dict(part))
    msg: dict[str, Any] = {"role": "assistant", "content": "".join(text)}
    if calls:
        msg["tool_calls"] = calls
    if thinking:
        msg["thinking"] = "\n".join(thinking)
    return msg


def _request_messages(request: Any) -> list[dict[str, Any]]:
    """A ``ModelRequest`` as chat messages (one per part)."""
    out: list[dict[str, Any]] = []
    for part in get(request, "parts") or []:
        kind = get(part, "part_kind")
        if kind == "system-prompt":
            out.append({"role": "system", "content": text_of(get(part, "content")) or ""})
        elif kind == "user-prompt":
            out.append({"role": "user", "content": text_of(get(part, "content")) or ""})
        elif kind in ("tool-return", "builtin-tool-return"):
            content = get(part, "content")
            out.append({
                "role": "tool",
                "tool_call_id": first_str(get(part, "tool_call_id")) or "",
                "name": first_str(get(part, "tool_name")) or "",
                "content": content if isinstance(content, str) else jsonable(content),
            })
        elif kind == "retry-prompt":
            content = get(part, "content")
            body = content if isinstance(content, str) else jsonable(content)
            call_id = first_str(get(part, "tool_call_id"))
            if get(part, "tool_name") and call_id:
                out.append({"role": "tool", "tool_call_id": call_id, "name": first_str(get(part, "tool_name")) or "", "content": body})
            else:
                out.append({"role": "user", "content": body})
    return out


def _messages(history: Sequence[Any]) -> list[dict[str, Any]]:
    msgs: list[dict[str, Any]] = []
    instructions: Optional[str] = None
    for message in history:
        if get(message, "kind") == "response":
            msgs.append(_response_message(message))
        else:
            msgs.extend(_request_messages(message))
            instructions = first_str(get(message, "instructions")) or instructions
    if instructions:
        msgs.insert(0, {"role": "system", "content": instructions})
    return msgs


def _usage(response: Any) -> Optional[Usage]:
    usage = get(response, "usage")
    if usage is None:
        return None
    total_in = int(get(usage, "input_tokens") or 0)
    cache_read = int(get(usage, "cache_read_tokens") or 0)
    cache_write = int(get(usage, "cache_write_tokens") or 0)
    output = int(get(usage, "output_tokens") or 0)
    if not (total_in or output):
        return None
    return make_usage(max(0, total_in - cache_read - cache_write), output, cache_read, cache_write)


def _output(value: Any) -> Any:
    return value if isinstance(value, str) else jsonable(value)


def _capability_class(base: type) -> type:
    class AgentTraceCapability(base):  # type: ignore[misc, valid-type]
        """Observe-only capability: every hook calls the framework's handler unchanged."""

        _scope: Optional[RunScope] = None
        _requests: int = 0

        @classmethod
        def get_serialization_name(cls) -> Optional[str]:
            return None  # auto-injected infrastructure, not spec-constructible

        async def for_run(self, ctx: Any) -> Any:
            return type(self)()

        # ---- run -------------------------------------------------------------------------------

        def _open(self, ctx: Any) -> Optional[RunScope]:
            prompt = text_of(get(ctx, "prompt")) or ""
            agent = get(ctx, "agent")
            name = first_str(get(agent, "name")) or "agent"
            model = first_str(get(get(ctx, "model"), "model_name"))
            run_id = first_str(get(ctx, "run_id"))
            active = _ACTIVE.get()
            if active is None:
                session = first_str(get(ctx, "conversation_id"))
                return tracer_for(AGENT).start_turn(prompt, session_id=session, key=run_id, model=model, metadata={"agent": name})
            if active.tool is not None and active.tool_scope is not None:
                return active.tool_scope.start_subagent(
                    name, task=prompt, model=model, type="agent-as-tool", id=active.call_id or run_id, parent_tool=active.tool
                )
            return active.scope.start_subagent(name, task=prompt, model=model, type="agent", id=run_id)

        def _close(self, output: Any, error: Optional[BaseException]) -> None:
            scope = self._scope
            if scope is None or scope.is_ended:
                return
            if error is None:
                scope.end(_output(output))
            elif isinstance(error, (asyncio.CancelledError, KeyboardInterrupt)):
                scope.end(None, status="interrupted", error=error)
            else:
                scope.end(None, status="error", error=error)
            _HISTORY.forget(id(scope))

        async def wrap_run(self, ctx: Any, *, handler: Callable[[], Awaitable[Any]]) -> Any:
            self._scope = _guarded("run.start", lambda: self._open(ctx))
            token = _ACTIVE.set(_Active(scope=self._scope)) if self._scope is not None else None
            try:
                result = await handler()
            except BaseException as err:
                _guarded("run.error", lambda: self._close(None, err))
                raise
            finally:
                if token is not None:
                    _ACTIVE.reset(token)
            _guarded("run.end", lambda: self._close(get(result, "output"), None))
            return result

        # ---- model requests --------------------------------------------------------------------

        def _start_generation(self, ctx: Any, request_context: Any) -> Any:
            scope = self._scope
            if scope is None:
                return None
            self._requests += 1
            full = _messages(get(request_context, "messages") or [])
            keep_all = _HISTORY.first_turn_of(scope.session_id) if isinstance(scope, TurnHandle) else True
            msgs = _HISTORY.new_messages(id(scope), full, keep_all=keep_all)
            model = first_str(get(get(request_context, "model"), "model_name"))
            gen = scope.start_generation(model=model, request_id=f"{first_str(get(ctx, 'run_id')) or id(scope)}:{self._requests}")
            gen.set_input(msgs, delta=False)
            return gen

        async def wrap_model_request(self, ctx: Any, *, request_context: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
            gen = _guarded("model.start", lambda: self._start_generation(ctx, request_context))
            try:
                response = await handler(request_context)
            except BaseException as err:
                if gen is not None:
                    _guarded("model.error", lambda: gen.fail(err))
                raise
            if gen is not None:
                _guarded("model.end", lambda: gen.end(
                    _response_message(response),
                    model=first_str(get(response, "model_name")),
                    usage=_usage(response),
                    request_id=first_str(get(response, "provider_response_id")),
                    extra={k: v for k, v in (("finishReason", first_str(get(response, "finish_reason"))),) if v},
                ))
            return response

        # ---- tools -----------------------------------------------------------------------------

        async def wrap_tool_execute(self, ctx: Any, *, call: Any, tool_def: Any, args: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
            scope = self._scope
            call_id = first_str(get(call, "tool_call_id"))
            tool: Optional[ToolHandle] = None
            if scope is not None:
                raw = get(call, "args")
                tool_input = parse_json_maybe(raw) if isinstance(raw, str) else jsonable(raw if raw is not None else args)
                tool = _guarded("tool.start", lambda: scope.start_tool(first_str(get(call, "tool_name")) or "tool", tool_input, id=call_id))
            token = _ACTIVE.set(_Active(scope=scope, tool=tool, tool_scope=scope, call_id=call_id)) if scope is not None and tool is not None else None
            try:
                result = await handler(args)
            except BaseException as err:
                if tool is not None:
                    interrupted = isinstance(err, (asyncio.CancelledError, KeyboardInterrupt))
                    _guarded("tool.error", lambda: tool.fail(err, interrupt=interrupted))
                raise
            finally:
                if token is not None:
                    _ACTIVE.reset(token)
            if tool is not None:
                _guarded("tool.end", lambda: tool.end(_output(result)))
            return result

    AgentTraceCapability.__name__ = "AgentTraceCapability"
    AgentTraceCapability.__qualname__ = "AgentTraceCapability"
    return AgentTraceCapability


def install(module: types.ModuleType) -> bool:
    """Adds the tracing capability to ``pydantic_ai.agent._AUTO_INJECT_CAPABILITY_TYPES``."""
    current: Any = getattr(module, "_AUTO_INJECT_CAPABILITY_TYPES", None)
    if not isinstance(current, tuple):
        return False
    if any(getattr(t, "__name__", "") == "AgentTraceCapability" for t in current):
        return True
    from pydantic_ai.capabilities.abstract import AbstractCapability

    module._AUTO_INJECT_CAPABILITY_TYPES = (*current, _capability_class(AbstractCapability))  # type: ignore[attr-defined]
    return True
