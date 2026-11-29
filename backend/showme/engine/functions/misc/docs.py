"""DOCS — function reference generated from the manifest registry.

The DOCS pane renders a page for every registered function from the same
metadata the panes use (intent, methodology, inputs, output fields, provider
chain). Generated pages cannot drift from the code because they are read from
the registry at request time. Hand-written topics (getting started, data
honesty, shortcuts) are bundled with the UI and are not served from here.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.manifest import REGISTRY, load_seeds
from showme.engine.functions.misc._local_store import mark_local


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _enum_value(raw: Any) -> str:
    return str(getattr(raw, "value", raw) or "")


def _function_row(manifest: Any) -> dict[str, Any]:
    inputs = list(getattr(manifest, "inputs", None) or [])
    field_dict = getattr(manifest, "field_dict", None) or {}
    provider = getattr(manifest, "provider_chain", None)
    tests = list(getattr(manifest, "semantic_tests", None) or [])
    return {
        "code": manifest.code,
        "name": manifest.name,
        "category": _enum_value(getattr(manifest, "category", "")),
        "intent": getattr(manifest, "intent", "") or "",
        "methodology": getattr(manifest, "methodology", "") or "",
        "inputs": [
            {
                "name": spec.name,
                "label": getattr(spec, "label", spec.name),
                "required": bool(getattr(spec, "required", False)),
                "description": getattr(spec, "description", "") or "",
            }
            for spec in inputs
        ],
        "fields": [
            {
                "name": key,
                "description": getattr(value, "description", "") or "",
                "unit": getattr(value, "unit", None),
            }
            for key, value in field_dict.items()
        ],
        "primary_provider": getattr(provider, "primary", None),
        "fallback_providers": list(getattr(provider, "fallbacks", None) or []),
        "semantic_tests": [t.name for t in tests],
        "has_handler": FunctionRegistry.get(manifest.code) is not None,
    }


@FunctionRegistry.register
class DOCSFunction(BaseFunction):
    """DOCS — generated function reference: catalog list and per-function pages."""

    code = "DOCS"
    name = "Help"
    category = "misc"
    description = "Generated function reference built from the manifest registry; one page per function code."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # A local store on this machine, never a market feed.
        return mark_local(await self._run(instrument, **params))

    async def _run(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        load_seeds()
        action = str(params.get("action") or "catalog").strip().lower()
        if action == "function":
            return self._function(params)
        if action != "catalog":
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "input_error",
                    "reason": f"unknown DOCS action {action!r}",
                    "rows": [],
                    "next_actions": ["Use action=catalog or action=function with a code."],
                },
                warnings=[f"unknown DOCS action {action!r}"],
            )
        return self._catalog(params)

    def _catalog(self, params: dict[str, Any]) -> FunctionResult:
        query = str(params.get("q") or "").strip().lower()
        category = str(params.get("category") or "all").strip().lower()
        rows: list[dict[str, Any]] = []
        for manifest in REGISTRY.all():
            row = _function_row(manifest)
            if category not in ("", "all") and row["category"].lower() != category:
                continue
            if query:
                hay = " ".join([row["code"], row["name"], row["intent"], row["methodology"]]).lower()
                if query not in hay:
                    continue
            # The catalog stays short: the full methodology is served by action=function.
            rows.append({
                "code": row["code"],
                "name": row["name"],
                "category": row["category"],
                "intent": row["intent"],
                "input_count": len(row["inputs"]),
                "primary_provider": row["primary_provider"],
                "has_handler": row["has_handler"],
            })
        rows.sort(key=lambda r: (r["category"], r["code"]))
        counts: dict[str, int] = {}
        for row in rows:
            counts[row["category"]] = counts.get(row["category"], 0) + 1
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ok" if rows else "empty",
                "rows": rows,
                "count": len(rows),
                "total_functions": len(REGISTRY.all()),
                "categories": [{"name": k, "count": v} for k, v in sorted(counts.items())],
                "as_of": _now_iso(),
                "source": "function manifest registry (seeds) and handler registry",
                "methodology": (
                    "Every page is read from the manifest registry at request time, so intent, inputs, "
                    "output fields and methodology match the code that answers the function."
                ),
                "field_dictionary": {
                    "has_handler": "True when a backend handler is registered for the code.",
                    "primary_provider": "Provider the function declares first; null when none is declared.",
                },
                "next_actions": ["Select a function to read its full page."],
            },
            sources=["manifest_registry"],
        )

    def _function(self, params: dict[str, Any]) -> FunctionResult:
        code = str(params.get("code") or "").strip().upper()
        if not code:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={"status": "input_error", "reason": "function needs a code", "rows": [],
                      "next_actions": ["Pass code=<FUNCTION CODE>."]},
                warnings=["function needs a code"],
            )
        if code not in REGISTRY:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={"status": "input_error", "reason": f"no manifest for {code}", "rows": [],
                      "next_actions": ["Check the code in the catalog."]},
                warnings=[f"no manifest for {code}"],
            )
        row = _function_row(REGISTRY.get(code))
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ok",
                "function": row,
                "as_of": _now_iso(),
                "source": "function manifest registry",
                "rows": [row],
                "next_actions": [f"Open the {code} pane from the command palette."],
            },
            sources=["manifest_registry"],
        )


__all__ = ["DOCSFunction"]
