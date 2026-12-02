"""
Zero-code auto-instrumentation, imported by ``agent_trace.pth`` at interpreter
start-up (through ``_activate``) unless ``AGENT_TRACE_DISABLED`` is ``1``
(environment or the project's ``.env``).

It installs one ``sys.meta_path`` finder that watches for the framework
modules we know. When the application imports one, the module executes
normally and its adapter is installed right after, through the framework's own
callback / event API. Applications that never import a framework pay nothing
beyond one set lookup per import. Nothing here may raise into the host.
"""

from __future__ import annotations

import _thread
import importlib
import os
import sys

# Start-up budget: everything above is already loaded by the interpreter. ``typing``,
# ``threading`` and ``importlib.abc`` (which pulls in ``importlib.resources``) would
# add ~30 ms to every Python process, so the finder and loader are duck-typed.
TYPE_CHECKING = False
if TYPE_CHECKING:
    import types
    from importlib.machinery import ModuleSpec
    from typing import Any, Optional, Sequence

#: Module whose import triggers an adapter → adapter module (each exposes ``install(module) -> bool``).
TARGETS: dict[str, str] = {
    "langchain_core.callbacks.manager": "agent_trace.adapters.langchain",
    "agents": "agent_trace.adapters.openai_agents",
    "crewai": "agent_trace.adapters.crewai",
    "llama_index.core.instrumentation": "agent_trace.adapters.llamaindex",
    "pydantic_ai.agent": "agent_trace.adapters.pydantic_ai",
    "autogen_agentchat": "agent_trace.adapters.autogen",
    "semantic_kernel.kernel": "agent_trace.adapters.semantic_kernel",
    "semantic_kernel.connectors.ai.chat_completion_client_base": "agent_trace.adapters.semantic_kernel",
    "semantic_kernel.agents.chat_completion.chat_completion_agent": "agent_trace.adapters.semantic_kernel",
}

_installed: set[str] = set()
_lock = _thread.RLock()


def _log(line: str) -> None:
    try:
        from .runtime import log

        log(line)
    except Exception:  # noqa: BLE001
        pass


def dispatch(name: str, module: types.ModuleType) -> None:
    """Install the adapter for ``name`` into the freshly executed ``module`` (once)."""
    with _lock:
        if name in _installed:
            return
        _installed.add(name)
    try:
        adapter = importlib.import_module(TARGETS[name])
        ok = bool(adapter.install(module))
        _log(f"python register {name} {'installed' if ok else 'skipped'} pid={os.getpid()}")
    except Exception as err:  # noqa: BLE001 - a broken adapter must never break the app
        _log(f"python register {name} failed: {type(err).__name__}: {err}")


class _PostImportLoader:
    """Runs the original loader, then the adapter. Restores the real loader on the module."""

    def __init__(self, inner: Any, name: str) -> None:
        self._inner = inner
        self._name = name

    def create_module(self, spec: ModuleSpec) -> Optional[types.ModuleType]:
        create = getattr(self._inner, "create_module", None)
        return create(spec) if callable(create) else None

    def exec_module(self, module: types.ModuleType) -> None:
        try:
            module.__loader__ = self._inner
            if module.__spec__ is not None:
                module.__spec__.loader = self._inner
        except (AttributeError, TypeError):
            pass
        self._inner.exec_module(module)
        dispatch(self._name, module)

    def __getattr__(self, attr: str) -> Any:
        return getattr(self._inner, attr)


class _Finder:
    def __init__(self) -> None:
        self._busy = _thread._local()

    def find_spec(
        self, fullname: str, path: Optional[Sequence[str]], target: Optional[types.ModuleType] = None
    ) -> Optional[ModuleSpec]:
        if fullname not in TARGETS or fullname in _installed:
            return None
        busy: set[str] = getattr(self._busy, "names", None) or set()
        if fullname in busy:
            return None
        busy.add(fullname)
        self._busy.names = busy
        try:
            for finder in sys.meta_path:
                if finder is self:
                    continue
                find = getattr(finder, "find_spec", None)
                if not callable(find):
                    continue
                spec = find(fullname, path, target)
                if spec is None:
                    continue
                if spec.loader is not None and hasattr(spec.loader, "exec_module"):
                    spec.loader = _PostImportLoader(spec.loader, fullname)
                return spec
            return None
        except Exception:  # noqa: BLE001 - fall back to the normal import machinery
            return None
        finally:
            busy.discard(fullname)


_FINDER_MARK = "_agent_trace_finder"


def install() -> None:
    if any(getattr(f, _FINDER_MARK, False) for f in sys.meta_path):
        return
    finder = _Finder()
    setattr(finder, _FINDER_MARK, True)
    sys.meta_path.insert(0, finder)
    # Frameworks imported before us (unusual for a .pth hook) are instrumented right away.
    for name in TARGETS:
        module = sys.modules.get(name)
        if module is not None:
            dispatch(name, module)


def _enabled(env: Any = os.environ) -> bool:
    return env.get("AGENT_TRACE_DISABLED") != "1"


try:
    if _enabled():
        install()
except Exception as _err:  # noqa: BLE001
    _log(f"python register failed: {type(_err).__name__}: {_err}")
