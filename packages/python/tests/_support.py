"""Shared fixtures for the agent-trace unit tests: an importable source tree, a capturing
transport, a deterministic scripted turn and a mirror of ``decodeSnapshot`` (src/sdk/wire.ts)."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Optional

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PACKAGE_ROOT.parents[1]
_SRC = PACKAGE_ROOT / "src"
if str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

from agent_trace.config import Config, Identity  # noqa: E402
from agent_trace.tracer import DeliveryMode, Tracer, TurnHandle, make_usage  # noqa: E402
from agent_trace.transport import Transport  # noqa: E402

T0 = 1_700_000_000_000
TOKEN = "unit-test-token-0123456789abcdef"
IDENTITY: Identity = {"orgId": "org-test", "orgName": "Test Org", "accountId": "acct-test", "accountName": None}


class CapturingTransport:
    """A ``Transport`` that keeps every shipped snapshot (decoded) in order."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.payloads: list[dict[str, Any]] = []

    def ship(self, payload: bytes) -> str:
        with self._lock:
            self.payloads.append(json.loads(payload.decode("utf-8")))
        return '{"results":[{"turn":1}]}'


def make_config(home: Path, *, mode: DeliveryMode, endpoint: str = "http://127.0.0.1:9", token: Optional[str] = TOKEN) -> Config:
    return Config(enabled=True, mode=mode, endpoint=endpoint, home=home, token=token)


def make_tracer(home: Path, mode: DeliveryMode, transport: Optional[Transport], *, agent: str = "langgraph") -> Tracer:
    return Tracer(agent, mode=mode, config=make_config(home, mode=mode), transport=transport, identity=IDENTITY, cwd="/work")


def temp_home() -> Path:
    return Path(tempfile.mkdtemp(prefix="agent-trace-test-"))


def remove_home(home: Path) -> None:
    shutil.rmtree(home, ignore_errors=True)


def script_turn(tracer: Tracer) -> TurnHandle:
    """A full turn with explicit timestamps: model → tools → agent-as-tool subagent (with a failing
    tool) → final model answer. Identical calls give identical snapshots in any delivery mode."""
    turn = tracer.start_turn("Weather in Istanbul and what to see?", session_id="session-1", key="run-1", start_ms=T0, model="mock-gpt", metadata={"agent": "assistant"})
    g1 = turn.start_generation(model="mock-gpt", request_id="req-1", start_ms=T0 + 1)
    g1.set_input([{"role": "system", "content": "You are helpful."}, {"role": "user", "content": "Weather in Istanbul and what to see?"}], delta=False)
    g1.end(
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": '{"city":"Istanbul"}'}},
                {"id": "call_2", "type": "function", "function": {"name": "ask_researcher", "arguments": '{"question":"sights"}'}},
            ],
        },
        usage=make_usage(40, 12),
        end_ms=T0 + 5,
        extra={"finishReason": "tool_calls"},
    )
    weather = turn.start_tool("get_weather", {"city": "Istanbul"}, id="call_1", start_ms=T0 + 6)
    weather.end("sunny, 21°C", end_ms=T0 + 7)
    research = turn.start_tool("ask_researcher", {"question": "sights"}, id="call_2", start_ms=T0 + 8)
    sub = turn.start_subagent("researcher", task="sights", model="mock-gpt", type="agent-as-tool", id="call_2", start_ms=T0 + 9, parent_tool=research)
    sg = sub.start_generation(model="mock-gpt", request_id="req-2", start_ms=T0 + 10)
    sg.set_input([{"role": "user", "content": "sights"}], delta=False)
    sg.end(
        {"role": "assistant", "content": "", "tool_calls": [{"id": "call_3", "type": "function", "function": {"name": "search_guides", "arguments": '{"query":"Istanbul"}'}}]},
        usage=make_usage(20, 8),
        end_ms=T0 + 12,
    )
    guides = sub.start_tool("search_guides", {"query": "Istanbul"}, id="call_3", start_ms=T0 + 13)
    guides.fail(RuntimeError("guide index offline"), end_ms=T0 + 14)
    sub.end("Galata Tower at sunset", end_ms=T0 + 15)
    research.end("Galata Tower at sunset", end_ms=T0 + 16)
    g2 = turn.start_generation(model="mock-gpt", request_id="req-3", start_ms=T0 + 17)
    g2.set_input([{"role": "tool", "tool_call_id": "call_1", "content": "sunny, 21°C"}, {"role": "tool", "tool_call_id": "call_2", "content": "Galata Tower at sunset"}])
    g2.end("Sunny, 21°C. See the Galata Tower at sunset.", usage=make_usage(80, 20, cache_read=10), end_ms=T0 + 25)
    turn.end("Sunny, 21°C. See the Galata Tower at sunset.", end_ms=T0 + 30)
    return turn


# ---- mirror of decodeSnapshot (src/sdk/wire.ts) ---------------------------------------------------

AGENT_NAME = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
STATUSES = {"completed", "aborted", "error", "interrupted", "running", "unknown"}


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def wire_problems(snapshot: Any) -> list[str]:
    """Every place where ``snapshot`` would be rejected or silently dropped by ``decodeSnapshot``."""
    problems: list[str] = []
    if not isinstance(snapshot, dict):
        return ["snapshot must be an object"]
    if not isinstance(snapshot.get("agent"), str) or not AGENT_NAME.match(snapshot["agent"]):
        problems.append("agent")
    for k in ("sessionId", "key"):
        v = snapshot.get(k)
        if not isinstance(v, str) or not v or len(v) > 256:
            problems.append(k)
    turn = snapshot.get("turn")
    if not isinstance(turn, dict) or not _is_num(turn.get("startMs")):
        return problems + ["turn.startMs"]
    if turn.get("status") not in STATUSES:
        problems.append("turn.status")
    for k in ("endMs",):
        if not _is_num(turn.get(k)):
            problems.append(f"turn.{k}")
    if not isinstance(turn.get("userPrompt"), str):
        problems.append("turn.userPrompt")
    _usage_problems(turn.get("usage"), "turn.usage", problems)
    for i, g in enumerate(turn.get("generations") or []):
        _generation_problems(g, f"turn.generations[{i}]", problems, 0)
    for i, s in enumerate(turn.get("subagents") or []):
        _subagent_problems(s, f"turn.subagents[{i}]", problems, 0)
    return problems


def _usage_problems(u: Any, where: str, problems: list[str]) -> None:
    if u is None:
        return
    if not isinstance(u, dict) or set(u) - {"input", "output", "cacheRead", "cacheWrite"} or not all(_is_num(v) for v in u.values()):
        problems.append(where)


def _generation_problems(g: Any, where: str, problems: list[str], depth: int) -> None:
    if not isinstance(g, dict):
        problems.append(where)
        return
    for k in ("startMs", "endMs"):
        if not _is_num(g.get(k)):
            problems.append(f"{where}.{k}")
    for j, m in enumerate(g.get("input") or []):
        if not isinstance(m, dict) or not isinstance(m.get("role"), str):
            problems.append(f"{where}.input[{j}]")
    out = g.get("output")
    if not isinstance(out, dict) or not isinstance(out.get("role"), str):
        problems.append(f"{where}.output")
    if "model" in g and not isinstance(g["model"], str):
        problems.append(f"{where}.model")
    _usage_problems(g.get("usage"), f"{where}.usage", problems)
    for j, t in enumerate(g.get("toolCalls") or []):
        _tool_problems(t, f"{where}.toolCalls[{j}]", problems, depth)


def _tool_problems(t: Any, where: str, problems: list[str], depth: int) -> None:
    if not isinstance(t, dict) or not isinstance(t.get("name"), str) or not t["name"]:
        problems.append(f"{where}.name")
        return
    for k in ("startMs", "endMs"):
        if not _is_num(t.get(k)):
            problems.append(f"{where}.{k}")
    if "id" in t and not isinstance(t["id"], str):
        problems.append(f"{where}.id")
    for j, s in enumerate(t.get("subagents") or []):
        _subagent_problems(s, f"{where}.subagents[{j}]", problems, depth + 1)


def _subagent_problems(s: Any, where: str, problems: list[str], depth: int) -> None:
    if depth > 16 or not isinstance(s, dict) or not isinstance(s.get("name"), str) or not s["name"]:
        problems.append(f"{where}.name")
        return
    for k in ("startMs", "endMs"):
        if not _is_num(s.get(k)):
            problems.append(f"{where}.{k}")
    if "status" in s and s["status"] not in STATUSES:
        problems.append(f"{where}.status")
    for j, g in enumerate(s.get("generations") or []):
        _generation_problems(g, f"{where}.generations[{j}]", problems, depth)


def skeleton(snapshot: dict[str, Any]) -> dict[str, Any]:
    """The structure the trace tree is built from (names, ids, timing, usage, nesting, status)."""
    turn = snapshot["turn"]

    def tool(t: dict[str, Any]) -> dict[str, Any]:
        return {
            "name": t.get("name"),
            "id": t.get("id"),
            "span": [t.get("startMs"), t.get("endMs")],
            "output": t.get("output"),
            "failure": (t.get("failure") or {}).get("message"),
            "subagents": [sub(s) for s in t.get("subagents") or []],
        }

    def gen(g: dict[str, Any]) -> dict[str, Any]:
        return {
            "model": g.get("model"),
            "span": [g.get("startMs"), g.get("endMs")],
            "usage": g.get("usage"),
            "inputs": len(g.get("input") or []),
            "output": (g.get("output") or {}).get("content"),
            "tools": [tool(t) for t in g.get("toolCalls") or []],
        }

    def sub(s: dict[str, Any]) -> dict[str, Any]:
        return {
            "name": s.get("name"),
            "id": s.get("id"),
            "type": s.get("type"),
            "status": s.get("status"),
            "span": [s.get("startMs"), s.get("endMs")],
            "generations": [gen(g) for g in s.get("generations") or []],
        }

    return {
        "agent": snapshot["agent"],
        "sessionId": snapshot["sessionId"],
        "key": snapshot["key"],
        "status": turn.get("status"),
        "closed": turn.get("closed"),
        "span": [turn.get("startMs"), turn.get("endMs")],
        "finalOutput": turn.get("finalOutput"),
        "identity": turn.get("identity"),
        "generations": [gen(g) for g in turn.get("generations") or []],
        "subagents": [sub(s) for s in turn.get("subagents") or []],
    }


def node_decode(snapshot: dict[str, Any]) -> Optional[dict[str, Any]]:
    """Runs the real ``decodeSnapshot`` from the built TypeScript (``None`` when unavailable)."""
    node = shutil.which("node")
    wire = REPO_ROOT / "dist" / "src" / "sdk" / "wire.js"
    if node is None or not wire.exists():
        return None
    script = (
        f"import {{ decodeSnapshot }} from {json.dumps(wire.as_uri())};"
        "let s='';process.stdin.setEncoding('utf8');"
        "process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify(decodeSnapshot(JSON.parse(s)))));"
    )
    done = subprocess.run(
        [node, "--input-type=module", "-e", script],
        input=json.dumps(snapshot, ensure_ascii=False).encode("utf-8"),
        capture_output=True,
        timeout=60,
        check=True,
    )
    decoded: dict[str, Any] = json.loads(done.stdout.decode("utf-8"))
    return decoded
