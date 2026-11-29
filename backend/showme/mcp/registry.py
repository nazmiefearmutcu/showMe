"""Persisted MCP server definitions.

Stored as JSON at ``<app_home>/state/mcp_servers.json`` (written with
``atomic_write_json(secure=True)``, so 0600 where the OS supports it).

Secrets: env and header *values* are kept in that file because showMe has
no keychain wrapper for MCP yet. They are never returned by the API; every
value is masked as ``MASK`` in public payloads, and an update that sends
``MASK`` back keeps the stored value. Keychain migration is tracked as a
follow-up in the parity report.
"""
from __future__ import annotations

import json
import re
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from showme.persistence_helpers import atomic_write_json

MASK = "********"
TRANSPORTS = ("stdio", "http")
_NAME_MAX = 64
_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_HEADER_KEY_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")
_MAX_ARGS = 64
_MAX_ENV = 64
_MAX_TOOL_NAME = 256


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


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
        if len(val) > 4096 or "\x00" in val:
            raise ValueError(f"{field_name}.{key} is too long or contains NUL")
        out[key] = val
    return out


def validate_fields(data: dict[str, Any], existing: "ServerRecord | None" = None) -> dict[str, Any]:
    """Validate and normalise the user-editable fields of a server.

    Masked values (``MASK``) in ``env``/``headers`` keep the stored value of
    ``existing`` so the UI can round-trip a record without learning secrets.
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

    env_in = data.get("env")
    env = _clean_str_map(env_in, "env", _ENV_KEY_RE, max_items=_MAX_ENV)
    if existing is not None and isinstance(env_in, dict):
        for key, val in list(env.items()):
            if val == MASK and key in existing.env:
                env[key] = existing.env[key]
    elif env_in is None and existing is not None:
        env = dict(existing.env)

    headers_in = data.get("headers")
    headers = _clean_str_map(headers_in, "headers", _HEADER_KEY_RE, max_items=32)
    if existing is not None and isinstance(headers_in, dict):
        for key, val in list(headers.items()):
            if val == MASK and key in existing.headers:
                headers[key] = existing.headers[key]
    elif headers_in is None and existing is not None:
        headers = dict(existing.headers)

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


@dataclass
class ServerRecord:
    id: str
    name: str
    transport: str
    command: str = ""
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    url: str = ""
    headers: dict[str, str] = field(default_factory=dict)
    auto_start: bool = False
    enabled: bool = True
    tool_enabled: dict[str, bool] = field(default_factory=dict)
    created_at: str = ""
    updated_at: str = ""

    def to_public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "transport": self.transport,
            "command": self.command,
            "args": list(self.args),
            "env": {k: MASK for k in self.env},
            "env_keys": sorted(self.env),
            "url": self.url,
            "headers": {k: MASK for k in self.headers},
            "auto_start": self.auto_start,
            "enabled": self.enabled,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    def to_storage(self) -> dict[str, Any]:
        data = self.to_public()
        data["env"] = dict(self.env)
        data["headers"] = dict(self.headers)
        data["tool_enabled"] = dict(self.tool_enabled)
        return data

    @classmethod
    def from_storage(cls, raw: dict[str, Any]) -> "ServerRecord":
        return cls(
            id=str(raw["id"]),
            name=str(raw.get("name") or "server"),
            transport=str(raw.get("transport") or "stdio"),
            command=str(raw.get("command") or ""),
            args=[str(a) for a in raw.get("args") or []],
            env={str(k): str(v) for k, v in (raw.get("env") or {}).items()},
            url=str(raw.get("url") or ""),
            headers={str(k): str(v) for k, v in (raw.get("headers") or {}).items()},
            auto_start=bool(raw.get("auto_start", False)),
            enabled=bool(raw.get("enabled", True)),
            tool_enabled={str(k): bool(v) for k, v in (raw.get("tool_enabled") or {}).items()},
            created_at=str(raw.get("created_at") or ""),
            updated_at=str(raw.get("updated_at") or ""),
        )


class ServerRegistry:
    """Thread-safe JSON-backed registry of MCP server definitions."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()
        self._servers: dict[str, ServerRecord] = self._load()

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
        payload = {"version": 1, "servers": [rec.to_storage() for rec in self._servers.values()]}
        atomic_write_json(self.path, payload, secure=True)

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
        now = _now()
        with self._lock:
            rec = ServerRecord(id=uuid.uuid4().hex[:16], created_at=now, updated_at=now, **fields)
            self._servers[rec.id] = rec
            self._save()
            return rec

    def update(self, server_id: str, patch: dict[str, Any]) -> ServerRecord:
        with self._lock:
            existing = self._servers.get(server_id)
            if existing is None:
                raise KeyError(server_id)
            merged = {**existing.to_storage(), **{k: v for k, v in patch.items() if v is not None}}
            if "env" not in patch:
                merged["env"] = dict(existing.env)
            if "headers" not in patch:
                merged["headers"] = dict(existing.headers)
            fields = validate_fields(merged, existing)
            for key, value in fields.items():
                setattr(existing, key, value)
            existing.updated_at = _now()
            self._save()
            return existing

    def delete(self, server_id: str) -> bool:
        with self._lock:
            if server_id not in self._servers:
                return False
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


__all__ = ["MASK", "ServerRecord", "ServerRegistry", "TRANSPORTS", "validate_fields"]
