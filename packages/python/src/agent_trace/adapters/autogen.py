"""
AutoGen AgentChat (>= 0.4) → our Turn model, through AutoGen's own event loggers plus its
task-runner entry points (``run`` / ``run_stream`` of agents and teams):

  ``run`` / ``run_stream`` without an enclosing run   → turn (session = task message metadata
                                                        thread_id / session_id / conversation_id)
  ``run`` / ``run_stream`` of an agent used as a tool → subagent under that tool (AgentTool / TeamTool)
  ``autogen_core.events``  LLMStreamStart/End, LLMCall → generation (messages delta, usage, output)
  ``autogen_agentchat.events`` ToolCallRequestEvent   → tools, keyed by the model's FunctionCall.id
  ``autogen_agentchat.events`` ToolCallExecutionEvent → tool results / errors by call_id
  LLM call while a tool runs (no nested agent run)    → that tool becomes a subagent boundary

Log records are taken by a logger *filter*, which also keeps the application's own logging
exactly as configured: records below the level the app had set are not passed on.
Nesting follows the asyncio context (a ``ContextVar`` holds the active run).
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import logging
import threading
import types
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Callable, Optional, Sequence, Union

from .._util import first_str, get, jsonable, now_ms, parse_json_maybe, text_of
from ..runtime import tracer_for
from ..tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, TurnHandle, make_usage
from ._common import HistoryTrimmer

AGENT = "autogen"

RunScope = Union[TurnHandle, SubagentScope]
_PATCHED = "__agent_trace_wrapped__"
_SESSION_KEYS = ("thread_id", "session_id", "conversation_id")


@dataclass
class _OpenTool:
    name: str
    handle: ToolHandle
    claimed: bool = False
    boundary: Optional[SubagentScope] = None


@dataclass
class _Run:
    """One traced agent/team run."""

    owner: int
    scope: RunScope
    model: Optional[str]
    tools: dict[str, _OpenTool] = field(default_factory=dict)
    gen: Optional[tuple[GenerationHandle, Scope]] = None
    requests: int = 0
    #: When the run last became ready to call the model (run start, last model answer, tool results).
    #: AutoGen logs LLMStreamStart on the first chunk, so this is the closer request start.
    ready_ms: int = field(default_factory=now_ms)
    #: Start of the newest tool in this run; a later model request never starts before it, so
    #: sibling order is causal even when a tool finishes within the same millisecond.
    last_tool_ms: int = 0


_ACTIVE: contextvars.ContextVar[Optional[_Run]] = contextvars.ContextVar("agent_trace_autogen", default=None)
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
        _report(f"autogen {what} failed: {type(err).__name__}: {err}")
        return None


# ---- value helpers -------------------------------------------------------------------------------


def _task_messages(task: Any) -> list[Any]:
    if task is None or isinstance(task, str):
        return []
    if isinstance(task, (list, tuple)):
        return list(task)
    return [task]


def _prompt(task: Any) -> str:
    if isinstance(task, str):
        return task
    return "\n".join(t for t in (_message_text(m) for m in _task_messages(task)) if t)


def _message_text(message: Any) -> str:
    to_text = getattr(message, "to_text", None)
    if callable(to_text):
        try:
            return str(to_text())
        except Exception:  # noqa: BLE001 - fall back to the raw content
            pass
    return text_of(get(message, "content")) or ""


def _session(task: Any) -> Optional[str]:
    for message in _task_messages(task):
        meta = get(message, "metadata")
        if isinstance(meta, dict):
            found = first_str(*(meta.get(k) for k in _SESSION_KEYS))
            if found:
                return found
    return None


def _model_of(runner: Any) -> Optional[str]:
    client = get(runner, "_model_client", "model_client")
    create_args = get(client, "_create_args")
    if isinstance(create_args, dict):
        found = first_str(create_args.get("model"))
        if found:
            return found
    return first_str(get(client, "model"))


def _output(result: Any) -> Optional[str]:
    messages = list(get(result, "messages") or [])
    return _message_text(messages[-1]) if messages else None


def _assistant_message(response: Any) -> dict[str, Any]:
    """A ``CreateResult.model_dump()`` as one assistant message."""
    content = get(response, "content")
    msg: dict[str, Any] = {"role": "assistant", "content": content if isinstance(content, str) else ""}
    if isinstance(content, list):
        msg["tool_calls"] = [
            {
                "id": first_str(get(c, "id")) or "",
                "type": "function",
                "function": {"name": first_str(get(c, "name")) or "", "arguments": first_str(get(c, "arguments")) or "{}"},
            }
            for c in content
        ]
    thought = first_str(get(response, "thought"))
    if thought:
        msg["thinking"] = thought
    return msg


# ---- runs ----------------------------------------------------------------------------------------


def _open_run(runner: Any, task: Any) -> Optional[_Run]:
    active = _ACTIVE.get()
    owner = id(runner)
    if active is not None and active.owner == owner:
        return None  # e.g. a team's run() delegating to its own run_stream()
    name = first_str(get(runner, "name")) or type(runner).__name__
    model = _model_of(runner)
    prompt = _prompt(task)
    scope: RunScope
    if active is None:
        scope = tracer_for(AGENT).start_turn(prompt, session_id=_session(task), model=model, metadata={"agent": name, "runner": type(runner).__name__})
    else:
        tool = _claim_tool(active, name)
        if tool is not None:
            scope = active.scope.start_subagent(name, task=prompt, model=model, type="agent-as-tool", parent_tool=tool.handle)
        else:
            scope = active.scope.start_subagent(name, task=prompt, model=model, type="agent")
    return _Run(owner=owner, scope=scope, model=model)


def _claim_tool(run: _Run, name: str) -> Optional[_OpenTool]:
    candidates = [t for t in run.tools.values() if not t.claimed]
    chosen = next((t for t in candidates if t.name == name), None)
    if chosen is None and len(candidates) == 1:
        chosen = candidates[0]
    if chosen is not None:
        chosen.claimed = True
    return chosen


def _close_run(run: _Run, result: Any, error: Optional[BaseException]) -> None:
    scope = run.scope
    for tool in run.tools.values():
        if tool.boundary is not None and not tool.boundary.is_ended:
            tool.boundary.end(None, status="interrupted")
        tool.handle.fail("run ended before the tool returned", interrupt=True)
    run.tools.clear()
    if run.gen is not None:
        run.gen[0].fail(error or "run ended before the model returned")
        run.gen = None
    if scope.is_ended:
        return
    if error is None:
        scope.end(_output(result))
    elif isinstance(error, (asyncio.CancelledError, KeyboardInterrupt, GeneratorExit)):
        scope.end(None, status="interrupted", error=None if isinstance(error, GeneratorExit) else error)
    else:
        scope.end(None, status="error", error=error)
    _HISTORY.forget(id(scope))


def _reset(token: contextvars.Token[Optional[_Run]], previous: Optional[_Run]) -> None:
    try:
        _ACTIVE.reset(token)
    except ValueError:  # resumed in another context (async generator driven from another task)
        _ACTIVE.set(previous)


def _wrap_run(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    async def run(self: Any, *args: Any, **kwargs: Any) -> Any:
        task = kwargs.get("task", args[0] if args else None)
        traced: Optional[_Run] = _guarded("run.start", lambda: _open_run(self, task))
        if traced is None:
            return await original(self, *args, **kwargs)
        previous = _ACTIVE.get()
        token = _ACTIVE.set(traced)
        try:
            result = await original(self, *args, **kwargs)
        except BaseException as err:
            _guarded("run.error", lambda: _close_run(traced, None, err))
            raise
        finally:
            _reset(token, previous)
        _guarded("run.end", lambda: _close_run(traced, result, None))
        return result

    setattr(run, _PATCHED, True)
    return run


def _wrap_run_stream(original: Callable[..., AsyncIterator[Any]]) -> Callable[..., AsyncIterator[Any]]:
    @functools.wraps(original)
    async def run_stream(self: Any, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        task = kwargs.get("task", args[0] if args else None)
        traced: Optional[_Run] = _guarded("run.start", lambda: _open_run(self, task))
        if traced is None:
            async for item in original(self, *args, **kwargs):
                yield item
            return
        previous = _ACTIVE.get()
        token = _ACTIVE.set(traced)
        last: Any = None
        try:
            async for item in original(self, *args, **kwargs):
                last = item
                yield item
        except BaseException as err:
            _guarded("run.error", lambda: _close_run(traced, None, err))
            raise
        finally:
            _reset(token, previous)
        _guarded("run.end", lambda: _close_run(traced, last, None))

    setattr(run_stream, _PATCHED, True)
    return run_stream


# ---- log events ----------------------------------------------------------------------------------


def _scope_for_llm(run: _Run) -> Scope:
    """The run's scope, or a subagent boundary under the tool that is calling the model."""
    open_tools = list(run.tools.values())
    if not open_tools:
        return run.scope
    tool = open_tools[-1]
    if tool.boundary is None:
        tool.boundary = run.scope.start_subagent(tool.name, type="agent-as-tool", parent_tool=tool.handle)
    return tool.boundary


def _llm_start(run: _Run, messages: Any) -> None:
    scope = _scope_for_llm(run)
    full = [jsonable(m) for m in (messages or [])]
    keep_all = _HISTORY.first_turn_of(scope.session_id) if isinstance(scope, TurnHandle) else True
    msgs = _HISTORY.new_messages(id(scope), full, keep_all=keep_all)
    run.requests += 1
    start = max(run.ready_ms, run.last_tool_ms + 1) if scope is run.scope else None
    gen = scope.start_generation(model=run.model, request_id=f"{scope.key if isinstance(scope, TurnHandle) else id(scope)}:{run.requests}", start_ms=start)
    gen.set_input(msgs, delta=False)
    run.gen = (gen, scope)


def _llm_end(run: _Run, kwargs: dict[str, Any]) -> None:
    if run.gen is None:
        return
    gen, _ = run.gen
    run.gen = None
    run.ready_ms = now_ms()
    response = kwargs.get("response") or {}
    usage_raw = get(response, "usage")
    prompt = kwargs.get("prompt_tokens", get(usage_raw, "prompt_tokens"))
    completion = kwargs.get("completion_tokens", get(usage_raw, "completion_tokens"))
    usage = make_usage(prompt, completion) if prompt or completion else None
    finish = first_str(get(response, "finish_reason"))
    gen.end(_assistant_message(response), usage=usage, extra={"finishReason": finish} if finish else None)


def _tool_requests(run: _Run, calls: Sequence[Any]) -> None:
    for call in calls:
        call_id = first_str(get(call, "id"))
        name = first_str(get(call, "name")) or "tool"
        if not call_id or call_id in run.tools:
            continue
        raw = get(call, "arguments")
        started = now_ms()
        run.last_tool_ms = max(run.last_tool_ms, started)
        handle = run.scope.start_tool(name, parse_json_maybe(raw) if isinstance(raw, str) else jsonable(raw), id=call_id, start_ms=started)
        run.tools[call_id] = _OpenTool(name=name, handle=handle)


def _tool_results(run: _Run, results: Sequence[Any]) -> None:
    for result in results:
        run.ready_ms = now_ms()
        tool = run.tools.pop(first_str(get(result, "call_id")) or "", None)
        if tool is None:
            continue
        content = get(result, "content")
        if tool.boundary is not None and not tool.boundary.is_ended:
            tool.boundary.end(content)
        if bool(get(result, "is_error")):
            tool.handle.fail(content or "tool error")
        else:
            tool.handle.end(content)


def _on_record(record: logging.LogRecord) -> None:
    run = _ACTIVE.get()
    if run is None:
        return
    msg = record.msg
    kind = type(msg).__name__
    if kind in ("LLMStreamStartEvent",):
        _llm_start(run, get(msg, "kwargs").get("messages"))
    elif kind == "LLMStreamEndEvent":
        _llm_end(run, get(msg, "kwargs"))
    elif kind == "LLMCallEvent":
        kwargs = get(msg, "kwargs")
        if run.gen is None:
            _llm_start(run, kwargs.get("messages"))
        _llm_end(run, kwargs)
    elif kind == "ToolCallRequestEvent":
        _tool_requests(run, get(msg, "content") or [])
    elif kind == "ToolCallExecutionEvent":
        _tool_results(run, get(msg, "content") or [])


class _EventTap(logging.Filter):
    """Reads AutoGen's structured log events; passes on only what the app's own level allows."""

    def __init__(self, threshold: int) -> None:
        super().__init__("agent_trace")
        self.threshold = threshold

    def filter(self, record: logging.LogRecord) -> bool:
        _guarded("event", lambda: _on_record(record))
        return record.levelno >= self.threshold


def _tap(name: str, needed: int) -> None:
    logger = logging.getLogger(name)
    if any(isinstance(f, _EventTap) for f in logger.filters):
        return
    threshold = logger.getEffectiveLevel()
    logger.addFilter(_EventTap(threshold if threshold > needed else 0))
    if threshold > needed:
        logger.setLevel(needed)


def install(module: types.ModuleType) -> bool:
    """Taps AutoGen's event loggers and wraps the agent/team ``run`` and ``run_stream`` entry points."""
    del module
    try:
        from autogen_agentchat import EVENT_LOGGER_NAME as CHAT_EVENTS
        from autogen_agentchat.agents import BaseChatAgent
        from autogen_agentchat.teams import BaseGroupChat
        from autogen_core import EVENT_LOGGER_NAME as CORE_EVENTS
    except ImportError:  # autogen-agentchat without autogen-core, or an incompatible release
        return False

    for cls in (BaseChatAgent, BaseGroupChat):
        if not getattr(cls.run, _PATCHED, False):
            cls.run = _wrap_run(cls.run)  # type: ignore[method-assign]
        if not getattr(cls.run_stream, _PATCHED, False):
            cls.run_stream = _wrap_run_stream(cls.run_stream)  # type: ignore[method-assign]
    _tap(CORE_EVENTS, logging.INFO)
    _tap(CHAT_EVENTS, logging.DEBUG)
    return True


__all__ = ["install"]
