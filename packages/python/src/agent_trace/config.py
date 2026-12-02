"""
Configuration, resolved like the Node side: environment → ``<home>/config.json``
→ defaults. ``AGENT_TRACE_URL`` + ``AGENT_TRACE_PUBLIC_KEY`` + ``AGENT_TRACE_SECRET_KEY``
select a remote target (test UI or RotaEngine API); the legacy endpoint + collector
token still work. Secrets are read here but never logged or repr'd.
"""

from __future__ import annotations

import json
import os
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Mapping, Optional, TypedDict

DeliveryMode = Literal["stop", "stream"]

DEFAULT_ENDPOINT = "http://127.0.0.1:4319"
TOKEN_FILE = "collector.token"
_MIN_TOKEN_LEN = 16


class Identity(TypedDict):
    orgId: Optional[str]
    orgName: Optional[str]
    accountId: Optional[str]
    accountName: Optional[str]


def agent_trace_home(env: Mapping[str, str] = os.environ) -> Path:
    home = env.get("AGENT_TRACE_HOME")
    return Path(home) if home else Path.home() / ".agent-trace"


def _read_json(path: Path) -> dict[str, Any]:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _text(*candidates: Any) -> Optional[str]:
    for c in candidates:
        if isinstance(c, str) and c.strip():
            return c.strip()
    return None


def _nullable(v: Any) -> Optional[str]:
    return v if isinstance(v, str) and v else None


def to_identity(v: Any) -> Optional[Identity]:
    """Mirror of ``toIdentity`` in src/format/atf.ts: ``None`` unless one field is set."""
    if not isinstance(v, Mapping):
        return None
    ident: Identity = {
        "orgId": _nullable(v.get("orgId")),
        "orgName": _nullable(v.get("orgName")),
        "accountId": _nullable(v.get("accountId")),
        "accountName": _nullable(v.get("accountName")),
    }
    return ident if any(ident.values()) else None


def env_identity(env: Mapping[str, str] = os.environ) -> Optional[Identity]:
    return to_identity(
        {
            "orgId": env.get("AGENT_TRACE_ORG_ID"),
            "orgName": env.get("AGENT_TRACE_ORG"),
            "accountId": env.get("AGENT_TRACE_ACCOUNT_ID"),
            "accountName": env.get("AGENT_TRACE_ACCOUNT"),
        }
    )


def claude_identity(env: Mapping[str, str] = os.environ) -> Optional[Identity]:
    """The machine's signed-in Claude account (ids and display names only, never e-mail)."""
    cfg_dir = env.get("CLAUDE_CONFIG_DIR")
    path = Path(cfg_dir) / ".claude.json" if cfg_dir else Path.home() / ".claude.json"
    account = _read_json(path).get("oauthAccount")
    if not isinstance(account, Mapping):
        return None
    return to_identity(
        {
            "orgId": account.get("organizationUuid"),
            "orgName": account.get("organizationName"),
            "accountId": account.get("accountUuid"),
            "accountName": account.get("displayName") or account.get("fullName"),
        }
    )


def profile_identity(env: Mapping[str, str] = os.environ) -> Optional[Identity]:
    """The ``identity`` saved by ``agent-trace init`` in ``<home>/config.json``."""
    return to_identity(_read_json(agent_trace_home(env) / "config.json").get("identity"))


def resolve_identity(env: Mapping[str, str] = os.environ) -> Optional[Identity]:
    """Field by field: env var → ``agent-trace init`` profile; else the signed-in Claude account."""
    from_env, saved = env_identity(env), profile_identity(env)
    if not from_env and not saved:
        return claude_identity(env)
    keys = ("orgId", "orgName", "accountId", "accountName")
    return to_identity({k: (from_env or {}).get(k) or (saved or {}).get(k) for k in keys})


def collector_token(env: Mapping[str, str] = os.environ) -> Optional[str]:
    """``AGENT_TRACE_TOKEN``, else ``<home>/collector.token``; ``None`` when neither exists."""
    from_env = env.get("AGENT_TRACE_TOKEN")
    if from_env and len(from_env) >= _MIN_TOKEN_LEN:
        return from_env
    try:
        token = (agent_trace_home(env) / TOKEN_FILE).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return token if len(token) >= _MIN_TOKEN_LEN else None


@dataclass(frozen=True)
class Config:
    enabled: bool
    mode: DeliveryMode
    endpoint: str
    home: Path
    agent_override: Optional[str] = None
    session: Optional[str] = None
    # Excluded from repr so the token never ends up in a log line or traceback.
    token: Optional[str] = field(default=None, repr=False)
    #: Remote target (test UI or RotaEngine API), path prefix kept, no trailing slash.
    url: Optional[str] = None
    public_key: Optional[str] = None
    secret_key: Optional[str] = field(default=None, repr=False)

    @property
    def outbox(self) -> Path:
        """Client-side spool for a remote target; replayed by the agent itself."""
        return self.home / "outbox"

    @property
    def inbox(self) -> Path:
        return self.home / "inbox"

    @property
    def log_file(self) -> Path:
        return self.home / "hook.log"


def load_config(env: Mapping[str, str] = os.environ) -> Config:
    home = agent_trace_home(env)
    own = _read_json(home / "config.json")
    mode: DeliveryMode = "stream" if _text(env.get("AGENT_TRACE_MODE"), own.get("mode")) == "stream" else "stop"
    return Config(
        enabled=not (env.get("AGENT_TRACE_DISABLED") == "1" or own.get("enabled") is False),
        mode=mode,
        endpoint=_text(env.get("AGENT_TRACE_ENDPOINT")) or DEFAULT_ENDPOINT,
        home=home,
        agent_override=_text(env.get("AGENT_TRACE_AGENT")),
        session=_text(env.get("AGENT_TRACE_SESSION")),
        token=collector_token(env),
        url=normalize_url(env.get("AGENT_TRACE_URL")),
        public_key=_text(env.get("AGENT_TRACE_PUBLIC_KEY")),
        secret_key=_text(env.get("AGENT_TRACE_SECRET_KEY")),
    )


def normalize_url(raw: Optional[str]) -> Optional[str]:
    """http(s) base URL without query, fragment or trailing slash; ``None`` when unset or invalid."""
    text = _text(raw)
    if text is None:
        return None
    parts = urllib.parse.urlsplit(text)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        return None
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, "", "")).rstrip("/")
