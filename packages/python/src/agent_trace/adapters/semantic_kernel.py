"""
Semantic Kernel → our Turn model, through Semantic Kernel's own extension points.

  Kernel filters (added to every ``Kernel`` on init):
    auto function invocation (model-requested tool call) → tool, keyed by the model's call id
    function invocation outside a model tool call       → tool without id, or a turn at top level
  ``ChatCompletionAgent.get_response / invoke / invoke_stream``
    outermost                                            → turn (session = AgentThread id)
    inside a tool                                        → subagent under that tool (agent-as-tool)
  ``ChatCompletionClientBase`` (every chat service)
    each model request (``_inner_get_*``)                → generation (message delta, model, usage)
    chat call inside a tool without an agent             → subagent boundary under that tool
    chat call with nothing open                          → turn

Kernel filters do not see model requests, so generations come from the chat service base class,
which every connector inherits; its per-request methods are wrapped on the connector class the
first time a service is used. Nesting follows the asyncio context through a ``ContextVar``.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import json
import threading
import types
from dataclasses import dataclass, field, replace
from typing import Any, AsyncIterator, Callable, Optional, Union

from .._util import first_str, get, jsonable, now_ms, parse_json_maybe, text_of
from ..runtime import tracer_for
from ..tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, TurnHandle, Usage, make_usage
from ._common import HistoryTrimmer

AGENT = "semantic-kernel"

RunScope = Union[TurnHandle, SubagentScope]

_KERNEL_MODULE = "semantic_kernel.kernel"
_CHAT_MODULE = "semantic_kernel.connectors.ai.chat_completion_client_base"
_AGENT_MODULE = "semantic_kernel.agents.chat_completion.chat_completion_agent"
_WRAPPED = "__agent_trace_wrapped__"
_INNER_METHODS = ("_inner_get_chat_message_contents", "_inner_get_streaming_chat_message_contents")


@dataclass
class _Run:
    """One traced turn or subagent, with a clock that keeps sibling order causal."""

    scope: RunScope
    owner: int
    last_start: int = 0
    requests: int = 0

    def next_start(self) -> int:
        """A start time strictly after every earlier child start in this run (ms ties are common)."""
        t = max(now_ms(), self.last_start + 1)
        self.last_start = t
        return t


@dataclass
class _Tool:
    handle: ToolHandle
    scope: Scope
    name: str
    call_id: Optional[str]
    start: int
    boundary: Optional[_Run] = None
    subagents: int = 0


@dataclass(frozen=True)
class _Active:
    run: _Run
    tool: Optional[_Tool] = None
    #: Fully qualified name of the function a model tool call is invoking right now; the function
    #: invocation filter that fires for that same call is then not traced a second time.
    auto_function: Optional[str] = None


_ACTIVE: contextvars.ContextVar[Optional[_Active]] = contextvars.ContextVar("agent_trace_semantic_kernel", default=None)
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
        _report(f"semantic-kernel {what} failed: {type(err).__name__}: {err}")
        return None


def _reset(token: Optional[contextvars.Token[Optional[_Active]]]) -> None:
    if token is None:
        return
    try:
        _ACTIVE.reset(token)
    except ValueError:
        # An async generator finalized from another context: restore nothing there.
        return


def _end_at(start: int) -> int:
    return max(now_ms(), start)


def _interrupted(err: BaseException) -> bool:
    return isinstance(err, (asyncio.CancelledError, KeyboardInterrupt, GeneratorExit))


# ---- content conversion ------------------------------------------------------------------------


def _enum_text(value: Any) -> Optional[str]:
    return first_str(get(value, "value"), value if isinstance(value, str) else None)


def _arguments_text(arguments: Any) -> str:
    if isinstance(arguments, str):
        return arguments
    return json.dumps(jsonable(arguments or {}), ensure_ascii=False, default=str)


def _message_dict(message: Any) -> dict[str, Any]:
    """One ``ChatMessageContent`` as one chat message (one per history entry, so deltas line up)."""
    role = _enum_text(get(message, "role")) or "assistant"
    calls: list[dict[str, Any]] = []
    results: list[Any] = []
    for item in get(message, "items") or []:
        kind = _enum_text(get(item, "content_type"))
        if kind == "function_call":
            calls.append({
                "id": first_str(get(item, "id")) or "",
                "type": "function",
                "function": {"name": first_str(get(item, "name")) or "", "arguments": _arguments_text(get(item, "arguments"))},
            })
        elif kind == "function_result":
            results.append(item)
    if results:
        first = results[0]
        content: Any = jsonable(get(first, "result")) if len(results) == 1 else [jsonable(get(r, "result")) for r in results]
        return {
            "role": "tool",
            "tool_call_id": first_str(get(first, "id")) or "",
            "name": first_str(get(first, "name")) or "",
            "content": content if isinstance(content, str) else jsonable(content),
        }
    msg: dict[str, Any] = {"role": role, "content": first_str(get(message, "content")) or ""}
    if calls:
        msg["tool_calls"] = calls
    return msg


def _usage(message: Any) -> Optional[Usage]:
    usage = get(get(message, "metadata"), "usage")
    if usage is None:
        return None
    prompt = int(get(usage, "prompt_tokens") or 0)
    completion = int(get(usage, "completion_tokens") or 0)
    cached = int(get(get(usage, "prompt_tokens_details"), "cached_tokens") or 0)
    if not (prompt or completion):
        return None
    return make_usage(max(0, prompt - cached), completion, cached)


def _prompt_text(messages: Any) -> str:
    if messages is None:
        return ""
    if isinstance(messages, str):
        return messages
    if isinstance(messages, (list, tuple)):
        return _prompt_text(messages[-1]) if messages else ""
    return first_str(get(messages, "content")) or text_of(messages) or ""


def _output(value: Any) -> Any:
    return value if value is None or isinstance(value, str) else jsonable(value)


def _function_result_value(result: Any) -> Any:
    return _output(get(result, "value")) if result is not None else None


# ---- runs ----------------------------------------------------------------------------------------


def _open_run(owner: int, name: str, prompt: str, *, session: Optional[str], model: Optional[str], kind: str) -> Optional[_Run]:
    active = _ACTIVE.get()
    if active is None:
        turn = tracer_for(AGENT).start_turn(prompt, session_id=session, model=model, metadata={"agent": name})
        return _Run(scope=turn, owner=owner, last_start=now_ms())
    parent = active.run
    start = parent.next_start()
    tool = active.tool
    if tool is not None:
        tool.subagents += 1
        sub_id = tool.call_id if tool.subagents == 1 else f"{tool.call_id}:{tool.subagents}" if tool.call_id else None
        sub = tool.scope.start_subagent(name, task=prompt, model=model, type="agent-as-tool", id=sub_id, start_ms=start, parent_tool=tool.handle)
    else:
        sub = parent.scope.start_subagent(name, task=prompt, model=model, type=kind, start_ms=start)
    return _Run(scope=sub, owner=owner, last_start=start)


def _close_run(run: Optional[_Run], output: Any, error: Optional[BaseException]) -> None:
    if run is None or run.scope.is_ended:
        return
    end = _end_at(run.last_start)
    if error is None:
        run.scope.end(_output(output), end_ms=end)
    elif _interrupted(error):
        run.scope.end(None, status="interrupted", error=error, end_ms=end)
    else:
        run.scope.end(None, status="error", error=error, end_ms=end)
    if isinstance(run.scope, SubagentScope):
        _HISTORY.forget(id(run.scope))


def _enter(run: Optional[_Run]) -> Optional[contextvars.Token[Optional[_Active]]]:
    return _ACTIVE.set(_Active(run=run)) if run is not None else None


def _owned_by(owner: int) -> bool:
    active = _ACTIVE.get()
    return active is not None and active.tool is None and active.run.owner == owner


# ---- ChatCompletionAgent ----------------------------------------------------------------------


def _agent_run(agent: Any, args: tuple[Any, ...], kwargs: dict[str, Any]) -> Optional[_Run]:
    messages = kwargs.get("messages", args[0] if args else None)
    thread = kwargs.get("thread")
    name = first_str(get(agent, "name")) or "agent"
    model = first_str(get(get(agent, "service"), "ai_model_id"))
    return _open_run(id(agent), name, _prompt_text(messages), session=first_str(get(thread, "id")), model=model, kind="agent")


def _wrap_get_response(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    async def get_response(self: Any, *args: Any, **kwargs: Any) -> Any:
        if _owned_by(id(self)):
            return await original(self, *args, **kwargs)
        run = _guarded("agent.start", lambda: _agent_run(self, args, kwargs))
        token = _enter(run)
        try:
            result = await original(self, *args, **kwargs)
        except BaseException as err:
            _guarded("agent.error", lambda: _close_run(run, None, err))
            raise
        finally:
            _reset(token)
        _guarded("agent.end", lambda: _close_run(run, get(get(result, "message"), "content"), None))
        return result

    setattr(get_response, _WRAPPED, True)
    return get_response


def _wrap_invoke(original: Callable[..., Any], *, streaming: bool) -> Callable[..., Any]:
    @functools.wraps(original)
    async def invoke(self: Any, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        if _owned_by(id(self)):
            async for item in original(self, *args, **kwargs):
                yield item
            return
        run = _guarded("agent.start", lambda: _agent_run(self, args, kwargs))
        token = _enter(run)
        parts: list[str] = []
        last: Any = None
        try:
            async for item in original(self, *args, **kwargs):
                message = get(item, "message")
                if streaming:
                    if _enum_text(get(message, "role")) == "assistant":
                        parts.append(first_str(get(message, "content")) or "")
                else:
                    last = message
                yield item
        except BaseException as err:
            _guarded("agent.error", lambda: _close_run(run, None, err))
            raise
        finally:
            _reset(token)
        output = "".join(parts) if streaming else get(last, "content")
        _guarded("agent.end", lambda: _close_run(run, output, None))

    setattr(invoke, _WRAPPED, True)
    return invoke


def _install_agent(module: types.ModuleType) -> bool:
    cls: Any = getattr(module, "ChatCompletionAgent", None)
    if cls is None:
        return False
    for name, wrap in (
        ("get_response", _wrap_get_response),
        ("invoke", functools.partial(_wrap_invoke, streaming=False)),
        ("invoke_stream", functools.partial(_wrap_invoke, streaming=True)),
    ):
        original = cls.__dict__.get(name)
        if original is None or getattr(original, _WRAPPED, False):
            continue
        setattr(cls, name, wrap(original))
    return True


# ---- chat services -----------------------------------------------------------------------------


def _chat_run(service: Any, chat_history: Any, kwargs: dict[str, Any]) -> tuple[Optional[_Run], bool]:
    """The run a chat call belongs to, opening one when needed. Returns (run, opened_here)."""
    active = _ACTIVE.get()
    model = first_str(get(service, "ai_model_id"))
    if active is None:
        messages = get(chat_history, "messages") or []
        users = [m for m in messages if _enum_text(get(m, "role")) == "user"]
        arguments = kwargs.get("arguments")
        session = first_str(get(arguments, "thread_id"), get(arguments, "session_id"), get(arguments, "conversation_id"))
        return _open_run(id(service), "chat", _prompt_text(users[-1] if users else ""), session=session, model=model, kind="agent"), True
    tool = active.tool
    if tool is None:
        return active.run, False
    if tool.boundary is None or tool.boundary.scope.is_ended:
        start = active.run.next_start()
        boundary_id = f"{tool.call_id}:llm" if tool.call_id else None
        sub = tool.scope.start_subagent(tool.name, model=model, type="agent-as-tool", id=boundary_id, start_ms=start, parent_tool=tool.handle)
        tool.boundary = _Run(scope=sub, owner=id(service), last_start=start)
    return tool.boundary, False


def _start_generation(service: Any, chat_history: Any) -> Optional[tuple[GenerationHandle, int]]:
    active = _ACTIVE.get()
    if active is None:
        return None
    run = active.run
    scope = run.scope
    full = [_message_dict(m) for m in get(chat_history, "messages") or []]
    keep_all = _HISTORY.first_turn_of(scope.session_id) if isinstance(scope, TurnHandle) else True
    msgs = _HISTORY.new_messages(id(scope), full, keep_all=keep_all)
    run.requests += 1
    start = run.next_start()
    request_id = f"{scope.key if isinstance(scope, TurnHandle) else id(scope)}:{run.requests}"
    gen = scope.start_generation(model=first_str(get(service, "ai_model_id")), request_id=request_id, start_ms=start)
    gen.set_input(msgs, delta=False)
    return gen, start


def _end_generation(started: Optional[tuple[GenerationHandle, int]], message: Any) -> None:
    if started is None:
        return
    gen, start = started
    if message is None:
        gen.end(None, end_ms=_end_at(start))
        return
    finish = _enum_text(get(message, "finish_reason"))
    gen.end(
        _message_dict(message),
        model=first_str(get(message, "ai_model_id")),
        usage=_usage(message),
        request_id=first_str(get(get(message, "metadata"), "id")),
        end_ms=_end_at(start),
        extra={"finishReason": finish} if finish else None,
    )


def _fail_generation(started: Optional[tuple[GenerationHandle, int]], err: BaseException) -> None:
    if started is not None:
        gen, start = started
        gen.fail(err, end_ms=_end_at(start))


def _wrap_inner(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    async def inner(self: Any, chat_history: Any, settings: Any, *args: Any, **kwargs: Any) -> Any:
        started = _guarded("model.start", lambda: _start_generation(self, chat_history))
        try:
            result = await original(self, chat_history, settings, *args, **kwargs)
        except BaseException as err:
            _guarded("model.error", lambda: _fail_generation(started, err))
            raise
        _guarded("model.end", lambda: _end_generation(started, result[0] if result else None))
        return result

    setattr(inner, _WRAPPED, True)
    return inner


def _wrap_inner_streaming(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    async def inner_streaming(self: Any, chat_history: Any, settings: Any, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        started = _guarded("model.start", lambda: _start_generation(self, chat_history))
        state: dict[str, Any] = {"full": None}

        def add(chunks: Any) -> None:
            for chunk in chunks or []:
                if int(get(chunk, "choice_index") or 0) != 0:
                    continue
                state["full"] = chunk if state["full"] is None else state["full"] + chunk

        try:
            async for chunks in original(self, chat_history, settings, *args, **kwargs):
                if started is not None:
                    _guarded("model.chunk", lambda: add(chunks))
                yield chunks
        except BaseException as err:
            _guarded("model.error", lambda: _fail_generation(started, err))
            raise
        _guarded("model.end", lambda: _end_generation(started, state["full"]))

    setattr(inner_streaming, _WRAPPED, True)
    return inner_streaming


def _instrument_service_class(service: Any) -> None:
    """Wraps the per-request methods on the connector class that defines them (once per class)."""
    for name in _INNER_METHODS:
        for klass in type(service).__mro__:
            original = klass.__dict__.get(name)
            if original is None:
                continue
            if not getattr(original, _WRAPPED, False):
                wrap = _wrap_inner_streaming if name.endswith("streaming_chat_message_contents") else _wrap_inner
                setattr(klass, name, wrap(original))
            break


def _wrap_chat(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    async def get_chat_message_contents(self: Any, chat_history: Any, settings: Any, **kwargs: Any) -> Any:
        _guarded("chat.instrument", lambda: _instrument_service_class(self))
        opened = _guarded("chat.start", lambda: _chat_run(self, chat_history, kwargs))
        run, own = opened if opened else (None, False)
        token = _enter(run) if run is not None and (own or run is not _current_run()) else None
        try:
            result = await original(self, chat_history, settings, **kwargs)
        except BaseException as err:
            if own:
                _guarded("chat.error", lambda: _close_run(run, None, err))
            raise
        finally:
            _reset(token)
        if own:
            _guarded("chat.end", lambda: _close_run(run, get(result[0], "content") if result else None, None))
        return result

    setattr(get_chat_message_contents, _WRAPPED, True)
    return get_chat_message_contents


def _wrap_chat_streaming(original: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(original)
    async def get_streaming_chat_message_contents(self: Any, chat_history: Any, settings: Any, **kwargs: Any) -> AsyncIterator[Any]:
        _guarded("chat.instrument", lambda: _instrument_service_class(self))
        opened = _guarded("chat.start", lambda: _chat_run(self, chat_history, kwargs))
        run, own = opened if opened else (None, False)
        token = _enter(run) if run is not None and (own or run is not _current_run()) else None
        parts: list[str] = []
        try:
            async for chunks in original(self, chat_history, settings, **kwargs):
                if own:
                    for chunk in chunks or []:
                        if _enum_text(get(chunk, "role")) == "assistant" and int(get(chunk, "choice_index") or 0) == 0:
                            parts.append(first_str(get(chunk, "content")) or "")
                yield chunks
        except BaseException as err:
            if own:
                _guarded("chat.error", lambda: _close_run(run, None, err))
            raise
        finally:
            _reset(token)
        if own:
            _guarded("chat.end", lambda: _close_run(run, "".join(parts), None))

    setattr(get_streaming_chat_message_contents, _WRAPPED, True)
    return get_streaming_chat_message_contents


def _current_run() -> Optional[_Run]:
    active = _ACTIVE.get()
    return active.run if active is not None else None


def _install_chat(module: types.ModuleType) -> bool:
    cls: Any = getattr(module, "ChatCompletionClientBase", None)
    if cls is None:
        return False
    for name, wrap in (("get_chat_message_contents", _wrap_chat), ("get_streaming_chat_message_contents", _wrap_chat_streaming)):
        original = cls.__dict__.get(name)
        if original is None or getattr(original, _WRAPPED, False):
            continue
        setattr(cls, name, wrap(original))
    return True


# ---- Kernel filters ----------------------------------------------------------------------------


def _start_tool(active: _Active, name: str, tool_input: Any, call_id: Optional[str]) -> _Tool:
    run = active.run
    start = run.next_start()
    handle = run.scope.start_tool(name, tool_input, id=call_id, start_ms=start)
    return _Tool(handle=handle, scope=run.scope, name=name, call_id=call_id, start=start)


def _end_tool(tool: Optional[_Tool], output: Any, error: Optional[BaseException]) -> None:
    if tool is None:
        return
    end = _end_at(tool.start)
    if tool.boundary is not None:
        _close_run(tool.boundary, output, error)
    if error is None:
        tool.handle.end(output, end_ms=end)
    else:
        tool.handle.fail(error, interrupt=_interrupted(error), end_ms=end)


async def _auto_function_invocation_filter(context: Any, next: Callable[[Any], Any]) -> None:  # noqa: A002 - SK passes `next=`
    """A tool call the model requested: one tool, keyed by the model's call id."""
    active = _ACTIVE.get()
    if active is None:
        await next(context)
        return

    def start() -> Optional[tuple[_Tool, str]]:
        call = get(context, "function_call_content")
        function = get(context, "function")
        name = first_str(get(call, "function_name"), get(function, "name")) or "tool"
        raw = get(call, "arguments")
        tool_input = parse_json_maybe(raw) if isinstance(raw, str) else jsonable(raw if raw is not None else dict(get(context, "arguments") or {}))
        return _start_tool(active, name, tool_input, first_str(get(call, "id"))), first_str(get(function, "fully_qualified_name")) or name

    started = _guarded("tool.start", start)
    if started is None:
        await next(context)
        return
    tool, function_name = started
    token = _ACTIVE.set(_Active(run=active.run, tool=tool, auto_function=function_name))
    try:
        await next(context)
    except BaseException as err:
        _guarded("tool.error", lambda: _end_tool(tool, None, err))
        raise
    finally:
        _reset(token)
    _guarded("tool.end", lambda: _end_tool(tool, _function_result_value(get(context, "function_result")), None))


async def _function_invocation_filter(context: Any, next: Callable[[Any], Any]) -> None:  # noqa: A002 - SK passes `next=`
    """A kernel function call: the body of a model tool call (already traced), a tool, or a turn."""
    active = _ACTIVE.get()
    function = get(context, "function")
    qualified = first_str(get(function, "fully_qualified_name")) or first_str(get(function, "name")) or "function"
    if active is not None and active.auto_function == qualified:
        token = _ACTIVE.set(replace(active, auto_function=None))
        try:
            await next(context)
        finally:
            _reset(token)
        return

    def start() -> Optional[Union[_Run, _Tool]]:
        arguments = get(context, "arguments")
        args_dict: dict[str, Any] = {str(k): v for k, v in dict(arguments or {}).items()}
        if active is None:
            session = first_str(args_dict.get("thread_id"), args_dict.get("session_id"), args_dict.get("conversation_id"))
            prompt = first_str(args_dict.get("input"), args_dict.get("query"), args_dict.get("question"))
            prompt = prompt or (json.dumps(jsonable(args_dict), ensure_ascii=False, default=str) if args_dict else qualified)
            return _open_run(id(function), qualified, prompt, session=session, model=None, kind="agent")
        return _start_tool(active, first_str(get(function, "name")) or qualified, jsonable(args_dict), None)

    opened = _guarded("function.start", start)
    if opened is None:
        await next(context)
        return
    token = _ACTIVE.set(_Active(run=opened) if isinstance(opened, _Run) else _Active(run=active.run, tool=opened))  # type: ignore[union-attr]
    try:
        await next(context)
    except BaseException as err:
        if isinstance(opened, _Run):
            _guarded("function.error", lambda: _close_run(opened, None, err))
        else:
            _guarded("function.error", lambda: _end_tool(opened, None, err))
        raise
    finally:
        _reset(token)
    output = _function_result_value(get(context, "result"))
    if isinstance(opened, _Run):
        _guarded("function.end", lambda: _close_run(opened, output, None))
    else:
        _guarded("function.end", lambda: _end_tool(opened, output, None))


def _add_filters(kernel: Any) -> None:
    for filter_type, attr, fn in (
        ("auto_function_invocation", "auto_function_invocation_filters", _auto_function_invocation_filter),
        ("function_invocation", "function_invocation_filters", _function_invocation_filter),
    ):
        existing = getattr(kernel, attr, None) or []
        if any(f is fn for _, f in existing):
            continue
        kernel.add_filter(filter_type, fn)


def _install_kernel(module: types.ModuleType) -> bool:
    cls: Any = getattr(module, "Kernel", None)
    if cls is None:
        return False
    original = cls.__dict__.get("__init__")
    if original is None or getattr(original, _WRAPPED, False):
        return original is not None

    @functools.wraps(original)
    def __init__(self: Any, *args: Any, **kwargs: Any) -> None:
        original(self, *args, **kwargs)
        _guarded("kernel.filters", lambda: _add_filters(self))

    setattr(__init__, _WRAPPED, True)
    cls.__init__ = __init__
    return True


def install(module: types.ModuleType) -> bool:
    """Installs the hook that belongs to ``module`` (kernel filters, chat services or agents)."""
    name = module.__name__
    if name == _KERNEL_MODULE:
        return _install_kernel(module)
    if name == _CHAT_MODULE:
        return _install_chat(module)
    if name == _AGENT_MODULE:
        return _install_agent(module)
    return False
