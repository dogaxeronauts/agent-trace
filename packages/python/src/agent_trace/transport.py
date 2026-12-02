"""
Delivery of turn snapshots to the collector (``POST /v1/turns``).

One background worker thread per process ships snapshots in order, so the
traced agent never waits on the network. Each queued turn is serialized when
the worker reaches it (coalescing: a burst of stream-mode events becomes one
write of the latest state). When the target is unreachable the snapshot is
spooled: to ``<home>/inbox/`` for the local collector to drain, or, for a
remote target (``replay=True``), to ``<home>/outbox/``, which this process
replays to the same URL once the target answers again.
"""

from __future__ import annotations

import base64
import collections
import datetime
import gzip
import itertools
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import TYPE_CHECKING, Callable, Optional, Protocol

if TYPE_CHECKING:
    from .tracer import TurnHandle


class TransportError(Exception):
    """
    A failed delivery. ``spool`` says whether a later replay could still succeed;
    ``retryable`` whether retrying right away is worthwhile (network, 5xx, 429).
    """

    def __init__(self, message: str, *, spool: bool, retryable: bool = False, status: Optional[int] = None) -> None:
        super().__init__(message)
        self.spool = spool
        self.retryable = retryable
        self.status = status


class Transport(Protocol):
    def ship(self, payload: bytes) -> str:
        """Deliver one JSON snapshot; return a short summary or raise ``TransportError``."""
        ...


_LOOPBACK = {"127.0.0.1", "localhost", "::1", "[::1]"}


def basic_auth(public_key: str, secret_key: str) -> str:
    return "Basic " + base64.b64encode(f"{public_key}:{secret_key}".encode("utf-8")).decode("ascii")


#: Bodies below this go uncompressed: the gzip header would cost more than it saves.
COMPRESS_MIN_BYTES = 1024


def _retryable(status: int) -> bool:
    """Statuses worth retrying (and spooling): timeouts, rate limits, server errors."""
    return status in (408, 425, 429) or status >= 500


class HttpTransport:
    """
    POSTs to ``<url>/v1/turns`` (the URL's path prefix is kept, e.g. ``.../agenttrace``)
    with ``Basic base64(pk:sk)`` or the legacy bearer token. Network errors,
    408/425/429 and 5xx are retried with exponential backoff. Secrets never
    appear in errors or ``repr``.

    Bodies of ``COMPRESS_MIN_BYTES`` or more are sent with ``Content-Encoding:
    gzip``. A collector that predates compression answers 400/415; the body is
    then resent plain once and, if that is accepted, gzip stays off for this
    transport.
    """

    def __init__(
        self,
        endpoint: str,
        token: Optional[str] = None,
        timeout_s: float = 5.0,
        *,
        public_key: Optional[str] = None,
        secret_key: Optional[str] = None,
        attempts: int = 3,
        backoff_s: float = 0.25,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if public_key and secret_key:
            self._auth = basic_auth(public_key, secret_key)
            self._who = f"key {public_key}"
        elif token:
            self._auth = f"Bearer {token}"
            self._who = "collector token"
        else:
            raise ValueError("HttpTransport needs public_key + secret_key or a token")
        self._url = urllib.parse.urljoin(endpoint if endpoint.endswith("/") else endpoint + "/", "v1/turns")
        self._timeout = timeout_s
        self._attempts = max(1, attempts)
        self._backoff = backoff_s
        self._sleep = sleep
        self._gzip = True
        host = urllib.parse.urlsplit(self._url).hostname or ""
        handlers: list[urllib.request.BaseHandler] = []
        # A loopback collector must not be routed through HTTP(S)_PROXY.
        if host in _LOOPBACK:
            handlers.append(urllib.request.ProxyHandler({}))
        self._opener = urllib.request.build_opener(*handlers)

    def __repr__(self) -> str:
        return f"HttpTransport({self._url!r}, {self._who})"

    def ship(self, payload: bytes, attempts: Optional[int] = None) -> str:
        last: Optional[TransportError] = None
        for attempt in range(1, (attempts or self._attempts) + 1):
            if attempt > 1:
                self._sleep(self._backoff * 2 ** (attempt - 2))
            try:
                return self._post(payload)
            except TransportError as err:
                last = err
                if not err.retryable:
                    raise
        assert last is not None
        raise last

    def _post(self, payload: bytes) -> str:
        if not self._gzip or len(payload) < COMPRESS_MIN_BYTES:
            return self._request(payload, compressed=False)
        try:
            return self._request(gzip.compress(payload, compresslevel=6, mtime=0), compressed=True)
        except TransportError as err:
            if err.status not in (400, 415):
                raise
        result = self._request(payload, compressed=False)
        self._gzip = False  # plain was accepted where gzip was not
        return result

    def _request(self, data: bytes, *, compressed: bool) -> str:
        headers = {"Content-Type": "application/json", "Authorization": self._auth}
        if compressed:
            headers["Content-Encoding"] = "gzip"
        req = urllib.request.Request(self._url, data=data, method="POST", headers=headers)
        try:
            with self._opener.open(req, timeout=self._timeout) as res:
                return res.read(512).decode("utf-8", errors="replace")
        except urllib.error.HTTPError as err:
            body = ""
            try:
                body = err.read(200).decode("utf-8", errors="replace")
            except OSError:
                pass
            # 400/413: the snapshot itself is refused; a later replay would be refused too.
            raise TransportError(
                f"target {err.code}: {body}", spool=err.code not in (400, 413), retryable=_retryable(err.code), status=err.code
            ) from None
        except (urllib.error.URLError, OSError, ValueError) as err:
            reason = getattr(err, "reason", err)
            raise TransportError(f"target unreachable: {reason}", spool=True, retryable=True) from None


class Spool:
    """
    Writes snapshots to ``<home>/inbox/<ms>-<pid>-<seq>.json`` (atomic rename, sortable names).

    Bounded: past ``max_files`` the oldest snapshots are evicted, so a target that
    stays down (or a key that stays revoked) can never fill the disk.
    """

    DEFAULT_MAX_FILES = 1000

    def __init__(self, inbox: Path, max_files: int = DEFAULT_MAX_FILES) -> None:
        if max_files < 1:
            raise ValueError(f"max_files must be a positive integer, got {max_files}")
        self._inbox = inbox
        self._max_files = max_files
        self._seq = itertools.count(1)

    def write(self, payload: bytes) -> Path:
        self._inbox.mkdir(parents=True, exist_ok=True)
        name = f"{int(time.time() * 1000):013d}-{os.getpid()}-{next(self._seq):06d}"
        tmp = self._inbox / f"{name}.tmp"
        target = self._inbox / f"{name}.json"
        tmp.write_bytes(payload)
        os.replace(tmp, target)
        self._evict_overflow()
        return target

    def _evict_overflow(self) -> None:
        files = self.pending()
        for path in files[: max(0, len(files) - self._max_files)]:
            try:
                path.unlink()
            except OSError:
                pass  # already replayed or evicted by another process

    def pending(self) -> list[Path]:
        try:
            return sorted(self._inbox.glob("*.json"))
        except OSError:
            return []

    def replay(self, transport: Transport) -> tuple[int, int, int]:
        """
        Client-side replay (remote targets): sends spooled snapshots oldest first,
        stops at the first failure worth retrying later, drops ones the target
        will never accept. Returns ``(sent, dropped, remaining)``.
        """
        files = self.pending()
        sent = dropped = 0
        for i, path in enumerate(files):
            try:
                payload = path.read_bytes()
            except OSError:
                continue
            try:
                transport.ship(payload)
                sent += 1
            except TransportError as err:
                if err.spool:
                    return sent, dropped, len(files) - i
                dropped += 1
            try:
                path.unlink()
            except OSError:
                pass
        return sent, dropped, 0


Logger = Callable[[str], None]


def file_logger(path: Path) -> Logger:
    """Appends to ``hook.log`` like the Node side. Never raises."""
    lock = threading.Lock()

    def log(line: str) -> None:
        try:
            stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            with lock:
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("a", encoding="utf-8") as f:
                    f.write(f"{stamp} {line}\n")
        except Exception:  # noqa: BLE001 - logging must never break the traced agent
            pass

    return log


class Shipper:
    """
    The single delivery worker. ``enqueue`` is O(1) and never blocks on I/O;
    ``flush`` waits (bounded) until everything queued so far has been handled.
    """

    #: After a failed POST, skip the network for this long and spool directly.
    BACKOFF_S = 5.0
    #: While spooling, intermediate (stream) snapshots of one turn are written at most this often.
    STREAM_SPOOL_INTERVAL_S = 2.0

    #: Minimum gap between two replay attempts of the outbox.
    REPLAY_INTERVAL_S = 30.0

    def __init__(self, transport: Optional[Transport], spool: Optional[Spool], log: Logger, *, replay: bool = False) -> None:
        self._transport = transport
        self._spool = spool
        self._log = log
        self._replay = replay and transport is not None and spool is not None
        self._next_replay = 0.0
        self._cond = threading.Condition()
        self._queue: collections.deque[TurnHandle] = collections.deque()
        self._busy = 0
        self._worker: Optional[threading.Thread] = None
        self._down_until = 0.0
        self._last_spool: dict[int, float] = {}

    def enqueue(self, turn: TurnHandle) -> None:
        with self._cond:
            if turn._queued:  # noqa: SLF001 - the queued flag is owned by the shipper
                return
            turn._queued = True  # noqa: SLF001
            self._queue.append(turn)
            self._ensure_worker()
            self._cond.notify_all()

    def flush(self, timeout_s: float = 5.0) -> bool:
        """True when the queue drained in time. Works during interpreter shutdown too."""
        deadline = time.monotonic() + timeout_s
        if self._worker is None or not self._worker.is_alive():
            # No worker (or no new threads allowed at shutdown): deliver inline.
            while time.monotonic() < deadline:
                with self._cond:
                    if not self._queue:
                        return self._busy == 0
                    turn = self._queue.popleft()
                    self._busy += 1
                self._deliver(turn)
            return False
        with self._cond:
            while self._queue or self._busy:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._cond.wait(remaining)
        return True

    # ------------------------------------------------------------------ worker

    def _ensure_worker(self) -> None:
        if self._worker is not None and self._worker.is_alive():
            return
        try:
            worker = threading.Thread(target=self._run, name="agent-trace-shipper", daemon=True)
            worker.start()
            self._worker = worker
        except RuntimeError:
            # Interpreter shutting down: flush() delivers inline.
            self._worker = None

    def _run(self) -> None:
        while True:
            with self._cond:
                while not self._queue:
                    self._cond.wait()
                turn = self._queue.popleft()
                self._busy += 1
            self._deliver(turn)

    def _deliver(self, turn: TurnHandle) -> None:
        try:
            payload, final = turn._take_snapshot()  # noqa: SLF001 - snapshot handshake with the tracer
            self._send(turn, payload, final)
        except Exception as err:  # noqa: BLE001 - the worker must survive anything
            self._log(f"sdk deliver failed: {type(err).__name__}: {err}")
        finally:
            with self._cond:
                self._busy -= 1
                self._cond.notify_all()

    def _send(self, turn: TurnHandle, payload: bytes, final: bool) -> None:
        tracer = turn.tracer
        label = f"{tracer.agent} sdk {tracer.mode}"
        if self._transport is not None and time.monotonic() >= self._down_until:
            t0 = time.perf_counter()
            try:
                summary = self._transport.ship(payload)
                if final or tracer.mode == "stop":
                    self._log(f"{label} ok {(time.perf_counter() - t0) * 1000:.1f}ms session={turn.session_id} {summary.strip()[:200]}")
                self._maybe_replay()
                return
            except TransportError as err:
                self._log(f"{label} error session={turn.session_id} {err}")
                if not err.spool:
                    return
                self._down_until = time.monotonic() + self.BACKOFF_S
        self._spool_payload(turn, payload, final)

    def _maybe_replay(self) -> None:
        """After a successful POST: replay the outbox (worker thread, throttled)."""
        if not self._replay or time.monotonic() < self._next_replay:
            return
        assert self._spool is not None and self._transport is not None
        if not self._spool.pending():
            return
        self._next_replay = time.monotonic() + self.REPLAY_INTERVAL_S
        sent, dropped, remaining = self._spool.replay(self._transport)
        if sent or dropped:
            self._log(f"sdk outbox replayed sent={sent} dropped={dropped} remaining={remaining}")
        if remaining == 0:
            self._next_replay = 0.0

    def _spool_payload(self, turn: TurnHandle, payload: bytes, final: bool) -> None:
        if self._spool is None:
            return
        key = id(turn)
        now = time.monotonic()
        if not final and now - self._last_spool.get(key, 0.0) < self.STREAM_SPOOL_INTERVAL_S:
            # The next (or final) snapshot of this turn supersedes this one.
            return
        try:
            path = self._spool.write(payload)
        except OSError as err:
            self._log(f"{turn.tracer.agent} sdk spool failed session={turn.session_id} {err}")
            return
        if final:
            self._last_spool.pop(key, None)
            self._log(f"{turn.tracer.agent} sdk spooled session={turn.session_id} {path.name}")
        else:
            self._last_spool[key] = now
