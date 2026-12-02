"""``agent-trace init`` saves identity in ``<home>/config.json``; agents pick it up field by field,
with ``AGENT_TRACE_*`` env vars taking precedence."""

from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path

from agent_trace.config import resolve_identity

SAVED = {"orgId": "org-1", "orgName": "RotaEngine Company", "accountId": "acct-1", "accountName": "Test User"}


class ProfileIdentityTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = Path(tempfile.mkdtemp(prefix="atf-profile-"))
        self.env = {"AGENT_TRACE_HOME": str(self.home), "CLAUDE_CONFIG_DIR": str(self.home / "no-claude")}

    def tearDown(self) -> None:
        shutil.rmtree(self.home, ignore_errors=True)

    def test_profile_then_env_override(self) -> None:
        (self.home / "config.json").write_text(json.dumps({"mode": "stream", "identity": SAVED}), encoding="utf-8")
        self.assertEqual(resolve_identity(self.env), SAVED)
        self.assertEqual(resolve_identity({**self.env, "AGENT_TRACE_ACCOUNT": "Other"}), {**SAVED, "accountName": "Other"})

    def test_no_profile_no_env_is_none(self) -> None:
        self.assertIsNone(resolve_identity(self.env))


if __name__ == "__main__":
    unittest.main()
