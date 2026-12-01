"""Data behind the ASK tools browser: one function's manifest, read-only flag and saved usage.

* ``tool_detail(code)`` reads the function's manifest (parameters, provider
  chain, data modes) and whether the agent studio may use it (read-only).
  Nothing here calls a provider or the network.
* Usage comes only from saved ASK conversations (``ConversationStore.usage_rows``).
  Calls made before conversations were saved, or outside ASK, are not counted,
  and the payload says so. ``tool_detail`` takes the already-aggregated rows so
  that the detail call never scans the store itself.
"""
from __future__ import annotations

import re
from typing import Any

_CODE_RE = re.compile(r"^[A-Z0-9]{1,12}$")
USAGE_SOURCE = "saved ASK conversations only"


def normalise_code(code: str) -> str:
    upper = (code or "").strip().upper()
    if not _CODE_RE.fullmatch(upper):
        raise ValueError(f"invalid function code: {code!r}")
    return upper


def usage_for_code(code: str, rows: list[dict[str, Any]] | None, as_of: str) -> dict[str, Any] | None:
    """This code's saved-conversation usage. None when the rows were not loaded (never a guessed zero)."""
    if rows is None:
        return None
    upper = normalise_code(code)
    row = next((r for r in rows if r.get("code") == upper), None)
    return {
        "calls": int(row["calls"]) if row else 0,
        "last_used_at": row.get("last_used_at") if row else None,
        "source": USAGE_SOURCE,
        "as_of": as_of,
    }


def tool_detail(code: str, usage_rows: list[dict[str, Any]] | None = None, as_of: str | None = None) -> dict[str, Any]:
    """Manifest parameters, provider chain, read-only status and usage for one function code."""
    upper = normalise_code(code)
    from showme.agents.studio import is_read_only_code
    from showme.engine.core.base_function import FunctionRegistry
    from showme.manifest import REGISTRY, load_seeds

    load_seeds()
    registered = FunctionRegistry.get(upper) is not None
    try:
        man = REGISTRY.get(upper)
    except KeyError:
        man = None

    parameters: list[dict[str, Any]] = []
    provider: dict[str, Any] | None = None
    if man is not None:
        for spec in man.inputs:
            parameters.append({
                "name": spec.name,
                "label": spec.label,
                "control": str(getattr(spec.control, "value", spec.control)),
                "required": bool(spec.required),
                "description": spec.description,
                "unit": spec.unit,
                "options": list(spec.options) if spec.options else [],
            })
        chain = man.provider_chain
        provider = {
            "primary": chain.primary,
            "fallbacks": list(chain.fallbacks),
            "acceptable_modes": [str(getattr(m, "value", m)) for m in chain.acceptable_modes],
        }

    return {
        "code": upper,
        "registered": registered,
        "read_only": bool(registered and is_read_only_code(upper)),
        "has_manifest": man is not None,
        "name": man.name if man is not None else None,
        "intent": man.intent if man is not None else None,
        "parameters": parameters,
        "provider": provider,
        "usage": usage_for_code(upper, usage_rows, as_of or "") if usage_rows is not None else None,
    }


def usage_payload(
    rows: list[dict[str, Any]],
    as_of: str,
    *,
    limit: int | None = None,
    offset: int = 0,
    cached: bool | None = None,
) -> dict[str, Any]:
    """One page of the saved-conversation usage rows. ``count`` is the total number of codes.

    ``next_offset`` is the offset of the following page, or None on the last page.
    Counts are real; absent codes are simply not listed.
    """
    total = len(rows)
    start = max(0, int(offset))
    end = total if limit is None else start + max(1, int(limit))
    page = rows[start:end]
    next_offset = end if end < total else None
    return {
        "usage": page,
        "count": total,
        "returned": len(page),
        "offset": start,
        "limit": limit,
        "next_offset": next_offset,
        "cached": cached,
        "source": USAGE_SOURCE,
        "as_of": as_of,
    }
