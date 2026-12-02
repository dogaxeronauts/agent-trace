"""Tracing must never raise into the host agent: misuse, odd inputs, failing transports and
adapters, and broken framework objects are all absorbed."""

from __future__ import annotations

import asyncio
import types
import unittest
from typing import Any

from _support import CapturingTransport, make_tracer, remove_home, script_turn, temp_home, wire_problems

from agent_trace import _bootstrap, runtime
from agent_trace.adapters import semantic_kernel as sk_adapter


class FailingTransport:
    def __init__(self) -> None:
        self.calls = 0

    def ship(self, payload: bytes) -> str:
        self.calls += 1
        raise RuntimeError("collector exploded")


class Circular:
    def __init__(self) -> None:
        self.me = self

    def __repr__(self) -> str:
        raise ValueError("unrepresentable")


class TracerRobustnessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_home()
        self.transport = CapturingTransport()
        self.tracer = make_tracer(self.home, "stream", self.transport)

    def tearDown(self) -> None:
        remove_home(self.home)

    def test_double_end_and_operations_after_end(self) -> None:
        turn = script_turn(self.tracer)
        turn.end("again")
        turn.end(status="error", error=RuntimeError("late"))
        gen = turn.start_generation(model="late")
        gen.end("late")
        gen.end("twice")
        tool = turn.start_tool("late_tool", {}, id="x")
        tool.fail(RuntimeError("late"))
        tool.end("twice")
        sub = turn.start_subagent("late_sub")
        sub.end()
        sub.end()
        self.assertTrue(self.tracer.flush(10.0))
        final = self.transport.payloads[-1]
        self.assertEqual(final["turn"]["status"], "completed")
        self.assertEqual(final["turn"]["finalOutput"], "Sunny, 21°C. See the Galata Tower at sunset.")
        self.assertEqual(wire_problems(final), [])

    def test_odd_inputs_are_serialized(self) -> None:
        circular: dict[str, Any] = {}
        circular["self"] = circular
        turn = self.tracer.start_turn(Circular(), session_id="s", key="k")
        gen = turn.start_generation(model=None, messages=[Circular(), {"role": "user", "content": b"\xff"}, 42, None])  # type: ignore[arg-type]
        gen.end({"role": "assistant", "content": [circular]}, usage={"input": "x"})  # type: ignore[arg-type]
        tool = turn.start_tool("t", {"set": {1, 2}, "obj": object(), "loop": circular, "fn": len})
        tool.end(Circular())
        turn.end(float("nan"))
        self.assertTrue(self.tracer.flush(10.0))
        self.assertEqual(wire_problems(self.transport.payloads[-1]), [])

    def test_failing_transport_does_not_raise(self) -> None:
        transport = FailingTransport()
        tracer = make_tracer(self.home, "stream", transport)
        script_turn(tracer)
        self.assertTrue(tracer.flush(10.0))
        self.assertGreaterEqual(transport.calls, 1)
        log = (self.home / "hook.log").read_text(encoding="utf-8")
        self.assertIn("deliver failed", log)

    def test_shutdown_closes_open_turns(self) -> None:
        turn = self.tracer.start_turn("hi", session_id="s", key="open")
        turn.start_tool("slow", {})
        self.assertTrue(self.tracer.shutdown(timeout_s=10.0))
        final = self.transport.payloads[-1]
        self.assertTrue(final["turn"]["closed"])
        self.assertEqual(final["turn"]["status"], "interrupted")


class BootstrapRobustnessTest(unittest.TestCase):
    def test_failing_adapter_never_raises(self) -> None:
        name = "agent_trace_test_target"
        broken = types.ModuleType("agent_trace_test_broken_adapter")

        def install(module: types.ModuleType) -> bool:
            raise RuntimeError("adapter bug")

        broken.install = install  # type: ignore[attr-defined]
        import sys

        sys.modules[broken.__name__] = broken
        _bootstrap.TARGETS[name] = broken.__name__
        try:
            _bootstrap.dispatch(name, types.ModuleType(name))
            _bootstrap.dispatch(name, types.ModuleType(name))
        finally:
            _bootstrap.TARGETS.pop(name, None)
            sys.modules.pop(broken.__name__, None)

    def test_missing_adapter_module_never_raises(self) -> None:
        name = "agent_trace_test_missing"
        _bootstrap.TARGETS[name] = "agent_trace.adapters.does_not_exist"
        try:
            _bootstrap.dispatch(name, types.ModuleType(name))
        finally:
            _bootstrap.TARGETS.pop(name, None)

    def test_adapter_install_with_an_unexpected_module_never_raises(self) -> None:
        for adapter in ("langchain", "openai_agents", "crewai", "llamaindex", "pydantic_ai", "autogen", "semantic_kernel"):
            module = __import__(f"agent_trace.adapters.{adapter}", fromlist=["install"])
            with self.subTest(adapter=adapter):
                self.assertIsInstance(module.install(types.ModuleType("unrelated.module")), bool)

    def test_semantic_kernel_ignores_unrelated_modules(self) -> None:
        self.assertFalse(sk_adapter.install(types.ModuleType("unrelated.module")))


class SemanticKernelFilterTest(unittest.TestCase):
    """The SK filters always call ``next`` exactly once and pass host exceptions through unchanged."""

    def setUp(self) -> None:
        self.home = temp_home()
        self.transport = CapturingTransport()
        self.tracer = make_tracer(self.home, "stop", self.transport, agent=sk_adapter.AGENT)
        self._previous = runtime._tracers.get(sk_adapter.AGENT)  # noqa: SLF001 - isolate the shared registry
        runtime._tracers[sk_adapter.AGENT] = self.tracer  # noqa: SLF001

    def tearDown(self) -> None:
        if self._previous is None:
            runtime._tracers.pop(sk_adapter.AGENT, None)  # noqa: SLF001
        else:
            runtime._tracers[sk_adapter.AGENT] = self._previous  # noqa: SLF001
        remove_home(self.home)

    def _call(self, flt: Any, context: Any, error: BaseException | None = None) -> int:
        calls = 0

        async def nxt(ctx: Any) -> None:
            nonlocal calls
            calls += 1
            if error is not None:
                raise error

        asyncio.run(flt(context, nxt))
        return calls

    def test_broken_contexts_still_call_next(self) -> None:
        weird = types.SimpleNamespace(arguments=5, function=types.SimpleNamespace(name=None), result=Circular())
        for flt in (sk_adapter._function_invocation_filter, sk_adapter._auto_function_invocation_filter):  # noqa: SLF001
            for context in (object(), None, weird, types.SimpleNamespace(function_call_content=Circular())):
                with self.subTest(filter=flt.__name__, context=type(context).__name__):
                    self.assertEqual(self._call(flt, context), 1)

    def test_host_exceptions_propagate_unchanged(self) -> None:
        err = KeyError("host failure")
        context = types.SimpleNamespace(function=types.SimpleNamespace(name="f", fully_qualified_name="P-f"), arguments={"input": "hi"})
        with self.assertRaises(KeyError) as caught:
            self._call(sk_adapter._function_invocation_filter, context, err)  # noqa: SLF001
        self.assertIs(caught.exception, err)
        self.assertTrue(self.tracer.flush(10.0))
        final = self.transport.payloads[-1]["turn"]
        self.assertEqual(final["status"], "error")
        self.assertTrue(final["closed"])

    def test_top_level_function_is_a_turn(self) -> None:
        context = types.SimpleNamespace(
            function=types.SimpleNamespace(name="f", fully_qualified_name="P-f"),
            arguments={"input": "hello", "thread_id": "sk-thread"},
            result=types.SimpleNamespace(value="world"),
        )
        self.assertEqual(self._call(sk_adapter._function_invocation_filter, context), 1)  # noqa: SLF001
        self.assertTrue(self.tracer.flush(10.0))
        payload = self.transport.payloads[-1]
        self.assertEqual((payload["agent"], payload["sessionId"]), ("semantic-kernel", "sk-thread"))
        self.assertEqual(payload["turn"]["userPrompt"], "hello")
        self.assertEqual(payload["turn"]["finalOutput"], "world")
        self.assertEqual(wire_problems(payload), [])


if __name__ == "__main__":
    unittest.main()
