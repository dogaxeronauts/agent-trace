"""Helpers shared by adapters whose framework reports the full message history on every model call."""

from __future__ import annotations

import threading
from typing import Any, Hashable, Mapping, Sequence


def _role(m: Any) -> str:
    return str(m.get("role") or "") if isinstance(m, Mapping) else ""


class HistoryTrimmer:
    """
    Turns "the whole conversation sent to the model" into "what is new in this request",
    per scope (a turn or a subagent), so each message is stored once:

    * first request of a session's first turn  → everything (system prompt included)
    * first request of a later turn / subagent → system messages + everything from the last user message
    * later requests in the same scope         → only what was appended since the previous request
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._seen: dict[Hashable, int] = {}
        self._sessions: set[Hashable] = set()

    def first_turn_of(self, session: Hashable) -> bool:
        """True exactly once per session in this process."""
        with self._lock:
            if session in self._sessions:
                return False
            self._sessions.add(session)
            return True

    def new_messages(self, scope: Hashable, full: Sequence[Any], *, keep_all: bool) -> list[Any]:
        msgs = list(full)
        with self._lock:
            seen = self._seen.get(scope)
            # The model's answer is appended to the history before the next request.
            self._seen[scope] = len(msgs) + 1
        if seen is not None:
            return msgs[seen:] if len(msgs) >= seen else msgs
        if keep_all:
            return msgs
        last_user = max((i for i, m in enumerate(msgs) if _role(m) == "user"), default=0)
        return [m for m in msgs[:last_user] if _role(m) in ("system", "developer")] + msgs[last_user:]

    def forget(self, scope: Hashable) -> None:
        with self._lock:
            self._seen.pop(scope, None)
