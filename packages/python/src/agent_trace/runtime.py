"""Process-wide tracer registry shared by every adapter (one tracer per agent name)."""

from __future__ import annotations

import threading
from typing import Optional

from .config import Config, load_config
from .tracer import Tracer

_tracers: dict[str, Tracer] = {}
_lock = threading.Lock()
_config: Optional[Config] = None


def config() -> Config:
    global _config
    if _config is None:
        _config = load_config()
    return _config


def tracer_for(agent: str) -> Tracer:
    """The shared tracer for ``agent`` (``AGENT_TRACE_AGENT`` overrides the adapter's name)."""
    cfg = config()
    name = cfg.agent_override or agent
    with _lock:
        tracer = _tracers.get(name)
        if tracer is None:
            tracer = Tracer(name, config=cfg)
            _tracers[name] = tracer
        return tracer


def log(line: str) -> None:
    """A line in ``<home>/hook.log`` (never raises)."""
    from .transport import file_logger

    file_logger(config().log_file)(line)
