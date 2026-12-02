"""Remote targets (test UI or a RotaEngine API): Basic auth, path prefix, retry, client-side
outbox replay and the project ``.env``. Secrets never appear in errors or ``repr``."""

from __future__ import annotations

import base64
import gzip
import io
import shutil
import tempfile
import unittest
import urllib.error
from pathlib import Path
from typing import Any, Optional

import _support  # noqa: F401  (puts src/ on sys.path)

from agent_trace import _dotenv
from agent_trace.config import normalize_url
from agent_trace.transport import HttpTransport, Spool, TransportError, basic_auth

SECRET = "sk-at-0123456789abcdef"


class _Response(io.BytesIO):
    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


class ScriptedOpener:
    """Stands in for urllib's opener: each call takes the next step (status code or 'down')."""

    def __init__(self, *steps: Any) -> None:
        self.steps = list(steps)
        self.requests: list[Any] = []

    def open(self, req: Any, timeout: Optional[float] = None) -> _Response:
        self.requests.append(req)
        step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
        if step == "down":
            raise urllib.error.URLError("connection refused")
        if step >= 300:
            raise urllib.error.HTTPError(req.full_url, step, "err", {}, io.BytesIO(b"nope"))  # type: ignore[arg-type]
        return _Response(b'{"accepted":1}')


def transport(opener: ScriptedOpener, **kw: Any) -> HttpTransport:
    t = HttpTransport("https://rota.example/agenttrace", public_key="pk-at-ops", secret_key=SECRET, sleep=lambda _s: None, **kw)
    t._opener = opener  # type: ignore[assignment]
    return t


class RemoteTransportTest(unittest.TestCase):
    def test_prefixed_url_and_basic_auth(self) -> None:
        opener = ScriptedOpener(202)
        t = transport(opener)
        self.assertEqual(t.ship(b"{}"), '{"accepted":1}')
        req = opener.requests[0]
        self.assertEqual(req.full_url, "https://rota.example/agenttrace/v1/turns")
        expected = "Basic " + base64.b64encode(f"pk-at-ops:{SECRET}".encode()).decode()
        self.assertEqual(req.get_header("Authorization"), expected)
        self.assertEqual(basic_auth("pk-at-ops", SECRET), expected)
        self.assertNotIn(SECRET, repr(t))
        self.assertIn("pk-at-ops", repr(t))

    def test_retries_5xx_and_network_errors_with_backoff(self) -> None:
        waits: list[float] = []
        opener = ScriptedOpener(503, "down", 202)
        t = HttpTransport("https://rota.example/agenttrace", public_key="pk-at-ops", secret_key=SECRET, backoff_s=0.1, sleep=waits.append)
        t._opener = opener  # type: ignore[assignment]
        t.ship(b"{}")
        self.assertEqual(len(opener.requests), 3)
        self.assertEqual(waits, [0.1, 0.2])

    def test_no_retry_on_4xx_and_no_secret_in_error(self) -> None:
        opener = ScriptedOpener(401)
        with self.assertRaises(TransportError) as ctx:
            transport(opener).ship(b"{}")
        self.assertEqual(len(opener.requests), 1)
        self.assertEqual(ctx.exception.status, 401)
        self.assertFalse(ctx.exception.retryable)
        self.assertTrue(ctx.exception.spool, "a key may be fixed later: keep it")
        self.assertNotIn(SECRET, str(ctx.exception))
        with self.assertRaises(TransportError) as bad:
            transport(ScriptedOpener(400)).ship(b"{}")
        self.assertFalse(bad.exception.spool, "a refused snapshot is never replayed")

    def test_gzips_large_bodies_and_falls_back_to_plain_once(self) -> None:
        big = b'{"turn":{"userPrompt":"' + b"x" * 4096 + b'"}}'
        opener = ScriptedOpener(200)
        transport(opener).ship(big)
        req = opener.requests[0]
        self.assertEqual(req.get_header("Content-encoding"), "gzip")
        self.assertEqual(gzip.decompress(req.data), big)
        self.assertLess(len(req.data), len(big) // 10)

        small = ScriptedOpener(200)
        transport(small).ship(b"{}")
        self.assertIsNone(small.requests[0].get_header("Content-encoding"), "small bodies stay plain")

        old = ScriptedOpener(415, 200, 200)
        t = transport(old)
        t.ship(big)
        t.ship(big)
        self.assertEqual([r.get_header("Content-encoding") for r in old.requests], ["gzip", None, None], "plain accepted: gzip stays off")
        self.assertEqual(old.requests[1].data, big)

        refused = ScriptedOpener(400, 400)
        with self.assertRaises(TransportError) as ctx:
            transport(refused).ship(big)
        self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(len(refused.requests), 2, "one plain retry, then the refusal stands")

    def test_needs_a_key_pair_or_token(self) -> None:
        with self.assertRaises(ValueError):
            HttpTransport("https://rota.example", public_key="pk-at-ops")


class OutboxReplayTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="agent-trace-outbox-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.dir, ignore_errors=True)

    def _spool(self, names: list[str]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        for n in names:
            (self.dir / f"{n}.json").write_bytes(n.encode())

    def test_replay_sends_in_order_and_stops_while_the_target_is_down(self) -> None:
        self._spool(["a", "b", "c"])
        down = ScriptedOpener("down")
        self.assertEqual(Spool(self.dir).replay(transport(down, attempts=1)), (0, 0, 3))
        self.assertEqual(len(Spool(self.dir).pending()), 3)

        up = ScriptedOpener(202)
        self.assertEqual(Spool(self.dir).replay(transport(up)), (3, 0, 0))
        self.assertEqual([r.data for r in up.requests], [b"a", b"b", b"c"])
        self.assertEqual(Spool(self.dir).pending(), [])

    def test_replay_drops_refused_snapshots_and_keeps_key_errors(self) -> None:
        self._spool(["a", "b"])
        self.assertEqual(Spool(self.dir).replay(transport(ScriptedOpener(401))), (0, 0, 2))
        self.assertEqual(Spool(self.dir).replay(transport(ScriptedOpener(400, 202))), (1, 1, 0))

    def test_spool_is_bounded_and_evicts_the_oldest(self) -> None:
        spool = Spool(self.dir, max_files=2)
        paths = [spool.write(p) for p in (b"a", b"b", b"c")]
        self.assertEqual(spool.pending(), paths[1:])
        self.assertEqual([p.read_bytes() for p in spool.pending()], [b"b", b"c"])
        with self.assertRaises(ValueError):
            Spool(self.dir, max_files=0)


class ProjectEnvTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="agent-trace-dotenv-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_parse_keeps_only_agent_trace_keys(self) -> None:
        parsed = _dotenv.parse(
            "OPENAI_API_KEY=sk-not-ours\r\n"
            "export AGENT_TRACE_URL=https://rota.example/agenttrace # prod\n"
            'AGENT_TRACE_SECRET_KEY="sk-at-#q\\"x\\n"\n'
            "AGENT_TRACE_PUBLIC_KEY='pk-at-ops'\n"
            "# AGENT_TRACE_MODE=stop\n"
        )
        self.assertEqual(
            parsed,
            {"AGENT_TRACE_URL": "https://rota.example/agenttrace", "AGENT_TRACE_SECRET_KEY": 'sk-at-#q"x\n', "AGENT_TRACE_PUBLIC_KEY": "pk-at-ops"},
        )

    def test_load_walks_up_to_the_project_root_and_never_overrides(self) -> None:
        (self.dir / "pyproject.toml").write_text("")
        (self.dir / ".env").write_text("AGENT_TRACE_MODE=stream\nAGENT_TRACE_URL=http://127.0.0.1:4319\n")
        nested = self.dir / "src" / "pkg"
        nested.mkdir(parents=True)
        env = {"AGENT_TRACE_MODE": "stop"}
        self.assertEqual(_dotenv.load_project_env(nested, env), ["AGENT_TRACE_URL"])
        self.assertEqual(env["AGENT_TRACE_MODE"], "stop")

    def test_search_stops_at_the_project_root(self) -> None:
        (self.dir / ".env").write_text("AGENT_TRACE_URL=http://outside\n")
        inner = self.dir / "svc"
        inner.mkdir()
        (inner / "pyproject.toml").write_text("")
        self.assertIsNone(_dotenv.find_dotenv(inner))

    def test_normalize_url(self) -> None:
        self.assertEqual(normalize_url(" https://rota.example/agenttrace/?x=1#y "), "https://rota.example/agenttrace")
        self.assertIsNone(normalize_url("ftp://x"))
        self.assertIsNone(normalize_url(f"https://pk:{SECRET}@rota.example"))
        self.assertIsNone(normalize_url(""))


if __name__ == "__main__":
    unittest.main()
