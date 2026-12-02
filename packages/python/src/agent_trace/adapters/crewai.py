"""
CrewAI → our Turn model, through CrewAI's own event bus
(``crewai.events.event_bus.crewai_event_bus``). Handlers are registered as
coroutines: the bus runs those FIFO on its single event-loop thread, so events
are seen in emission order (its sync handlers run on a thread pool, unordered).

  CrewKickoffStarted / Completed / Failed     → turn (key = kickoff event id,
                                                session = inputs.thread_id|session_id|conversation_id)
  AgentExecutionStarted / Completed / Error   → subagent per agent run (its task as the task);
                                                under the open tool when started from one
                                                (delegation / agent-as-tool)
  LLMCallStarted / Completed / Failed         → generation in the scope of its task
  ToolUsageStarted / Finished / Error         → tool, keyed by the model's tool-call id
"""

from __future__ import annotations

import atexit
import json
import threading
import types
from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine, Mapping, Optional

from .._util import first_str, get, jsonable, parse_json_maybe, text_of, to_ms
from ..runtime import tracer_for
from ..tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, TurnHandle, Usage, make_usage
from ._common import HistoryTrimmer

AGENT = "crewai"
_SESSION_KEYS = ("thread_id", "session_id", "conversation_id")


@dataclass
class _Tool:
    handle: ToolHandle
    scope: Scope


@dataclass
class _Crew:
    turn: TurnHandle
    #: task id → the subagent scope running it.
    tasks: dict[str, SubagentScope] = field(default_factory=dict)
    #: AgentExecutionStarted event id → its subagent scope.
    agents: dict[str, SubagentScope] = field(default_factory=dict)
    #: LLMCallStarted call id → generation.
    gens: dict[str, GenerationHandle] = field(default_factory=dict)
    #: Latest generation per scope (id(scope)) — owner of the next tool calls.
    last_gen: dict[int, GenerationHandle] = field(default_factory=dict)
    consumed: set[str] = field(default_factory=set)
    #: ToolUsageStarted event id → tool.
    tools: dict[str, _Tool] = field(default_factory=dict)
    open_tools: list[_Tool] = field(default_factory=list)


def _id(value: Any) -> Optional[str]:
    """CrewAI ids are UUID objects on models and strings on events: compare them as strings."""
    return str(value) if value is not None and str(value) else None


def _ms(event: Any) -> Optional[int]:
    return to_ms(get(event, "timestamp"))


def _usage(raw: Any) -> Optional[Usage]:
    if not isinstance(raw, Mapping):
        return None
    details = raw.get("prompt_tokens_details") or raw.get("input_tokens_details")
    cached = int(get(details, "cached_tokens") or 0) if details is not None else 0
    inp = int(raw.get("prompt_tokens") or raw.get("input_tokens") or 0)
    return make_usage(max(0, inp - cached), raw.get("completion_tokens") or raw.get("output_tokens"), cached)


def _output(response: Any) -> dict[str, Any]:
    """An LLM response — a text, or the list of tool calls the model asked for."""
    if isinstance(response, list):
        calls = [c for c in (jsonable(c) for c in response) if isinstance(c, dict)]
        msg: dict[str, Any] = {"role": "assistant", "content": ""}
        if calls:
            msg["tool_calls"] = calls
        return msg
    if isinstance(response, Mapping) and isinstance(response.get("tool_calls"), list):
        return {"role": "assistant", "content": text_of(response.get("content")) or "", "tool_calls": jsonable(response["tool_calls"])}
    return {"role": "assistant", "content": text_of(response) or ""}


def _messages(raw: Any) -> list[Any]:
    if isinstance(raw, str):
        return [{"role": "user", "content": raw}]
    return [jsonable(m) if isinstance(m, Mapping) else {"role": "user", "content": text_of(m) or ""} for m in raw or []]


def _call_name(call: Mapping[str, Any]) -> Optional[str]:
    return first_str(get(call.get("function"), "name"), call.get("name"))


def _call_args(call: Mapping[str, Any]) -> Any:
    return parse_json_maybe(get(call.get("function"), "arguments"))


class CrewAIListener:
    """Builds turns from CrewAI bus events. Every handler is guarded: nothing raises into the crew."""

    def __init__(self, report: Callable[[str], None]) -> None:
        self._lock = threading.RLock()
        self._report = report
        self._crews: dict[str, _Crew] = {}
        #: task id → kickoff event id (tasks are announced with their crew as parent event).
        self._task_crew: dict[str, str] = {}
        self._history = HistoryTrimmer()

    # ---- plumbing -------------------------------------------------------------------------------

    def handle(self, event: Any) -> None:
        method = getattr(self, "_on_" + type(event).__name__, None)
        if method is None:
            return
        try:
            with self._lock:
                method(event)
        except Exception as err:  # noqa: BLE001 - tracing must never break the crew
            self._report(f"crewai {type(event).__name__} failed: {type(err).__name__}: {err}")

    def _crew_of(self, event: Any) -> Optional[_Crew]:
        task_id = first_str(get(event, "task_id"))
        key = self._task_crew.get(task_id) if task_id else None
        if key is None:
            task_id = _id(get(get(event, "task"), "id"))
            key = self._task_crew.get(task_id) if task_id else None
        if key is not None and key in self._crews:
            return self._crews[key]
        # Fallback: the most recent crew still running (a single crew is the common case).
        return next(reversed(self._crews.values()), None) if self._crews else None

    def _scope_of(self, crew: _Crew, event: Any) -> Scope:
        task_id = first_str(get(event, "task_id"))
        return crew.tasks.get(task_id, crew.turn) if task_id else crew.turn

    # ---- crew → turn ----------------------------------------------------------------------------

    def _on_CrewKickoffStartedEvent(self, ev: Any) -> None:  # noqa: N802
        key = first_str(get(ev, "event_id"))
        if not key:
            return
        inputs = get(ev, "inputs")
        inputs = inputs if isinstance(inputs, Mapping) else {}
        crew = get(ev, "crew")
        session = first_str(*(inputs.get(k) for k in _SESSION_KEYS)) or _id(get(crew, "id"))
        shown = {k: v for k, v in inputs.items() if k not in _SESSION_KEYS}
        prompt = json.dumps(jsonable(shown), ensure_ascii=False) if shown else (first_str(get(ev, "crew_name")) or "")
        tracer = tracer_for(AGENT)
        turn = tracer.start_turn(prompt, session_id=session, key=key, start_ms=_ms(ev), metadata={"crew": first_str(get(ev, "crew_name"))})
        self._crews[key] = _Crew(turn=turn)

    def _end_crew(self, ev: Any, output: Any, *, status: Optional[str] = None, error: Any = None) -> None:
        key = first_str(get(ev, "started_event_id"))
        crew = self._crews.pop(key, None) if key else None
        if crew is None and self._crews:
            crew = self._crews.pop(next(reversed(self._crews)))
        if crew is None:
            return
        for task_id in list(crew.tasks):
            self._task_crew.pop(task_id, None)
        for scope in list(crew.tasks.values()):
            self._history.forget(id(scope))
        if status == "error":
            crew.turn.end(output, status="error", error=error, end_ms=_ms(ev))
        else:
            crew.turn.end(output, end_ms=_ms(ev))

    def _on_CrewKickoffCompletedEvent(self, ev: Any) -> None:  # noqa: N802
        out = get(ev, "output")
        self._end_crew(ev, first_str(get(out, "raw")) or text_of(out))

    def _on_CrewKickoffFailedEvent(self, ev: Any) -> None:  # noqa: N802
        self._end_crew(ev, None, status="error", error=first_str(get(ev, "error")) or "crew failed")

    def _on_TaskStartedEvent(self, ev: Any) -> None:  # noqa: N802
        task_id = first_str(get(ev, "task_id")) or _id(get(get(ev, "task"), "id"))
        parent = first_str(get(ev, "parent_event_id"))
        if not task_id:
            return
        if parent and parent in self._crews:
            self._task_crew[task_id] = parent
        elif self._crews:
            self._task_crew[task_id] = next(reversed(self._crews))

    # ---- agent run → subagent -------------------------------------------------------------------

    def _on_AgentExecutionStartedEvent(self, ev: Any) -> None:  # noqa: N802
        crew = self._crew_of(ev)
        event_id = first_str(get(ev, "event_id"))
        if crew is None or not event_id:
            return
        agent = get(ev, "agent")
        task = get(ev, "task")
        task_id = _id(get(task, "id"))
        host = crew.open_tools[-1] if crew.open_tools else None
        parent_scope: Scope = host.scope if host is not None else crew.turn
        sub = parent_scope.start_subagent(
            first_str(get(agent, "role")) or "agent",
            task=first_str(get(task, "description")) or get(ev, "task_prompt"),
            model=first_str(get(get(agent, "llm"), "model")),
            type="agent-as-tool" if host is not None else "agent",
            id=event_id,
            start_ms=_ms(ev),
            parent_tool=host.handle if host is not None else None,
            extra={"agentId": _id(get(agent, "id")), "taskId": task_id, "expectedOutput": first_str(get(task, "expected_output"))},
        )
        crew.agents[event_id] = sub
        if task_id:
            crew.tasks[task_id] = sub
            self._task_crew.setdefault(task_id, crew.turn.key)

    def _end_agent(self, ev: Any, output: Any, *, error: Any = None) -> None:
        crew = self._crew_of(ev)
        started = first_str(get(ev, "started_event_id"))
        if crew is None:
            return
        sub = crew.agents.pop(started, None) if started else None
        if sub is None:
            task_id = _id(get(get(ev, "task"), "id"))
            sub = crew.tasks.get(task_id) if task_id else None
        if sub is None or sub.is_ended:
            return
        if error is not None:
            sub.end(output, status="error", error=error, end_ms=_ms(ev))
        else:
            sub.end(output, end_ms=_ms(ev))

    def _on_AgentExecutionCompletedEvent(self, ev: Any) -> None:  # noqa: N802
        self._end_agent(ev, text_of(get(ev, "output")))

    def _on_AgentExecutionErrorEvent(self, ev: Any) -> None:  # noqa: N802
        self._end_agent(ev, None, error=first_str(get(ev, "error")) or "agent failed")

    # ---- model calls ----------------------------------------------------------------------------

    def _on_LLMCallStartedEvent(self, ev: Any) -> None:  # noqa: N802
        crew = self._crew_of(ev)
        call_id = first_str(get(ev, "call_id"))
        if crew is None or not call_id:
            return
        scope = self._scope_of(crew, ev)
        msgs = self._history.new_messages(id(scope), _messages(get(ev, "messages")), keep_all=True)
        gen = scope.start_generation(model=first_str(get(ev, "model")), request_id=call_id, start_ms=_ms(ev))
        gen.set_input(msgs, delta=False)
        crew.gens[call_id] = gen
        crew.last_gen[id(scope)] = gen

    def _on_LLMCallCompletedEvent(self, ev: Any) -> None:  # noqa: N802
        crew = self._crew_of(ev)
        call_id = first_str(get(ev, "call_id"))
        gen = crew.gens.pop(call_id, None) if crew is not None and call_id else None
        if gen is None:
            return
        extra = {k: v for k, v in (("finishReason", first_str(get(ev, "finish_reason"))), ("responseId", first_str(get(ev, "response_id")))) if v}
        gen.end(_output(get(ev, "response")), model=first_str(get(ev, "model")), usage=_usage(get(ev, "usage")), end_ms=_ms(ev), extra=extra)

    def _on_LLMCallFailedEvent(self, ev: Any) -> None:  # noqa: N802
        crew = self._crew_of(ev)
        call_id = first_str(get(ev, "call_id"))
        gen = crew.gens.pop(call_id, None) if crew is not None and call_id else None
        if gen is not None:
            gen.fail(first_str(get(ev, "error")) or "llm call failed", end_ms=_ms(ev))

    # ---- tools ----------------------------------------------------------------------------------

    def _match_call(self, crew: _Crew, scope: Scope, name: Optional[str], args: Any) -> tuple[Optional[str], Optional[GenerationHandle]]:
        """The model's tool-call id for this tool run: same name (and arguments, when they tell apart)."""
        gen = crew.last_gen.get(id(scope))
        if gen is None:
            return None, None
        calls = gen.gen.get("output", {}).get("tool_calls")
        candidates = [
            c for c in (calls if isinstance(calls, list) else []) if isinstance(c, dict) and isinstance(c.get("id"), str) and c["id"] not in crew.consumed and _call_name(c) == name
        ]
        exact = [c for c in candidates if _call_args(c) == args]
        chosen = (exact or candidates or [None])[0]
        if chosen is None:
            return None, gen
        crew.consumed.add(chosen["id"])
        return chosen["id"], gen

    def _on_ToolUsageStartedEvent(self, ev: Any) -> None:  # noqa: N802
        crew = self._crew_of(ev)
        event_id = first_str(get(ev, "event_id"))
        if crew is None or not event_id:
            return
        scope = self._scope_of(crew, ev)
        name = first_str(get(ev, "tool_name")) or "tool"
        args = parse_json_maybe(get(ev, "tool_args"))
        call_id, gen = self._match_call(crew, scope, name, args)
        handle = scope.start_tool(name, args, id=call_id, start_ms=_ms(ev), generation=gen)
        tool = _Tool(handle=handle, scope=scope)
        crew.tools[event_id] = tool
        crew.open_tools.append(tool)

    def _take_tool(self, ev: Any) -> Optional[_Tool]:
        crew = self._crew_of(ev)
        started = first_str(get(ev, "started_event_id"))
        if crew is None or not started:
            return None
        tool = crew.tools.pop(started, None)
        if tool is not None and tool in crew.open_tools:
            crew.open_tools.remove(tool)
        return tool

    def _on_ToolUsageFinishedEvent(self, ev: Any) -> None:  # noqa: N802
        tool = self._take_tool(ev)
        if tool is not None:
            tool.handle.end(jsonable(get(ev, "output")), end_ms=_ms(ev))

    def _on_ToolUsageErrorEvent(self, ev: Any) -> None:  # noqa: N802
        tool = self._take_tool(ev)
        if tool is not None:
            tool.handle.fail(get(ev, "error") or "tool failed", end_ms=_ms(ev))


_EVENT_MODULES = (
    "crewai.events.types.crew_events",
    "crewai.events.types.task_events",
    "crewai.events.types.agent_events",
    "crewai.events.types.llm_events",
    "crewai.events.types.tool_usage_events",
)


def install(module: types.ModuleType) -> bool:
    """
    Registers ordered (coroutine) handlers on ``crewai_event_bus`` for the events we map.
    Triggered by the fully imported ``crewai`` package: its event modules import the agent
    classes, so loading them while ``crewai`` is still initialising would be circular.
    """
    import importlib

    del module  # the bus lives in a submodule
    try:
        bus: Any = getattr(importlib.import_module("crewai.events.event_bus"), "crewai_event_bus", None)
    except ImportError:  # a CrewAI release without the event bus
        return False
    if bus is None or not callable(getattr(bus, "register_handler", None)):
        return False
    tracer = tracer_for(AGENT)
    listener = CrewAIListener(tracer.report)

    def make_handler() -> Callable[[Any, Any], Coroutine[Any, Any, None]]:
        async def on_event(source: Any, event: Any) -> None:  # noqa: ARG001 - bus signature
            listener.handle(event)

        return on_event

    handler = make_handler()
    count = 0
    for mod_name in _EVENT_MODULES:
        mod = importlib.import_module(mod_name)
        for name in dir(mod):
            cls = getattr(mod, name)
            if isinstance(cls, type) and hasattr(listener, "_on_" + name):
                bus.register_handler(cls, handler)
                count += 1

    def drain() -> None:
        # Bus handlers run asynchronously: let pending ones land before the tracer's exit flush.
        try:
            flush = getattr(bus, "flush", None)
            if callable(flush):
                flush(5.0)
        except Exception:  # noqa: BLE001
            pass

    atexit.register(drain)
    return count > 0
