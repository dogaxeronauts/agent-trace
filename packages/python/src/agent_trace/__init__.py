"""
agent-trace for Python: lossless turn traces (our own ATF format) for agent
frameworks, shipped to the ``agent-trace ui`` collector.

Zero-code: ``pip install`` this package; supported frameworks are instrumented
the moment the application imports them (``AGENT_TRACE_DISABLED=1`` opts out).
With no target configured, turns are spooled locally for the ``agent-trace``
collector; ``AGENT_TRACE_URL`` plus a key pair sends them to RotaEngine. Manual use::

    from agent_trace import Tracer, make_usage
    tracer = Tracer("my-agent")
    turn = tracer.start_turn("hi", session_id="s1")
    gen = turn.start_generation(model="gpt", messages=[{"role": "user", "content": "hi"}])
    gen.end("hello", usage=make_usage(3, 1))
    turn.end("hello")

Names are resolved lazily so the start-up bootstrap stays tiny.
"""

from __future__ import annotations

import importlib

TYPE_CHECKING = False  # not `typing.TYPE_CHECKING`: importing typing costs ~7 ms at every start-up
if TYPE_CHECKING:
    from typing import Any

    from .config import Config, Identity, load_config
    from .tracer import GenerationHandle, Scope, SubagentScope, ToolHandle, Tracer, TurnHandle, Usage, make_usage
    from .transport import HttpTransport, Shipper, Spool, Transport, TransportError

_EXPORTS: dict[str, str] = {
    "Config": "config",
    "Identity": "config",
    "load_config": "config",
    "GenerationHandle": "tracer",
    "Scope": "tracer",
    "SubagentScope": "tracer",
    "ToolHandle": "tracer",
    "Tracer": "tracer",
    "TurnHandle": "tracer",
    "Usage": "tracer",
    "make_usage": "tracer",
    "HttpTransport": "transport",
    "Shipper": "transport",
    "Spool": "transport",
    "Transport": "transport",
    "TransportError": "transport",
}

__all__ = sorted(_EXPORTS)
__version__ = "0.1.3"


def __getattr__(name: str) -> Any:
    module = _EXPORTS.get(name)
    if module is None:
        raise AttributeError(f"module 'agent_trace' has no attribute {name!r}")
    value = getattr(importlib.import_module(f".{module}", __name__), name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return __all__
