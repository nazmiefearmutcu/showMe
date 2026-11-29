"""ASK tools browser data: manifest parameters, read-only flag and the usage payload. No network."""
from __future__ import annotations

import pytest

from showme.assistant.tool_catalog import normalise_code, tool_detail, usage_payload


def test_normalise_code_uppercases_and_rejects_junk():
    assert normalise_code(" des ") == "DES"
    for bad in ("", "DES; DROP", "a-b", "X" * 13):
        with pytest.raises(ValueError):
            normalise_code(bad)


def test_unknown_code_is_reported_unregistered_not_read_only():
    detail = tool_detail("ZZNOPE")
    assert detail["registered"] is False
    assert detail["read_only"] is False
    assert detail["has_manifest"] is False
    assert detail["parameters"] == []
    assert detail["provider"] is None


def test_alert_writer_is_never_read_only_for_agents():
    # ALRT writes the alert store, so the agent studio must refuse it even though it is registered.
    detail = tool_detail("ALRT")
    assert detail["read_only"] is False


def test_manifest_parameters_and_provider_chain_come_from_the_manifest():
    detail = tool_detail("ALRT")
    assert detail["has_manifest"] is True
    assert detail["name"]
    names = [p["name"] for p in detail["parameters"]]
    assert len(names) == len(set(names))  # no duplicate parameter names
    assert detail["provider"]["primary"]
    assert isinstance(detail["provider"]["fallbacks"], list)


def test_read_only_market_function_is_offered_to_agents():
    import showme.engine.functions.equity.des  # noqa: F401 - registers DES

    detail = tool_detail("DES")
    assert detail["registered"] is True
    assert detail["read_only"] is True
    assert detail["has_manifest"] is True


def test_usage_payload_states_its_source_and_as_of():
    payload = usage_payload([{"code": "DES", "calls": 3, "last_used_at": "2026-11-28T09:00:00+00:00"}],
                            "2026-11-29T10:00:00+00:00")
    assert payload["source"] == "saved ASK conversations only"
    assert payload["count"] == 1
    assert payload["as_of"] == "2026-11-29T10:00:00+00:00"
