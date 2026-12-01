"""Export catalog: which showMe functions are offered to external MCP clients.

showMe exposes its read-only data functions as MCP tools. The catalog is
built from the function manifests (``showme.manifest``) and is filtered in
three layers, so a trading or account function can never be offered:

1. Category allow-list. Only the read-only data categories in
   ``EXPORT_CATEGORIES`` are eligible. ``trade_execution``, ``portfolio``,
   ``api_dev``, ``comms_people`` and ``misc`` are never eligible.
2. Code deny-list (``EXCLUDED_CODES``) for read functions that expose
   user-owned state (watchlists, reading lists).
3. Write-like guard: a function is dropped when its name or an ``action``
   / ``mode`` option carries a write or trade verb.

The user enables categories explicitly (``export_state``). The default is
no categories, so nothing is exposed until the user turns a category on.

Every tool result is wrapped by ``build_envelope`` so an MCP client always
sees showMe's own data label (``data_mode``), the provenance ``source`` and
the ``as_of`` time. Missing values stay ``null``.
"""
from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.manifest import REGISTRY, load_seeds
from showme.manifest.enums import ControlKind
from showme.manifest.spec import FunctionManifest
from showme.mcp.manager import is_write_like

EXPORT_STATE_FILE = "mcp_export.json"
TOOL_PREFIX = "showme_"
MAX_TEXT_CHARS = 200_000

EXPORT_CATEGORIES: dict[str, str] = {
    "equities": "Equities",
    "fx": "FX",
    "bonds_rates": "Bonds and rates",
    "commodities": "Commodities",
    "derivatives": "Derivatives",
    "macro": "Macro",
    "charts_tech": "Charts and technicals",
    "news_intel": "News and intelligence",
    "screening": "Screening",
}

# Functions kept off the export: READ and WATCH show or change the user's own
# saved state; BRIEF and TLDR compose output from the user's portfolio and
# watchlist; TRQA answers questions about a caller-supplied audio_url, so an
# external client could make showMe fetch an arbitrary URL.
EXCLUDED_CODES: frozenset[str] = frozenset({"READ", "WATCH", "BRIEF", "TLDR", "TRQA"})

# Categories that are never exported, whatever the user enables.
NEVER_EXPORTED_CATEGORIES: frozenset[str] = frozenset({
    "trade_execution", "portfolio", "api_dev", "comms_people", "misc",
})

_WRITE_OPTION_INPUTS = frozenset({"action", "mode"})


@dataclass(frozen=True)
class ExportEntry:
    manifest: FunctionManifest
    tool_name: str


def tool_name_for(code: str) -> str:
    return f"{TOOL_PREFIX}{code.lower()}"


def ensure_manifests() -> None:
    if len(REGISTRY) == 0:
        load_seeds()


def _write_like_option(manifest: FunctionManifest) -> bool:
    for spec in manifest.inputs:
        if spec.name not in _WRITE_OPTION_INPUTS or not spec.options:
            continue
        for option in spec.options:
            if isinstance(option, str) and is_write_like(option):
                return True
    return False


def is_exportable(manifest: FunctionManifest) -> bool:
    category = manifest.category.value
    if category not in EXPORT_CATEGORIES or category in NEVER_EXPORTED_CATEGORIES:
        return False
    if manifest.code.upper() in EXCLUDED_CODES:
        return False
    if is_write_like(manifest.name) or _write_like_option(manifest):
        return False
    return True


def exportable_manifests() -> list[FunctionManifest]:
    """Every manifest eligible for export, in registration order."""
    ensure_manifests()
    return [m for m in REGISTRY.all() if is_exportable(m)]


def category_counts() -> dict[str, int]:
    counts = {cat: 0 for cat in EXPORT_CATEGORIES}
    for manifest in exportable_manifests():
        counts[manifest.category.value] += 1
    return counts


def _input_property(spec: Any) -> dict[str, Any]:
    description = spec.description or spec.label
    if spec.unit:
        description = f"{description} (unit: {spec.unit})"
    prop: dict[str, Any] = {"description": description}
    control = spec.control
    if control == ControlKind.NUMBER:
        prop["type"] = "number"
        if spec.min is not None:
            prop["minimum"] = spec.min
        if spec.max is not None:
            prop["maximum"] = spec.max
    elif control == ControlKind.BOOLEAN:
        prop["type"] = "boolean"
    elif control == ControlKind.MULTISELECT:
        prop["type"] = "array"
        item: dict[str, Any] = {"type": "string"}
        if spec.options:
            item["enum"] = [str(o) for o in spec.options]
        prop["items"] = item
    else:
        prop["type"] = "string"
        if spec.options:
            prop["enum"] = [str(o) for o in spec.options]
    return prop


def input_schema(manifest: FunctionManifest) -> dict[str, Any]:
    """JSON Schema for the tool arguments, built from the manifest inputs."""
    properties: dict[str, Any] = {}
    required: list[str] = []
    for spec in manifest.inputs:
        properties[spec.name] = _input_property(spec)
        if spec.required:
            required.append(spec.name)
    schema: dict[str, Any] = {
        "type": "object",
        "properties": properties,
        "additionalProperties": False,
    }
    if required:
        schema["required"] = required
    return schema


def tool_definition(manifest: FunctionManifest) -> dict[str, Any]:
    label = EXPORT_CATEGORIES.get(manifest.category.value, manifest.category.value)
    return {
        "name": tool_name_for(manifest.code),
        "title": manifest.name,
        "description": (
            f"{manifest.intent} showMe category: {label}. Each result carries "
            "data_mode (showMe's own label), source and as_of; null means no value."
        ),
        "inputSchema": input_schema(manifest),
        "annotations": {
            "title": manifest.name,
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": True,
        },
    }


def enabled_entries(enabled: Iterable[str], excluded: Iterable[str] = ()) -> list[ExportEntry]:
    """Exportable functions in enabled categories, minus per-function exclusions."""
    allowed = set(enabled)
    off = {code.upper() for code in excluded}
    return [
        ExportEntry(manifest=m, tool_name=tool_name_for(m.code))
        for m in exportable_manifests()
        if m.category.value in allowed and m.code.upper() not in off
    ]


def find_entry(tool: str, enabled: Iterable[str], excluded: Iterable[str] = ()) -> ExportEntry | None:
    for entry in enabled_entries(enabled, excluded):
        if entry.tool_name == tool:
            return entry
    return None


# -- persisted enable state ---------------------------------------------

def export_state_path(home: Path | None = None) -> Path:
    if home is None:
        from showme.app_paths import app_home

        home = app_home()
    return Path(home) / "state" / EXPORT_STATE_FILE


def _read_state(target: Path) -> dict[str, Any]:
    try:
        raw = json.loads(Path(target).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def load_enabled_categories(path: Path | None = None) -> list[str]:
    """Enabled category ids. Missing or unreadable state means none enabled."""
    values = _read_state(path or export_state_path()).get("enabled_categories")
    if not isinstance(values, list):
        return []
    return sorted({v for v in values if isinstance(v, str) and v in EXPORT_CATEGORIES})


def save_enabled_categories(categories: Iterable[str], path: Path | None = None) -> list[str]:
    """Persist the enabled categories. Unknown ids raise ``ValueError``.

    Per-function exclusions in the same state file are kept as they are.
    """
    from showme.persistence_helpers import atomic_write_json

    values = sorted(set(categories))
    unknown = [c for c in values if c not in EXPORT_CATEGORIES]
    if unknown:
        raise ValueError(f"unknown export category: {', '.join(unknown)}")
    target = path or export_state_path()
    state = _read_state(target)
    state["version"] = 1
    state["enabled_categories"] = values
    atomic_write_json(target, state, secure=True)
    return values


def load_excluded_codes(path: Path | None = None) -> list[str]:
    """Function codes the user switched off inside an enabled category."""
    values = _read_state(path or export_state_path()).get("disabled_functions")
    if not isinstance(values, list):
        return []
    return sorted({v.upper() for v in values if isinstance(v, str) and v.strip()})


def validate_excluded_codes(codes: Iterable[str]) -> list[str]:
    """Normalised exclusion codes. Codes that are not exportable raise ``ValueError``."""
    ensure_manifests()
    requested = sorted({c.strip().upper() for c in codes if c and c.strip()})
    exportable = {m.code.upper() for m in exportable_manifests()}
    unknown = [c for c in requested if c not in exportable]
    if unknown:
        raise ValueError(f"not an exportable function: {', '.join(unknown)}")
    return requested


def save_excluded_codes(codes: Iterable[str], path: Path | None = None) -> list[str]:
    """Persist per-function exclusions. Codes that are not exportable raise ``ValueError``."""
    from showme.persistence_helpers import atomic_write_json

    requested = validate_excluded_codes(codes)
    target = path or export_state_path()
    state = _read_state(target)
    state["version"] = 1
    state["disabled_functions"] = requested
    atomic_write_json(target, state, secure=True)
    return requested


# -- honest result envelope ---------------------------------------------

def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def build_envelope(manifest: FunctionManifest, payload: Any, *, error: str | None = None) -> dict[str, Any]:
    """Wrap a showMe function payload with the labels an MCP client receives.

    ``data_mode`` is showMe's own data state (live, synthetic, reference,
    model, provider_unavailable) or ``unlabelled`` when the payload carries
    none. ``as_of`` is the fetch time reported by the function, or the
    current time for a failure envelope.
    """
    body = payload if isinstance(payload, dict) else {"data": payload}
    metadata = body.get("metadata") if isinstance(body.get("metadata"), dict) else {}
    if error is not None:
        state = "provider_unavailable"
        as_of = _now()
        sources: list[str] = []
        warnings = [error]
    else:
        state = str(body.get("data_state") or metadata.get("data_mode") or "unlabelled")
        as_of = body.get("fetched_at") or None
        sources = [str(s) for s in (body.get("sources") or []) if s is not None]
        warnings = [str(w) for w in (body.get("warnings") or [])]
    return {
        "code": manifest.code,
        "name": manifest.name,
        "category": manifest.category.value,
        "data_mode": state,
        "source": sources,
        "as_of": as_of,
        "elapsed_ms": body.get("elapsed_ms"),
        "warnings": warnings,
        "instrument": body.get("instrument"),
        "data": body.get("data"),
    }


def envelope_text(envelope: dict[str, Any]) -> str:
    """JSON text for an MCP text content block, bounded in size.

    Oversized data is replaced by a truncated JSON preview. The labels stay
    intact and ``truncated`` is set so the client knows the data is partial.
    """
    text = json.dumps(envelope, ensure_ascii=False, default=str)
    if len(text) <= MAX_TEXT_CHARS:
        return text
    trimmed = dict(envelope)
    trimmed["data"] = None
    trimmed["truncated"] = True
    trimmed["data_preview"] = json.dumps(envelope.get("data"), ensure_ascii=False, default=str)[: MAX_TEXT_CHARS // 2]
    return json.dumps(trimmed, ensure_ascii=False, default=str)


__all__ = [
    "EXCLUDED_CODES",
    "EXPORT_CATEGORIES",
    "NEVER_EXPORTED_CATEGORIES",
    "ExportEntry",
    "build_envelope",
    "category_counts",
    "enabled_entries",
    "envelope_text",
    "export_state_path",
    "exportable_manifests",
    "find_entry",
    "input_schema",
    "is_exportable",
    "load_enabled_categories",
    "load_excluded_codes",
    "save_enabled_categories",
    "save_excluded_codes",
    "tool_definition",
    "validate_excluded_codes",
    "tool_name_for",
]
