"""
Ships ``agent_trace.pth`` into the root of site-packages (where the ``site``
module executes it at start-up), for regular and editable installs alike.
All metadata lives in pyproject.toml.
"""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any, Mapping

from setuptools import setup
from setuptools.command.build_py import build_py

PTH = "agent_trace.pth"
SRC = Path(__file__).resolve().parent / "src" / PTH


class build_py_with_pth(build_py):  # noqa: N801 - setuptools command naming
    """Regular wheels: the .pth sits next to the package in purelib."""

    def run(self) -> None:
        super().run()
        target = Path(self.build_lib) / PTH
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SRC, target)

    def get_outputs(self, include_bytecode: bool = True) -> list[str]:
        return [*super().get_outputs(include_bytecode), str(Path(self.build_lib) / PTH)]


cmdclass: dict[str, Any] = {"build_py": build_py_with_pth}

try:
    from setuptools.command.editable_wheel import editable_wheel
except ImportError:  # very old setuptools: regular installs still get the .pth
    editable_wheel = None

if editable_wheel is not None and hasattr(editable_wheel, "_select_strategy"):

    class _StrategyWithPth:
        """Wraps setuptools' editable strategy and adds our start-up .pth to the editable wheel."""

        def __init__(self, inner: Any) -> None:
            self._inner = inner

        def __call__(self, wheel: Any, files: list[str], mapping: Mapping[str, str]) -> object:
            result = self._inner(wheel, files, mapping)
            wheel.writestr(PTH, SRC.read_bytes())
            return result

        def __enter__(self) -> "_StrategyWithPth":
            self._inner.__enter__()
            return self

        def __exit__(self, *exc: object) -> None:
            self._inner.__exit__(*exc)

    class editable_wheel_with_pth(editable_wheel):  # type: ignore[misc, valid-type]  # noqa: N801
        def _select_strategy(self, *args: Any, **kwargs: Any) -> Any:
            return _StrategyWithPth(super()._select_strategy(*args, **kwargs))

    cmdclass["editable_wheel"] = editable_wheel_with_pth


setup(cmdclass=cmdclass)
