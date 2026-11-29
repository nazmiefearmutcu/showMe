"""MCP server secrets: env and header values live in the OS keychain, never in the registry file.

Covers the keychain round-trip, the migration of values an older build left in
the file (including a keychain that refuses the move), the missing-value error
state before a process starts, and cleanup on delete. The vault is an in-memory
fake (conftest) and no process or network is used.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from showme import secret_store
from showme.mcp import manager as manager_mod
from showme.mcp.manager import McpManager
from showme.mcp.registry import MASK, ServerRegistry, resolve_secret_values, secret_account
from showme.mcp.results import ResultStore
from showme.secret_store import SecretStoreError


class RefusingVault:
    """A vault that stores values in memory but can be switched to refuse every write or read."""

    def __init__(self) -> None:
        self.items: dict[str, str] = {}
        self.refuse = False

    def get(self, account: str) -> str | None:
        if self.refuse:
            raise SecretStoreError("OS vault read failed: Locked")
        return self.items.get(account)

    def set(self, account: str, value: str) -> None:
        if self.refuse:
            raise SecretStoreError("OS vault write failed: Locked")
        self.items[account] = value

    def delete(self, account: str) -> bool:
        if self.refuse:
            raise SecretStoreError("OS vault delete failed: Locked")
        return self.items.pop(account, None) is not None


@pytest.fixture
def vault():
    fake = RefusingVault()
    secret_store.set_vault_for_tests(fake)
    yield fake
    secret_store.set_vault_for_tests(None)


def _registry_path(tmp_path: Path) -> Path:
    return tmp_path / "state" / "mcp_servers.json"


def _write_legacy_file(tmp_path: Path) -> str:
    """A registry file in the shape the previous build wrote: values in the file."""
    path = _registry_path(tmp_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    row = {
        "id": "legacy01",
        "name": "legacy",
        "transport": "stdio",
        "command": "node",
        "args": ["server.js"],
        "env": {"API_TOKEN": "legacy-secret-value"},
        "url": "",
        "headers": {},
        "auto_start": False,
        "enabled": True,
        "tool_enabled": {},
        "created_at": "2026-11-01T00:00:00+00:00",
        "updated_at": "2026-11-01T00:00:00+00:00",
    }
    path.write_text(json.dumps({"version": 1, "servers": [row]}), encoding="utf-8")
    return str(path)


def test_create_and_resolve_keeps_values_out_of_the_file(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "api", "transport": "http", "url": "https://mcp.example.test/mcp",
                      "headers": {"Authorization": "Bearer t0k"}})
    text = _registry_path(tmp_path).read_text(encoding="utf-8")
    assert "t0k" not in text and "Authorization" in text
    assert vault.items[secret_account(rec.id, "header", "Authorization")] == "Bearer t0k"
    _env, headers, missing = resolve_secret_values(reg.get(rec.id))
    assert headers == {"Authorization": "Bearer t0k"} and missing == []


def test_legacy_plaintext_values_move_to_keychain_on_load(vault, tmp_path):
    _write_legacy_file(tmp_path)
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.get("legacy01")
    assert rec is not None and rec.to_public()["secret_storage"] == "keychain"
    assert "legacy-secret-value" not in _registry_path(tmp_path).read_text(encoding="utf-8")
    assert vault.items[secret_account("legacy01", "env", "API_TOKEN")] == "legacy-secret-value"
    env, _h, missing = resolve_secret_values(rec)
    assert env == {"API_TOKEN": "legacy-secret-value"} and missing == []


def test_legacy_values_stay_pending_while_keychain_refuses_then_migrate(vault, tmp_path):
    _write_legacy_file(tmp_path)
    vault.refuse = True
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.get("legacy01")
    assert rec.to_public()["secret_storage"] == "file_pending_keychain"
    # Still usable for launch, and still honest that the file holds the value.
    env, _h, _m = resolve_secret_values(rec)
    assert env == {"API_TOKEN": "legacy-secret-value"}
    assert "legacy-secret-value" in _registry_path(tmp_path).read_text(encoding="utf-8")

    vault.refuse = False
    reg2 = ServerRegistry(_registry_path(tmp_path))
    assert reg2.get("legacy01").to_public()["secret_storage"] == "keychain"
    assert "legacy-secret-value" not in _registry_path(tmp_path).read_text(encoding="utf-8")
    assert vault.items[secret_account("legacy01", "env", "API_TOKEN")] == "legacy-secret-value"


def test_keychain_refusal_on_create_saves_nothing(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    vault.refuse = True
    with pytest.raises(ValueError, match="keychain refused"):
        reg.create({"name": "s", "command": "node", "env": {"K": "v"}})
    assert reg.list() == []
    assert not _registry_path(tmp_path).exists() or "\"K\"" not in _registry_path(tmp_path).read_text(encoding="utf-8")


def test_update_can_rename_without_touching_stored_values(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"K": "v"}})
    reg.update(rec.id, {"name": "renamed", "env": {"K": MASK}})
    env, _h, _m = resolve_secret_values(reg.get(rec.id))
    assert env == {"K": "v"}


def test_update_rejects_mask_for_a_name_without_a_stored_value(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"K": "v"}})
    with pytest.raises(ValueError, match="has no stored value"):
        reg.update(rec.id, {"env": {"NEW_ONE": MASK}})


def test_removing_a_name_deletes_its_keychain_entry(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"A": "1", "B": "2"}})
    reg.update(rec.id, {"env": {"A": MASK}})
    assert secret_account(rec.id, "env", "B") not in vault.items
    assert reg.get(rec.id).env_keys == ["A"]


def test_delete_removes_every_keychain_entry_of_the_server(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"A": "1"}})
    assert reg.delete(rec.id) is True
    assert vault.items == {}


def test_mcp_accounts_are_namespaced_away_from_provider_keys(vault):
    with pytest.raises(ValueError):
        secret_store.save_mcp_secret("fred", "x")
    with pytest.raises(ValueError):
        secret_store.read_mcp_secret("openai")
    secret_store.save_mcp_secret("mcp:abc:env:K", "v")
    assert secret_store.read_mcp_secret("mcp:abc:env:K") == "v"


@pytest.mark.asyncio
async def test_start_reports_missing_value_without_launching(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"TOKEN": "x"}})
    vault.items.clear()  # the keychain lost the value
    launched: list[str] = []

    def factory(record, on_log):
        launched.append(record.id)
        raise AssertionError("no process may start with a missing secret")

    mgr = McpManager(reg, results=ResultStore(tmp_path / "res"), transport_factory=factory)
    status = mgr.start(rec.id)
    assert status["status"] == "error"
    assert "env:TOKEN" in status["last_error"]
    assert launched == []


def test_start_reports_a_locked_keychain_as_an_error_state(vault, tmp_path):
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"TOKEN": "x"}})
    vault.refuse = True
    mgr = McpManager(reg, results=ResultStore(tmp_path / "res"), transport_factory=lambda *_: None)
    status = mgr.start(rec.id)
    assert status["status"] == "error"
    assert "OS keychain unavailable" in status["last_error"]


def test_default_transport_receives_resolved_env_from_keychain(vault, tmp_path, monkeypatch):
    seen: dict[str, object] = {}

    class RecordingStdio:
        def __init__(self, command, args, env=None, on_log=None):
            seen["env"] = dict(env or {})

    monkeypatch.setattr(manager_mod, "StdioTransport", RecordingStdio)
    reg = ServerRegistry(_registry_path(tmp_path))
    rec = reg.create({"name": "s", "command": "node", "env": {"TOKEN": "from-keychain"}})
    manager_mod.default_transport_factory(reg.get(rec.id), lambda *_: None)
    assert seen["env"] == {"TOKEN": "from-keychain"}
