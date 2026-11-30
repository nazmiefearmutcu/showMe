"""Sources listing: every adapter in the provider AdapterRegistry, with its data mode and key state.

The rows come from ``showme.providers.registry.REGISTRY``, the same registry the rest of the
app reads. For each adapter the payload carries:

- ``data_mode``: the adapter's own ``mode()`` value (live_official, delayed_reference,
  not_configured, provider_unavailable, ...). It is never upgraded here.
- ``keyed`` / ``keyless``: whether the adapter needs an API key, and ``key_present`` when it does.
  A keyless adapter has ``key_present`` None.
- ``last_success_at`` / ``last_error``: from ``connector_state``. A source is ``ready`` only
  after a call succeeded; before that it is ``not_observed``, never ready by default.
- ``enabled`` and ``catalogue_id``: the switch and id the CONX catalogue uses for the same adapter.

Nothing here calls a provider: building the listing makes no network request.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.data_sources import connector_state

SOURCE_LABEL = "AdapterRegistry (showme.providers)"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ensure_registered() -> None:
    """Importing the seed module registers the provider adapters (idempotent)."""
    from showme.providers import seed_register  # noqa: F401 - side effect: registration


def _mode_value(instance: Any) -> str | None:
    try:
        mode = instance.mode()
    except Exception:  # noqa: BLE001 - a broken adapter reads as an unknown mode, not a crash
        return None
    value = getattr(mode, "value", mode)
    return str(value) if value is not None else None


def _rate_limit(instance: Any) -> str | None:
    try:
        quota = instance.quota_state() or {}
    except Exception:  # noqa: BLE001 - quota is informative; its failure is not a source failure
        return None
    value = quota.get("rate_limit")
    return str(value) if value else None


def _source_row(instance: Any, catalogue_row: dict[str, Any] | None) -> dict[str, Any]:
    from showme.engine.data_sources.connector_catalog import _key_state_for_provider

    name = str(instance.name)
    keyed, key_state = _key_state_for_provider(instance)
    keyed = bool(keyed)
    key_present = None if not keyed else key_state == "present"
    last_success = connector_state.last_success(name)
    last_error = connector_state.last_error(name)
    if keyed and key_present is False:
        status = "no_key"
    elif last_error:
        status = "error"
    elif last_success:
        status = "ready"
    else:
        status = "not_observed"
    return {
        "name": name,
        "class_name": type(instance).__name__,
        "data_mode": _mode_value(instance),
        "keyed": keyed,
        "keyless": not keyed,
        "key_present": key_present,
        "rate_limit": _rate_limit(instance),
        "status": status,
        "last_success_at": last_success,
        "last_error": last_error,
        "enabled": bool(catalogue_row.get("enabled", True)) if catalogue_row else True,
        "catalogue_id": catalogue_row.get("id") if catalogue_row else None,
    }


def sources_payload() -> dict[str, Any]:
    """Every registered provider adapter, sorted by name, with honest counts and an as-of stamp."""
    from showme.engine.data_sources import connector_catalog as cc
    from showme.providers.registry import REGISTRY

    _ensure_registered()
    rows_by_name: dict[str, dict[str, Any]] = {}
    try:
        catalogue_rows, _ = cc._connector_rows()
        for row in catalogue_rows:
            rows_by_name.setdefault(row["name"], row)
    except Exception:  # noqa: BLE001 - the switch state is optional; the listing still answers
        rows_by_name = {}
    sources = [
        _source_row(instance, rows_by_name.get(str(instance.name)))
        for instance in sorted(REGISTRY.all(), key=lambda a: str(a.name))
    ]
    counts = {
        "total": len(sources),
        "keyed": sum(1 for s in sources if s["keyed"]),
        "keyless": sum(1 for s in sources if s["keyless"]),
        "ready": sum(1 for s in sources if s["status"] == "ready"),
        "no_key": sum(1 for s in sources if s["status"] == "no_key"),
        "disabled": sum(1 for s in sources if not s["enabled"]),
    }
    return {
        "status": "ok",
        "source": SOURCE_LABEL,
        "as_of": _now(),
        "counts": counts,
        "sources": sources,
        "rows": sources,
        "count": len(sources),
    }
