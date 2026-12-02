"""
In-process tracer for Python agent frameworks — the Python twin of
``src/sdk/tracer.ts``. Framework adapters translate their own callbacks into
these calls; the tracer builds our Turn model (``TurnDraft``) and ships it as
an ATF snapshot ``{agent, sessionId, key, turn}`` to the collector.

  stream  every change queues a write of the whole open turn (coalesced)
  stop    one write when the turn ends

The collector diffs by ``key``, so re-posting a key is idempotent and both
modes converge on the same stored turn. Every public method is fail-open: a
tracing failure is logged, never raised into the traced agent.
"""

from __future__ import annotations

import atexit
import datetime
import json
import os
import threading
import uuid
import weakref
from typing import Any, Callable, Iterable, Literal, Mapping, Optional, TypedDict, Union

from ._util import error_message, jsonable, now_ms, text_of
from .config import Config, DeliveryMode, Identity, load_config, resolve_identity
from .transport import HttpTransport, Logger, Shipper, Spool, Transport, file_logger

TurnStatus = Literal["completed", "aborted", "error", "interrupted", "running", "unknown"]
Message = dict[str, Any]


class Usage(TypedDict):
    """Exclusive token buckets: ``input`` excludes both cache buckets."""

    input: int
    output: int
    cacheRead: int
    cacheWrite: int


def make_usage(input: Any = 0, output: Any = 0, cache_read: Any = 0, cache_write: Any = 0) -> Optional[Usage]:
    """A ``Usage`` from loosely typed counts; ``None`` when every bucket is zero."""

    def n(v: Any) -> int:
        try:
            return max(0, int(v or 0))
        except (TypeError, ValueError):
            return 0

    u: Usage = {"input": n(input), "output": n(output), "cacheRead": n(cache_read), "cacheWrite": n(cache_write)}
    return u if any(u.values()) else None


def to_message(value: Union[Mapping[str, Any], str, None], default_role: str = "assistant") -> Message:
    """A JSON-safe ``{role, content, …}`` chat message."""
    if value is None:
        return {"role": default_role, "content": ""}
    if isinstance(value, str):
        return {"role": default_role, "content": value}
    msg = jsonable(dict(value))
    if not isinstance(msg, dict):
        return {"role": default_role, "content": msg}
    msg["role"] = msg.get("role") if isinstance(msg.get("role"), str) and msg.get("role") else default_role
    if msg.get("content") is None:
        msg["content"] = ""
    return msg


_SUBAGENT_STRING_FIELDS = ("id", "type", "model", "task", "description", "output", "status")


class GenerationHandle:
    """One model request. ``end`` fills its answer; ids set at start never change (stable span ids)."""

    def __init__(self, gen: dict[str, Any], scope: "Scope") -> None:
        self.gen = gen
        self._scope = scope

    @property
    def tool_call_ids(self) -> list[str]:
        """Tool-call ids the model asked for in its answer (from ``output.tool_calls``)."""
        calls = self.gen.get("output", {}).get("tool_calls")
        if not isinstance(calls, list):
            return []
        return [c["id"] for c in calls if isinstance(c, dict) and isinstance(c.get("id"), str)]

    def set_input(self, messages: Iterable[Any], *, delta: bool = True) -> None:
        """
        For frameworks that report the request only at the end: store its new messages.
        ``delta=False`` stores ``messages`` as given (the adapter already trimmed the history).
        """

        def op() -> None:
            msgs = [to_message(m, "user") for m in messages]
            self.gen["input"] = self._scope._delta(msgs) if delta else msgs  # noqa: SLF001

        self._scope._guard("generation.input", op)  # noqa: SLF001

    def end(
        self,
        output: Union[Mapping[str, Any], str, None] = None,
        *,
        model: Optional[str] = None,
        usage: Optional[Usage] = None,
        thinking: Optional[list[str]] = None,
        request_id: Optional[str] = None,
        end_ms: Optional[int] = None,
        extra: Optional[Mapping[str, Any]] = None,
    ) -> None:
        def op() -> None:
            g = self.gen
            g["endMs"] = end_ms if end_ms is not None else now_ms()
            g["output"] = to_message(output)
            if model:
                g["model"] = model
            if usage:
                g["usage"] = dict(usage)
            if thinking:
                g["thinking"] = [t for t in thinking if isinstance(t, str)]
            if extra:
                g["extra"].update(jsonable(dict(extra)))
            # The request id keys the span; one learned only now must not re-key a streamed span.
            if request_id and not g.get("requestId"):
                g["extra"]["requestId"] = request_id
            # The framework appends this answer to its history: the next delta starts after it.
            self._scope.seen += 1

        self._scope._guard("generation.end", op)  # noqa: SLF001

    def fail(self, err: Any, end_ms: Optional[int] = None) -> None:
        def op() -> None:
            self.gen["endMs"] = end_ms if end_ms is not None else now_ms()
            self.gen["extra"]["error"] = error_message(err)
            self._scope.turn._note_error()  # noqa: SLF001

        self._scope._guard("generation.fail", op)  # noqa: SLF001


class ToolHandle:
    def __init__(self, call: dict[str, Any], scope: "Scope") -> None:
        self.call = call
        self._scope = scope

    def set_input(self, input: Any) -> None:
        """For frameworks that report a tool's arguments only when it finishes."""

        def op() -> None:
            self.call["input"] = jsonable(input)

        self._scope._guard("tool.input", op)  # noqa: SLF001

    def end(self, output: Any = None, end_ms: Optional[int] = None) -> None:
        def op() -> None:
            self.call["open"] = False
            self.call["endMs"] = end_ms if end_ms is not None else now_ms()
            if output is not None:
                self.call["output"] = jsonable(output)

        self._scope._guard("tool.end", op)  # noqa: SLF001

    def fail(self, err: Any, *, failure_type: Optional[str] = None, interrupt: bool = False, end_ms: Optional[int] = None) -> None:
        def op() -> None:
            self.call["open"] = False
            self.call["endMs"] = end_ms if end_ms is not None else now_ms()
            failure: dict[str, Any] = {"message": error_message(err)}
            if failure_type:
                failure["type"] = failure_type
            if interrupt:
                failure["interrupt"] = True
            self.call["failure"] = failure

        self._scope._guard("tool.fail", op)  # noqa: SLF001


class Scope:
    """A place generations, tools and subagents hang off: the turn root or a subagent."""

    #: Messages of the history already stored in this scope (delta bookkeeping).
    seen: int
    turn: "TurnHandle"

    def _generations(self) -> list[dict[str, Any]]:
        raise NotImplementedError

    def _guard(self, op: str, fn: Callable[[], None]) -> None:
        self.turn._guard_op(op, fn)  # noqa: SLF001

    def _delta(self, messages: list[Message]) -> list[Message]:
        delta = messages[self.seen :] if len(messages) >= self.seen else messages
        self.seen = len(messages)
        return delta

    def start_generation(
        self,
        *,
        model: Optional[str] = None,
        messages: Optional[Iterable[Any]] = None,
        request_id: Optional[str] = None,
        start_ms: Optional[int] = None,
        extra: Optional[Mapping[str, Any]] = None,
    ) -> GenerationHandle:
        t = start_ms if start_ms is not None else now_ms()
        gen: dict[str, Any] = {
            "startMs": t,
            "endMs": t,
            "input": [],
            "output": {"role": "assistant", "content": ""},
            "thinking": [],
            "toolCalls": [],
            "extra": jsonable(dict(extra)) if extra else {},
        }
        handle = GenerationHandle(gen, self)

        def op() -> None:
            if messages is not None:
                gen["input"] = self._delta([to_message(m, "user") for m in messages])
            if model:
                gen["model"] = model
            if request_id:
                gen["requestId"] = request_id
            self._generations().append(gen)

        self._guard("generation.start", op)
        return handle

    def start_tool(
        self,
        name: str,
        input: Any = None,
        *,
        id: Optional[str] = None,
        server: Optional[str] = None,
        start_ms: Optional[int] = None,
        generation: Optional[GenerationHandle] = None,
        extra: Optional[Mapping[str, Any]] = None,
    ) -> ToolHandle:
        t = start_ms if start_ms is not None else now_ms()
        call: dict[str, Any] = {
            "name": name or "tool",
            "startMs": t,
            "endMs": t,
            "input": None,
            "open": True,
            "sources": ["sdk"],
            "subagents": [],
            "extra": {},
        }
        handle = ToolHandle(call, self)

        def op() -> None:
            call["input"] = jsonable(input)
            if id:
                call["id"] = id
            if server:
                call["server"] = server
            if extra:
                call["extra"].update(jsonable(dict(extra)))
            self._owner_of(id, generation, t)["toolCalls"].append(call)

        self._guard("tool.start", op)
        return handle

    def start_subagent(
        self,
        name: str,
        *,
        task: Any = None,
        model: Optional[str] = None,
        type: Optional[str] = None,
        id: Optional[str] = None,
        start_ms: Optional[int] = None,
        parent_tool: Optional[ToolHandle] = None,
        extra: Optional[Mapping[str, Any]] = None,
    ) -> "SubagentScope":
        t = start_ms if start_ms is not None else now_ms()
        run: dict[str, Any] = {
            "name": name or "subagent",
            "startMs": t,
            "endMs": t,
            "status": "running",
            "generations": [],
            "extra": {},
        }
        scope = SubagentScope(run, self.turn)

        def op() -> None:
            if extra:
                run["extra"].update(jsonable(dict(extra)))
            if id:
                run["id"] = id
            if type:
                run["type"] = type
            if model:
                run["model"] = model
            task_text = text_of(task)
            if task_text:
                run["task"] = task_text
            if parent_tool is not None:
                parent_tool.call["subagents"].append(run)
            else:
                self.turn.draft["subagents"].append(run)

        self._guard("subagent.start", op)
        return scope

    def event(self, name: str, detail: Optional[Mapping[str, Any]] = None, ts: Optional[int] = None) -> None:
        def op() -> None:
            d = jsonable(dict(detail)) if detail else {}
            self.turn.draft["events"].append({"ts": ts if ts is not None else now_ms(), "name": name, "detail": d})

        self._guard("event", op)

    def _owner_of(self, call_id: Optional[str], generation: Optional[GenerationHandle], start_ms: int) -> dict[str, Any]:
        """The generation a tool belongs to: explicit → by tool-call id → latest in scope → placeholder."""
        if generation is not None:
            return generation.gen
        gens = self._generations()
        if call_id:
            for g in reversed(gens):
                haystack = json.dumps([g["output"].get("tool_calls"), g["output"].get("content"), g["extra"].get("tool_calls")])
                if call_id in haystack:
                    return g
        if gens:
            return gens[-1]
        # A tool run before any model call (pre-step, direct tool node): kept, and marked as such.
        holder: dict[str, Any] = {
            "startMs": start_ms,
            "endMs": start_ms,
            "input": [],
            "output": {"role": "assistant", "content": ""},
            "thinking": [],
            "toolCalls": [],
            "extra": {"synthetic": "tool calls without a model request"},
        }
        gens.append(holder)
        return holder


class SubagentScope(Scope):
    def __init__(self, run: dict[str, Any], turn: "TurnHandle") -> None:
        self.run = run
        self.turn = turn
        self.seen = 0

    def _generations(self) -> list[dict[str, Any]]:
        gens: list[dict[str, Any]] = self.run["generations"]
        return gens

    @property
    def is_ended(self) -> bool:
        return self.run.get("status") != "running"

    def end(self, output: Any = None, *, status: Optional[str] = None, error: Any = None, end_ms: Optional[int] = None) -> None:
        def op() -> None:
            self.run["endMs"] = end_ms if end_ms is not None else now_ms()
            out = text_of(output)
            if out is not None:
                self.run["output"] = out
            self.run["status"] = "error" if error is not None else (status or "completed")
            if error is not None:
                self.run["extra"]["error"] = error_message(error)

        self._guard("subagent.end", op)


class TurnHandle(Scope):
    def __init__(self, tracer: "Tracer", session_id: str, key: str, draft: dict[str, Any]) -> None:
        self.tracer = tracer
        self.turn = self
        self.session_id = session_id
        self.key = key
        self.draft = draft
        self.seen = 0
        self._ended = False
        self._had_error = False
        #: Owned by the Shipper: a write of this turn is waiting in the queue.
        self._queued = False

    def _generations(self) -> list[dict[str, Any]]:
        gens: list[dict[str, Any]] = self.draft["generations"]
        return gens

    @property
    def is_ended(self) -> bool:
        return self._ended

    def _note_error(self) -> None:
        self._had_error = True

    def _guard_op(self, op: str, fn: Callable[[], None]) -> None:
        tracer = self.tracer
        try:
            with tracer._lock:  # noqa: SLF001
                fn()
        except Exception as err:  # noqa: BLE001 - never raise into the host
            tracer.report(f"{op} failed: {error_message(err)}")
            return
        if not self._ended:
            tracer._changed(self)  # noqa: SLF001

    def set_prompt(self, prompt: Any) -> None:
        """For frameworks that reveal the user's prompt only after the run started."""

        def op() -> None:
            self.draft["userPrompt"] = prompt if isinstance(prompt, str) else (text_of(prompt) or "")

        self._guard("turn.prompt", op)

    def _take_snapshot(self) -> tuple[bytes, bool]:
        """Called by the shipper: the whole turn as one wire snapshot (consistent under the lock)."""
        with self.tracer._lock:  # noqa: SLF001
            self._queued = False
            body = {"agent": self.tracer.agent, "sessionId": self.session_id, "key": self.key, "turn": self.draft}
            return json.dumps(body, ensure_ascii=False, allow_nan=False, default=repr).encode("utf-8"), self._ended

    def end(self, output: Any = None, *, status: Optional[TurnStatus] = None, error: Any = None, end_ms: Optional[int] = None) -> None:
        """Closes the turn (idempotent). Anything still open is closed with it, never left dangling."""
        tracer = self.tracer
        try:
            with tracer._lock:  # noqa: SLF001
                if self._ended:
                    return
                d = self.draft
                d["endMs"] = end_ms if end_ms is not None else now_ms()
                out = text_of(output)
                if out is not None:
                    d["finalOutput"] = out
                d["status"] = "error" if error is not None else (status or ("error" if self._had_error else "completed"))
                if error is not None:
                    d["metadata"]["error"] = error_message(error)
                d["closed"] = True
                for g in d["generations"]:
                    _close_open(g["toolCalls"], d["endMs"])
                for run in d["subagents"]:
                    _close_run(run, d["endMs"])
                self._ended = True
        except Exception as err:  # noqa: BLE001
            tracer.report(f"turn.end failed: {error_message(err)}")
            self._ended = True
        tracer._finish(self)  # noqa: SLF001


def _close_open(calls: list[dict[str, Any]], end_ms: int) -> None:
    for c in calls:
        if c.get("open"):
            c["open"] = False
            c["endMs"] = end_ms
            c.setdefault("failure", {"type": "incomplete", "message": "no completion observed before the turn ended"})
        for run in c.get("subagents", []):
            _close_run(run, end_ms)


def _close_run(run: dict[str, Any], end_ms: int) -> None:
    if run.get("status") == "running":
        run["status"] = "completed"
        run["missingStop"] = True
        run["endMs"] = end_ms
    for g in run.get("generations", []):
        _close_open(g["toolCalls"], end_ms)


# ---------------------------------------------------------------------- tracer

_shared_shippers: dict[tuple[str, str], Shipper] = {}
_shared_lock = threading.Lock()


def _default_shipper(cfg: Config, log: Logger) -> Shipper:
    """
    One worker per (target, home) for the whole process. ``AGENT_TRACE_URL`` + keys
    -> remote target with a self-replayed outbox; else the legacy local collector.
    """
    key = (cfg.url or cfg.endpoint, str(cfg.home))
    with _shared_lock:
        shipper = _shared_shippers.get(key)
        if shipper is None:
            if cfg.url:
                remote: Optional[Transport] = None
                if cfg.public_key and cfg.secret_key and ":" not in cfg.public_key:
                    remote = HttpTransport(cfg.url, public_key=cfg.public_key, secret_key=cfg.secret_key)
                    log(f"sdk remote target {cfg.url} (key {cfg.public_key}) pid={os.getpid()}")
                else:
                    log("sdk AGENT_TRACE_URL is set but AGENT_TRACE_PUBLIC_KEY and AGENT_TRACE_SECRET_KEY are both required: snapshots are spooled to the outbox")
                shipper = Shipper(remote, Spool(cfg.outbox), log, replay=True)
            else:
                transport: Optional[Transport] = HttpTransport(cfg.endpoint, cfg.token) if cfg.token else None
                if transport is None:
                    log(f"sdk no collector token (AGENT_TRACE_TOKEN or {cfg.home / 'collector.token'}): snapshots are spooled to the inbox")
                shipper = Shipper(transport, Spool(cfg.inbox), log)
            _shared_shippers[key] = shipper
        return shipper


_live_tracers: "weakref.WeakSet[Tracer]" = weakref.WeakSet()
_exit_hooked = False


def _at_exit() -> None:
    """Turns the process leaves open are closed as interrupted, then everything is flushed."""
    for tracer in list(_live_tracers):
        try:
            tracer.shutdown("interrupted", timeout_s=5.0)
        except Exception:  # noqa: BLE001
            pass


class Tracer:
    def __init__(
        self,
        agent: str,
        *,
        session_id: Optional[str] = None,
        mode: Optional[DeliveryMode] = None,
        config: Optional[Config] = None,
        transport: Optional[Transport] = None,
        shipper: Optional[Shipper] = None,
        identity: Union[Identity, None, Literal["auto"]] = "auto",
        cwd: Optional[str] = None,
        user_id: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> None:
        global _exit_hooked
        self.config = config or load_config()
        self.agent = agent
        self.mode: DeliveryMode = mode or self.config.mode
        self._log = file_logger(self.config.log_file)
        if shipper is not None:
            self._shipper = shipper
        elif transport is not None:
            self._shipper = Shipper(transport, Spool(self.config.inbox), self._log)
        else:
            self._shipper = _default_shipper(self.config, self._log)
        self.identity: Optional[Identity] = resolve_identity() if identity == "auto" else identity
        self.cwd = cwd if cwd is not None else _safe_cwd()
        self.user_id = user_id
        self.metadata: dict[str, Any] = jsonable(dict(metadata)) if metadata else {}
        stamp = datetime.datetime.now().strftime("%Y%m%d%H%M%S")
        self.default_session = session_id or self.config.session or f"run-{stamp}-{os.getpid()}"
        self._lock = threading.RLock()
        self._open: set[TurnHandle] = set()
        _live_tracers.add(self)
        if not _exit_hooked:
            _exit_hooked = True
            atexit.register(_at_exit)

    @property
    def enabled(self) -> bool:
        return self.config.enabled

    def start_turn(
        self,
        prompt: Any = "",
        *,
        session_id: Optional[str] = None,
        key: Optional[str] = None,
        start_ms: Optional[int] = None,
        attachments: Optional[list[Any]] = None,
        model: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> TurnHandle:
        t = start_ms if start_ms is not None else now_ms()
        draft: dict[str, Any] = {
            "startMs": t,
            "endMs": t,
            "userPrompt": prompt if isinstance(prompt, str) else (text_of(prompt) or ""),
            "attachments": jsonable(list(attachments)) if attachments else [],
            "status": "running",
            "closed": False,
            "generations": [],
            "subagents": [],
            "compactions": [],
            "events": [],
            "metadata": {**self.metadata, **(jsonable(dict(metadata)) if metadata else {})},
        }
        if model:
            draft["model"] = model
        if self.cwd:
            draft["cwd"] = self.cwd
        if self.user_id:
            draft["userId"] = self.user_id
        if self.identity:
            draft["identity"] = dict(self.identity)
        turn = TurnHandle(self, session_id or self.default_session, key or str(uuid.uuid4()), draft)
        with self._lock:
            self._open.add(turn)
        self._changed(turn)
        return turn

    def flush(self, timeout_s: float = 5.0) -> bool:
        """Waits (bounded) until every queued snapshot is delivered or spooled."""
        try:
            return self._shipper.flush(timeout_s)
        except Exception as err:  # noqa: BLE001
            self.report(f"flush failed: {error_message(err)}")
            return False

    def shutdown(self, status: TurnStatus = "interrupted", timeout_s: float = 5.0) -> bool:
        """Ends every open turn and waits for all writes."""
        with self._lock:
            still_open = list(self._open)
        for turn in still_open:
            turn.end(status=status)
        return self.flush(timeout_s)

    def report(self, line: str) -> None:
        self._log(f"{self.agent} sdk {line}")

    def _changed(self, turn: TurnHandle) -> None:
        if self.mode == "stream" and self.config.enabled:
            self._shipper.enqueue(turn)

    def _finish(self, turn: TurnHandle) -> None:
        with self._lock:
            self._open.discard(turn)
        if self.config.enabled:
            self._shipper.enqueue(turn)


def _safe_cwd() -> Optional[str]:
    try:
        return os.getcwd()
    except OSError:
        return None
