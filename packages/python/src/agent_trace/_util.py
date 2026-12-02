"""Small, dependency-free helpers shared by the tracer and the adapters."""

from __future__ import annotations

import dataclasses
import datetime
import enum
import json
import math
import time
from collections.abc import Mapping
from typing import Any, Optional

JsonValue = Any
"""Anything ``json.dumps`` accepts without a ``default`` hook."""

_MAX_DEPTH = 32
_MAX_ITEMS = 10_000


def now_ms() -> int:
    """Wall-clock time in epoch milliseconds (the unit of every timestamp in a turn)."""
    return int(time.time() * 1000)


def to_ms(value: Any) -> Optional[int]:
    """Epoch ms from a datetime, an ISO-8601 string, epoch seconds or epoch ms."""
    try:
        if value is None:
            return None
        if isinstance(value, datetime.datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=datetime.timezone.utc)
            return int(value.timestamp() * 1000)
        if isinstance(value, str):
            text = value.strip()
            if not text:
                return None
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            return to_ms(datetime.datetime.fromisoformat(text))
        if isinstance(value, (int, float)) and math.isfinite(value):
            # Seconds before ~2286 are < 1e10; anything bigger is already ms.
            return int(value * 1000) if value < 1e10 else int(value)
    except (ValueError, TypeError, OverflowError, OSError):
        return None
    return None


def error_message(err: Any) -> str:
    """Human-readable error text for any exception or error-like value."""
    if isinstance(err, BaseException):
        text = str(err)
        return text if text else type(err).__name__
    if isinstance(err, str):
        return err
    try:
        return json.dumps(jsonable(err))
    except (TypeError, ValueError):
        return repr(err)


def text_of(value: Any) -> Optional[str]:
    """A string for a turn/subagent output: strings verbatim, everything else as JSON."""
    if value is None:
        return None
    if isinstance(value, str):
        return value
    try:
        return json.dumps(jsonable(value), ensure_ascii=False)
    except (TypeError, ValueError):
        return repr(value)


def _model_dump(value: Any) -> Any:
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        try:
            return dump(mode="json")
        except TypeError:
            return dump()
    return _MISSING


_MISSING = object()


def jsonable(value: Any, _depth: int = 0, _seen: Optional[set[int]] = None) -> JsonValue:
    """
    A JSON-safe deep copy of ``value``. Copying on entry also decouples the
    trace from objects the host keeps mutating (message lists, state dicts).
    Never raises: anything unknown degrades to ``repr``.
    """
    try:
        if value is None or isinstance(value, (bool, str)):
            return value
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            return value if math.isfinite(value) else str(value)
        if _depth >= _MAX_DEPTH:
            return f"<max depth: {type(value).__name__}>"
        seen = _seen if _seen is not None else set()
        ident = id(value)
        if ident in seen:
            return f"<cycle: {type(value).__name__}>"
        if isinstance(value, enum.Enum):
            return jsonable(value.value, _depth + 1, seen)
        if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
            return value.isoformat()
        if isinstance(value, (bytes, bytearray, memoryview)):
            return bytes(value).decode("utf-8", errors="replace")
        seen.add(ident)
        try:
            if isinstance(value, Mapping):
                out: dict[str, Any] = {}
                for i, (k, v) in enumerate(value.items()):
                    if i >= _MAX_ITEMS:
                        break
                    out[k if isinstance(k, str) else str(k)] = jsonable(v, _depth + 1, seen)
                return out
            if isinstance(value, (list, tuple, set, frozenset)):
                items = list(value)[:_MAX_ITEMS]
                return [jsonable(v, _depth + 1, seen) for v in items]
            dumped = _model_dump(value)
            if dumped is not _MISSING:
                return jsonable(dumped, _depth + 1, seen)
            if dataclasses.is_dataclass(value) and not isinstance(value, type):
                return {f.name: jsonable(getattr(value, f.name, None), _depth + 1, seen) for f in dataclasses.fields(value)}
            for attr in ("to_dict", "dict", "to_json_dict"):
                fn = getattr(value, attr, None)
                if callable(fn):
                    try:
                        result = fn()
                    except Exception:  # noqa: BLE001 - foreign objects may raise anything
                        continue
                    if isinstance(result, Mapping):
                        return jsonable(result, _depth + 1, seen)
            return repr(value)
        finally:
            seen.discard(ident)
    except Exception:  # noqa: BLE001 - tracing must never raise into the host
        try:
            return repr(value)
        except Exception:  # noqa: BLE001
            return f"<unrepresentable {type(value).__name__}>"


def first_str(*values: Any) -> Optional[str]:
    """The first non-empty string among ``values``."""
    for v in values:
        if isinstance(v, str) and v:
            return v
    return None


def get(obj: Any, *names: str) -> Any:
    """First present attribute or mapping key among ``names`` (``None`` if none)."""
    if obj is None:
        return None
    for name in names:
        if isinstance(obj, Mapping):
            if name in obj and obj[name] is not None:
                return obj[name]
        else:
            try:
                v = getattr(obj, name, None)
            except Exception:  # noqa: BLE001 - properties of foreign objects may raise
                v = None
            if v is not None:
                return v
    return None


def parse_json_maybe(value: Any) -> Any:
    """Tool arguments often arrive as a JSON string: decode it when it is one."""
    if not isinstance(value, str):
        return value
    text = value.strip()
    if text[:1] in ("{", "["):
        try:
            return json.loads(text)
        except ValueError:
            return value
    return value
