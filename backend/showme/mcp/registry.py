"""Persisted MCP server definitions.

Stored as JSON at ``<app_home>/state/mcp_servers.json`` (written with
``atomic_write_json(secure=True)``). The file keeps the NAMES of each server's
env vars and headers, never their values.

Secrets: every env and header VALUE lives in the OS keychain (Windows
Credential Manager, macOS Keychain, Secret Service on Linux) under the vault
account ``mcp:<server id>:<env|header>:<NAME>`` (``showme.secret_store``).
Values are resolved only when a server starts, and they are never returned by
the API: public payloads show ``MASK`` for each name. An update that sends
``MASK`` back keeps the stored value.

Migration: a registry written by an earlier build held the values in the file.
On load those values move into the keychain and are removed from the file. If
the keychain refuses the write, the values stay in the file (marked pending)
and the move is retried on the next load or save. The public payload reports
this as ``secret_storage: "file_pending_keychain"``.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from showme import secret_store
from showme.persistence_helpers import atomic_write_json

LOG = logging.getLogger("showme.mcp.registry")

MASK = "********"
TRANSPORTS = ("stdio", "http")
_NAME_MAX = 64
_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_HEADER_KEY_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")
_MAX_ARGS = 64
_MAX_ENV = 64
_MAX_HEADERS = 32
_MAX_VALUE = 4096
_MAX_TOOL_NAME = 256


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def secret_account(server_id: str, kind: str, name: str) -> str:
    """Vault account for one env or header value of one server."""
    return f"mcp:{server_id}:{kind}:{name}"


def _clean_str(value: Any, field_name: str, *, max_len: int, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ValueError(f"{field_name} must be a string")
    value = value.strip()
    if required and not value:
        raise ValueError(f"{field_name} is required")
    if len(value) > max_len:
        raise ValueError(f"{field_name} is longer than {max_len} characters")
    if "\x00" in value or "\n" in value or "\r" in value:
        raise ValueError(f"{field_name} contains a control character")
    return value


def _clean_str_map(value: Any, field_name: str, key_re: re.Pattern[str], *, max_items: int) -> dict[str, str]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError(f"{field_name} must be an object")
    if len(value) > max_items:
        raise ValueError(f"{field_name} has more than {max_items} entries")
    out: dict[str, str] = {}
    for key, val in value.items():
        if not isinstance(key, str) or not key_re.match(key):
            raise ValueError(f"{field_name} key {key!r} is not allowed")
        if not isinstance(val, str):
            raise ValueError(f"{field_name}.{key} must be a string")
        if len(val) > _MAX_VALUE or "\x00" in val:
            raise ValueError(f"{field_name}.{key} is too long or contains NUL")
        out[key] = val
    return out


def _check_masked(values: dict[str, str], known: list[str], field_name: str) -> None:
    for key, val in values.items():
        if val == MASK and key not in known:
            raise ValueError(f"{field_name}.{key} has no stored value; enter the value")


def validate_fields(data: dict[str, Any], existing: "ServerRecord | None" = None) -> dict[str, Any]:
    """Validate and normalise the user-editable fields of a server.

    The returned ``env`` and ``headers`` map each name to its new value. A value
    equal to ``MASK`` means "keep the stored value" and is allowed only for a
    name the existing record already has.
    """
    name = _clean_str(data.get("name", existing.name if existing else ""), "name", max_len=_NAME_MAX, required=True)
    transport = data.get("transport", existing.transport if existing else "stdio")
    if transport not in TRANSPORTS:
        raise ValueError("transport must be 'stdio' or 'http'")

    args_raw = data.get("args", existing.args if existing else [])
    if args_raw is None:
        args_raw = []
    if not isinstance(args_raw, list) or len(args_raw) > _MAX_ARGS:
        raise ValueError(f"args must be a list of at most {_MAX_ARGS} strings")
    args = [_clean_str(a, "args[]", max_len=2048) for a in args_raw]

    env = _clean_str_map(data.get("env"), "env", _ENV_KEY_RE, max_items=_MAX_ENV)
    _check_masked(env, existing.env_keys if existing else [], "env")
    headers = _clean_str_map(data.get("headers"), "headers", _HEADER_KEY_RE, max_items=_MAX_HEADERS)
    _check_masked(headers, existing.header_keys if existing else [], "headers")

    command = _clean_str(data.get("command", existing.command if existing else ""), "command", max_len=1024)
    url = _clean_str(data.get("url", existing.url if existing else ""), "url", max_len=2048)
    if transport == "stdio":
        if not command:
            raise ValueError("command is required for stdio servers")
        url = ""
        headers = {}
    else:
        if not url:
            raise ValueError("url is required for http servers")
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError("url must be an absolute http or https URL")
        command = ""
        args = []
        env = {}

    auto_start = bool(data.get("auto_start", existing.auto_start if existing else False))
    enabled = bool(data.get("enabled", existing.enabled if existing else True))
    return {
        "name": name,
        "transport": transport,
        "command": command,
        "args": args,
        "env": env,
        "url": url,
        "headers": headers,
        "auto_start": auto_start,
        "enabled": enabled,
    }


def resolve_secret_values(rec: "ServerRecord") -> tuple[dict[str, str], dict[str, str], list[str]]:
    """Real env and header values for launching ``rec``, plus the names with no stored value.

    Raises ``secret_store.SecretStoreError`` when the keychain cannot be read.
    """
    env: dict[str, str] = {}
    headers: dict[str, str] = {}
    missing: list[str] = []
    groups = (
        ("env", rec.env_keys, rec.pending_env, env),
        ("header", rec.header_keys, rec.pending_headers, headers),
    )
    for kind, names, pending, out in groups:
        for name in names:
            if name in pending:
                out[name] = pending[name]
                continue
            value = secret_store.read_mcp_secret(secret_account(rec.id, kind, name))
            if value is None:
                missing.append(f"{kind}:{name}")
            else:
                out[name] = value
    return env, headers, missing


@dataclass
class ServerRecord:
    id: str
    name: str
    transport: str
    command: str = ""
    args: list[str] = field(default_factory=list)
    env_keys: list[str] = field(default_factory=list)
    url: str = ""
    header_keys: list[str] = field(default_factory=list)
    auto_start: bool = False
    enabled: bool = True
    tool_enabled: dict[str, bool] = field(default_factory=dict)
    created_at: str = ""
    updated_at: str = ""
    # Values read from an older registry file that the keychain has not accepted yet.
    pending_env: dict[str, str] = field(default_factory=dict)
    pending_headers: dict[str, str] = field(default_factory=dict)

    @property
    def secret_storage(self) -> str:
        return "file_pending_keychain" if (self.pending_env or self.pending_headers) else "keychain"

    def to_public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "transport": self.transport,
            "command": self.command,
            "args": list(self.args),
            "env": {k: MASK for k in self.env_keys},
            "env_keys": sorted(self.env_keys),
            "url": self.url,
            "headers": {k: MASK for k in self.header_keys},
            "header_keys": sorted(self.header_keys),
            "auto_start": self.auto_start,
            "enabled": self.enabled,
            "secret_storage": self.secret_storage,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    def to_storage(self) -> dict[str, Any]:
        """The registry file row. Values appear here only while a migration is pending."""
        data = self.to_public()
        data["env"] = dict(self.pending_env)
        data["headers"] = dict(self.pending_headers)
        data["tool_enabled"] = dict(self.tool_enabled)
        data.pop("secret_storage", None)
        return data

    @classmethod
    def from_storage(cls, raw: dict[str, Any]) -> "ServerRecord":
        pending_env = {str(k): str(v) for k, v in (raw.get("env") or {}).items()}
        pending_headers = {str(k): str(v) for k, v in (raw.get("headers") or {}).items()}
        env_keys = raw.get("env_keys")
        header_keys = raw.get("header_keys")
        return cls(
            id=str(raw["id"]),
            name=str(raw.get("name") or "server"),
            transport=str(raw.get("transport") or "stdio"),
            command=str(raw.get("command") or ""),
            args=[str(a) for a in raw.get("args") or []],
            env_keys=sorted({str(k) for k in (env_keys if isinstance(env_keys, list) else pending_env)}),
            url=str(raw.get("url") or ""),
            header_keys=sorted({str(k) for k in (header_keys if isinstance(header_keys, list) else pending_headers)}),
            auto_start=bool(raw.get("auto_start", False)),
            enabled=bool(raw.get("enabled", True)),
            tool_enabled={str(k): bool(v) for k, v in (raw.get("tool_enabled") or {}).items()},
            created_at=str(raw.get("created_at") or ""),
            updated_at=str(raw.get("updated_at") or ""),
            pending_env=pending_env,
            pending_headers=pending_headers,
        )


_EDITABLE_FIELDS = ("name", "transport", "command", "args", "url", "auto_start", "enabled")


class ServerRegistry:
    """Thread-safe JSON-backed registry of MCP server definitions."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()
        self._servers: dict[str, ServerRecord] = self._load()
        with self._lock:
            if any(rec.pending_env or rec.pending_headers for rec in self._servers.values()):
                self._migrate_pending_all()

    # -- persistence ---------------------------------------------------
    def _load(self) -> dict[str, ServerRecord]:
        if not self.path.is_file():
            return {}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            items = raw.get("servers", []) if isinstance(raw, dict) else []
            out: dict[str, ServerRecord] = {}
            for item in items:
                if isinstance(item, dict) and item.get("id"):
                    rec = ServerRecord.from_storage(item)
                    out[rec.id] = rec
            return out
        except (OSError, ValueError, KeyError, TypeError):
            # Keep the unreadable file for inspection instead of silently overwriting it.
            backup = self.path.with_suffix(".corrupt.json")
            try:
                self.path.replace(backup)
            except OSError:
                pass
            return {}

    def _save(self) -> None:
        payload = {"version": 2, "servers": [rec.to_storage() for rec in self._servers.values()]}
        atomic_write_json(self.path, payload, secure=True)

    def _migrate_pending_all(self) -> None:
        """Move values left in the file by an older build into the keychain, then rewrite the file."""
        changed = False
        for rec in self._servers.values():
            if not (rec.pending_env or rec.pending_headers):
                continue
            if self._migrate_pending(rec):
                changed = True
        if changed:
            self._save()

    def _migrate_pending(self, rec: ServerRecord) -> bool:
        """True when none of the record's values are held in the file any more."""
        if not (rec.pending_env or rec.pending_headers):
            return True
        try:
            for kind, pending in (("env", rec.pending_env), ("header", rec.pending_headers)):
                for name, value in pending.items():
                    secret_store.save_mcp_secret(secret_account(rec.id, kind, name), value)
        except (secret_store.SecretStoreError, ValueError) as exc:
            LOG.warning("MCP server %s: keychain refused its values (%s)", rec.id, type(exc).__name__)
            return False
        rec.pending_env = {}
        rec.pending_headers = {}
        return True

    def _write_secrets(
        self,
        rec: ServerRecord,
        kind: str,
        values: dict[str, str],
        old_keys: list[str],
        old_pending: dict[str, str],
    ) -> list[str]:
        """Write new values to the keychain and delete removed ones. Returns the new name list."""
        try:
            for name, value in values.items():
                account = secret_account(rec.id, kind, name)
                if value == MASK:
                    # Keep what is stored; a value still held in the file moves to the keychain now.
                    if name in old_pending:
                        secret_store.save_mcp_secret(account, old_pending[name])
                    continue
                secret_store.save_mcp_secret(account, value)
            for name in old_keys:
                if name not in values:
                    secret_store.delete_mcp_secret(secret_account(rec.id, kind, name))
        except (secret_store.SecretStoreError, ValueError) as exc:
            raise ValueError(f"the OS keychain refused the {kind} values: {exc}") from exc
        return sorted(values)

    def _delete_secrets(self, rec: ServerRecord) -> None:
        for kind, names in (("env", rec.env_keys), ("header", rec.header_keys)):
            for name in names:
                account = secret_account(rec.id, kind, name)
                try:
                    secret_store.delete_mcp_secret(account)
                except (secret_store.SecretStoreError, ValueError) as exc:
                    LOG.warning("MCP secret %s not removed from the keychain (%s)", account, type(exc).__name__)

    # -- queries -------------------------------------------------------
    def list(self) -> list[ServerRecord]:
        with self._lock:
            return sorted(self._servers.values(), key=lambda r: (r.created_at, r.name))

    def get(self, server_id: str) -> ServerRecord | None:
        with self._lock:
            return self._servers.get(server_id)

    # -- mutations -----------------------------------------------------
    def create(self, data: dict[str, Any]) -> ServerRecord:
        fields = validate_fields(data)
        for kind, values in (("env", fields["env"]), ("header", fields["headers"])):
            if any(v == MASK for v in values.values()):
                raise ValueError(f"{kind} values must be entered when a server is created")
        now = _now()
        with self._lock:
            rec = ServerRecord(
                id=uuid.uuid4().hex[:16],
                name=fields["name"],
                transport=fields["transport"],
                command=fields["command"],
                args=fields["args"],
                url=fields["url"],
                auto_start=fields["auto_start"],
                enabled=fields["enabled"],
                created_at=now,
                updated_at=now,
            )
            rec.env_keys = self._write_secrets(rec, "env", fields["env"], [], {})
            rec.header_keys = self._write_secrets(rec, "header", fields["headers"], [], {})
            self._servers[rec.id] = rec
            self._save()
            return rec

    def update(self, server_id: str, patch: dict[str, Any]) -> ServerRecord:
        with self._lock:
            existing = self._servers.get(server_id)
            if existing is None:
                raise KeyError(server_id)
            merged: dict[str, Any] = {key: getattr(existing, key) for key in _EDITABLE_FIELDS}
            merged["args"] = list(existing.args)
            merged.update({k: v for k, v in patch.items() if v is not None and k not in ("env", "headers")})
            # A patch without env or headers keeps every stored name (sent as MASK).
            env_in = patch.get("env")
            headers_in = patch.get("headers")
            merged["env"] = env_in if env_in is not None else {k: MASK for k in existing.env_keys}
            merged["headers"] = headers_in if headers_in is not None else {k: MASK for k in existing.header_keys}
            fields = validate_fields(merged, existing)

            env_keys = self._write_secrets(existing, "env", fields["env"], existing.env_keys, existing.pending_env)
            header_keys = self._write_secrets(
                existing, "header", fields["headers"], existing.header_keys, existing.pending_headers
            )
            for key in _EDITABLE_FIELDS:
                setattr(existing, key, fields[key])
            existing.env_keys = env_keys
            existing.header_keys = header_keys
            # Every value still held in the file was moved to the keychain by the writes above.
            existing.pending_env = {}
            existing.pending_headers = {}
            existing.updated_at = _now()
            self._save()
            return existing

    def delete(self, server_id: str) -> bool:
        with self._lock:
            rec = self._servers.get(server_id)
            if rec is None:
                return False
            self._delete_secrets(rec)
            del self._servers[server_id]
            self._save()
            return True

    def set_tool_enabled(self, server_id: str, tool_names: list[str], enabled: bool) -> dict[str, bool]:
        with self._lock:
            rec = self._servers.get(server_id)
            if rec is None:
                raise KeyError(server_id)
            for name in tool_names:
                if not isinstance(name, str) or not name or len(name) > _MAX_TOOL_NAME:
                    raise ValueError("tool name must be a non-empty string up to 256 characters")
                rec.tool_enabled[name] = bool(enabled)
            self._save()
            return dict(rec.tool_enabled)


__all__ = [
    "MASK",
    "ServerRecord",
    "ServerRegistry",
    "TRANSPORTS",
    "resolve_secret_values",
    "secret_account",
    "validate_fields",
]
