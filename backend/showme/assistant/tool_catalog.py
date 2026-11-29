"""Data behind the ASK tools browser: one function's manifest, read-only flag and saved usage.

* ``tool_detail(code)`` reads the function's manifest (parameters, provider
  chain, data modes) and whether the agent studio may use it (read-only).
  Nothing here calls a provider or the network.
* Usage comes only from saved ASK conversations (``ConversationStore.function_usage``).
  Calls made before conversations were saved, or outside ASK, are not counted,
  and the payload says so.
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


def tool_detail(code: str) -> dict[str, Any]:
    """Manifest parameters, provider chain and read-only status for one function code."""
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
    }


def usage_payload(rows: list[dict[str, Any]], as_of: str) -> dict[str, Any]:
    """Shape the saved-conversation usage rows for the browser. Counts are real; absent codes are simply not listed."""
    return {
        "usage": rows,
        "count": len(rows),
        "source": USAGE_SOURCE,
        "as_of": as_of,
    }
