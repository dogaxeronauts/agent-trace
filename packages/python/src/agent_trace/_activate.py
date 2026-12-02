"""
Imported by ``agent_trace.pth`` at every interpreter start-up unless
``AGENT_TRACE_DISABLED=1``: applies the project's ``.env`` (``AGENT_TRACE_*``
only), then installs the import hook. With no target configured, finished turns
are spooled locally (``~/.agent-trace/inbox``); ``AGENT_TRACE_URL`` plus a key
pair sends them to RotaEngine instead. Nothing here may raise into the host.
"""

from __future__ import annotations

import os

try:
    from ._dotenv import load_project_env

    load_project_env()
    if os.environ.get("AGENT_TRACE_DISABLED") != "1":
        from . import _bootstrap  # noqa: F401 - importing installs the finder
except Exception:  # noqa: BLE001
    pass
