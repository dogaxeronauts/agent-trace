"""When the collector is unreachable (or no token exists) snapshots land in ``<home>/inbox``; the
token never appears in a payload or in hook.log."""

from __future__ import annotations

import json
import socket
import unittest
from pathlib import Path
from typing import Any

from _support import TOKEN, make_config, remove_home, script_turn, temp_home, wire_problems

from agent_trace.tracer import Tracer
from agent_trace.transport import HttpTransport, Spool


def closed_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port: int = s.getsockname()[1]
    return port


def inbox_payloads(home: Path) -> list[dict[str, Any]]:
    inbox = home / "inbox"
    if not inbox.is_dir():
        return []
    return [json.loads(p.read_text(encoding="utf-8")) for p in sorted(inbox.glob("*.json"))]


class SpoolFallbackTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_home()

    def tearDown(self) -> None:
        remove_home(self.home)

    def _run(self, mode: str, *, token: Any) -> list[dict[str, Any]]:
        endpoint = f"http://127.0.0.1:{closed_port()}"
        cfg = make_config(self.home, mode=mode, endpoint=endpoint, token=token)  # type: ignore[arg-type]
        transport = HttpTransport(endpoint, token, timeout_s=2.0) if token else None
        tracer = Tracer("crewai", mode=mode, config=cfg, transport=transport, identity=None, cwd="/work")  # type: ignore[arg-type]
        if transport is None:
            # The process-wide default shipper: no token → spool only.
            tracer = Tracer("crewai", mode=mode, config=cfg, identity=None, cwd="/work")  # type: ignore[arg-type]
        script_turn(tracer)
        self.assertTrue(tracer.flush(15.0))
        return inbox_payloads(self.home)

    def test_unreachable_collector_stop_mode(self) -> None:
        (payload,) = self._run("stop", token=TOKEN)
        self.assertEqual(wire_problems(payload), [])
        self.assertTrue(payload["turn"]["closed"])
        self.assertEqual(payload["agent"], "crewai")

    def test_unreachable_collector_stream_mode_keeps_the_final_snapshot(self) -> None:
        payloads = self._run("stream", token=TOKEN)
        self.assertGreaterEqual(len(payloads), 1)
        final = [p for p in payloads if p["turn"]["closed"]]
        self.assertEqual(len(final), 1)
        self.assertEqual(final[0]["turn"]["status"], "completed")

    def test_missing_token_spools(self) -> None:
        payloads = self._run("stop", token=None)
        self.assertEqual(len(payloads), 1)
        self.assertTrue(payloads[0]["turn"]["closed"])
        log = (self.home / "hook.log").read_text(encoding="utf-8")
        self.assertIn("no collector token", log)

    def test_token_is_never_written(self) -> None:
        self._run("stop", token=TOKEN)
        log = (self.home / "hook.log").read_text(encoding="utf-8")
        self.assertIn("spooled", log)
        self.assertNotIn(TOKEN, log)
        for path in (self.home / "inbox").glob("*.json"):
            self.assertNotIn(TOKEN, path.read_text(encoding="utf-8"))

    def test_config_repr_hides_the_token(self) -> None:
        self.assertNotIn(TOKEN, repr(make_config(self.home, mode="stop")))

    def test_spool_file_names_are_unique_and_ordered(self) -> None:
        spool = Spool(self.home / "inbox")
        paths = [spool.write(b'{"n":%d}' % i) for i in range(5)]
        self.assertEqual(len({p.name for p in paths}), 5)
        self.assertEqual([json.loads(p.read_text())["n"] for p in sorted(paths)], list(range(5)))


if __name__ == "__main__":
    unittest.main()
