"""The snapshot the tracer posts matches ``decodeSnapshot`` (src/sdk/wire.ts), and stream ≡ stop."""

from __future__ import annotations

import time
import unittest
from typing import Any

from _support import (
    IDENTITY,
    T0,
    CapturingTransport,
    make_tracer,
    node_decode,
    remove_home,
    script_turn,
    skeleton,
    temp_home,
    wire_problems,
)


class SlowCapturingTransport(CapturingTransport):
    """Delays each POST so stream mode demonstrably ships intermediate snapshots."""

    def ship(self, payload: bytes) -> str:
        time.sleep(0.01)
        return super().ship(payload)


def run_scenario(mode: str, transport: CapturingTransport) -> list[dict[str, Any]]:
    home = temp_home()
    try:
        tracer = make_tracer(home, mode, transport)  # type: ignore[arg-type]
        script_turn(tracer)
        if not tracer.flush(10.0):
            raise AssertionError("shipper did not drain")
        return list(transport.payloads)
    finally:
        remove_home(home)


class SnapshotShapeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        payloads = run_scenario("stop", CapturingTransport())
        assert len(payloads) == 1, payloads
        cls.snapshot = payloads[0]

    def test_envelope(self) -> None:
        s = self.snapshot
        self.assertEqual(set(s), {"agent", "sessionId", "key", "turn"})
        self.assertEqual((s["agent"], s["sessionId"], s["key"]), ("langgraph", "session-1", "run-1"))
        self.assertEqual(wire_problems(s), [])

    def test_turn_fields(self) -> None:
        turn = self.snapshot["turn"]
        self.assertEqual(turn["status"], "completed")
        self.assertTrue(turn["closed"])
        self.assertEqual((turn["startMs"], turn["endMs"]), (T0, T0 + 30))
        self.assertEqual(turn["userPrompt"], "Weather in Istanbul and what to see?")
        self.assertEqual(turn["finalOutput"], "Sunny, 21°C. See the Galata Tower at sunset.")
        self.assertEqual(turn["identity"], IDENTITY)
        self.assertEqual(turn["cwd"], "/work")
        self.assertEqual(turn["model"], "mock-gpt")

    def test_tree(self) -> None:
        turn = self.snapshot["turn"]
        self.assertEqual(turn["subagents"], [], "an agent-as-tool subagent lives under its tool, not at the top level")
        g1, g2 = turn["generations"]
        self.assertEqual(g1["model"], "mock-gpt")
        self.assertEqual(g1["usage"], {"input": 40, "output": 12, "cacheRead": 0, "cacheWrite": 0})
        self.assertEqual([m["role"] for m in g1["input"]], ["system", "user"])
        self.assertEqual(g1["output"]["role"], "assistant")
        self.assertEqual([(t["name"], t["id"]) for t in g1["toolCalls"]], [("get_weather", "call_1"), ("ask_researcher", "call_2")])
        weather, research = g1["toolCalls"]
        self.assertEqual(weather["input"], {"city": "Istanbul"})
        self.assertEqual(weather["output"], "sunny, 21°C")
        (sub,) = research["subagents"]
        self.assertEqual((sub["name"], sub["id"], sub["type"], sub["status"]), ("researcher", "call_2", "agent-as-tool", "completed"))
        (sg,) = sub["generations"]
        (guides,) = sg["toolCalls"]
        self.assertEqual((guides["name"], guides["id"]), ("search_guides", "call_3"))
        self.assertEqual(guides["failure"]["message"], "guide index offline")
        self.assertEqual(g2["usage"]["cacheRead"], 10)
        self.assertEqual(g2["output"]["content"], "Sunny, 21°C. See the Galata Tower at sunset.")

    def test_typescript_decoder_accepts_it_unchanged(self) -> None:
        decoded = node_decode(self.snapshot)
        if decoded is None:
            self.skipTest("node or dist/src/sdk/wire.js is unavailable (run `npm run build`)")
        self.assertNotIn("error", decoded, decoded)
        self.assertEqual(skeleton(decoded), skeleton(self.snapshot))

    def test_typescript_decoder_rejects_what_the_mirror_rejects(self) -> None:
        bad = dict(self.snapshot, agent="Bad Agent!")
        self.assertIn("agent", wire_problems(bad))
        decoded = node_decode(bad)
        if decoded is None:
            self.skipTest("node or dist/src/sdk/wire.js is unavailable (run `npm run build`)")
        self.assertIn("error", decoded)


class StreamStopEquivalenceTest(unittest.TestCase):
    def test_stream_final_equals_stop(self) -> None:
        stop = run_scenario("stop", CapturingTransport())
        stream = run_scenario("stream", SlowCapturingTransport())
        self.assertEqual(len(stop), 1)
        self.assertGreaterEqual(len(stream), 2, "stream mode re-posts the snapshot as the turn changes")
        self.assertEqual(stream[-1], stop[0])

    def test_intermediate_snapshots_are_open_and_valid(self) -> None:
        stream = run_scenario("stream", SlowCapturingTransport())
        for payload in stream[:-1]:
            self.assertFalse(payload["turn"]["closed"])
            self.assertEqual(payload["turn"]["status"], "running")
            self.assertEqual(wire_problems(payload), [])
            self.assertEqual((payload["sessionId"], payload["key"]), ("session-1", "run-1"))
        self.assertTrue(stream[-1]["turn"]["closed"])

    def test_snapshots_grow_monotonically(self) -> None:
        stream = run_scenario("stream", SlowCapturingTransport())
        ends = [p["turn"]["endMs"] for p in stream]
        self.assertEqual(ends, sorted(ends))

    def test_identical_runs_give_identical_snapshots(self) -> None:
        self.assertEqual(run_scenario("stop", CapturingTransport()), run_scenario("stop", CapturingTransport()))


if __name__ == "__main__":
    unittest.main()
