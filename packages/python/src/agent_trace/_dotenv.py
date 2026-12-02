"""
Reads ``AGENT_TRACE_*`` keys from a project's ``.env`` (and nothing else), so a
service configured by ``agent-trace connect`` is traced without loading dotenv
itself. Values already in the environment always win. Standard library only and
start-up cheap (``os`` only; ``re`` is loaded once a ``.env`` is found): this
runs from ``agent_trace.pth`` at every interpreter start-up.
"""

from __future__ import annotations

import os

TYPE_CHECKING = False
if TYPE_CHECKING:
    from typing import MutableMapping, Optional, Union

    PathLike = Union[str, "os.PathLike[str]"]

PREFIX = "AGENT_TRACE_"
_ESCAPES = {"n": "\n", "r": "\r", "t": "\t"}
#: A folder holding one of these is a project root: the search for .env stops there.
_ROOT_MARKERS = ("pyproject.toml", "setup.py", "requirements.txt", ".git", "package.json")


def _unquote(raw: str) -> str:
    import re

    if len(raw) >= 2 and raw[0] == raw[-1] == '"':
        return re.sub(r'\\(["\\nrt])', lambda m: _ESCAPES.get(m.group(1), m.group(1)), raw[1:-1])
    if len(raw) >= 2 and raw[0] == raw[-1] == "'":
        return raw[1:-1]
    hash_at = re.search(r"\s#", raw)
    return raw[: hash_at.start()].rstrip() if hash_at else raw


def parse(text: str) -> dict[str, str]:
    """``AGENT_TRACE_*`` entries of dotenv text; every other key is ignored."""
    import re

    entry = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
    out: dict[str, str] = {}
    for line in text.splitlines():
        m = entry.match(line)
        if m and m.group(1).startswith(PREFIX):
            out[m.group(1)] = _unquote(m.group(2))
    return out


def find_dotenv(start: Optional[PathLike] = None) -> Optional[str]:
    """Nearest ``.env`` from ``start`` (default: cwd) upwards, not past the project root."""
    try:
        folder = os.path.realpath(os.fspath(start) if start is not None else os.getcwd())
    except (OSError, TypeError, ValueError):
        return None
    while True:
        candidate = os.path.join(folder, ".env")
        if os.path.isfile(candidate):
            return candidate
        if any(os.path.exists(os.path.join(folder, m)) for m in _ROOT_MARKERS):
            return None
        parent = os.path.dirname(folder)
        if parent == folder:
            return None
        folder = parent


def load_project_env(start: Optional[PathLike] = None, env: Optional[MutableMapping[str, str]] = None) -> list[str]:
    """Copies the project's ``AGENT_TRACE_*`` into ``env`` without overriding; returns the keys applied."""
    target = os.environ if env is None else env
    path = find_dotenv(start)
    if path is None:
        return []
    try:
        with open(path, encoding="utf-8") as fh:
            entries = parse(fh.read())
    except (OSError, UnicodeDecodeError):
        return []
    applied = []
    for key, value in entries.items():
        if key not in target:
            target[key] = value
            applied.append(key)
    return applied
