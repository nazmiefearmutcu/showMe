"""Export catalog: eligibility filters, tool schemas, persisted categories, labels.

Offline: manifests are read from the bundled seeds, no provider is called.
"""
from __future__ import annotations

import json

import pytest

from showme.manifest import REGISTRY, load_seeds
from showme.manifest.enums import ControlKind
from showme.manifest.spec import InputSpec
from showme.mcp.export import (
    EXCLUDED_CODES,
    EXPORT_CATEGORIES,
    NEVER_EXPORTED_CATEGORIES,
    build_envelope,
    category_counts,
    envelope_text,
    exportable_manifests,
    export_state_path,
    input_schema,
    is_exportable,
    load_enabled_categories,
    save_enabled_categories,
    tool_definition,
    tool_name_for,
)


@pytest.fixture(autouse=True)
def _seeds():
    load_seeds()


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    return tmp_path


def _manifest(code: str):
    return REGISTRY.get(code)


def test_default_state_exposes_no_category(home):
    assert export_state_path() == home / "state" / "mcp_export.json"
    assert load_enabled_categories() == []


def test_trade_portfolio_and_dev_codes_are_never_exported():
    exported = {m.code for m in exportable_manifests()}
    for code in ("AIM", "BBGT", "TSOX", "TCA", "ACCT", "PORT", "PSC", "REBA", "TLH", "CDE", "ALRT", "BIO", "BQL", "BQUANT"):
        assert code not in exported, code
    for m in exportable_manifests():
        assert m.category.value in EXPORT_CATEGORIES
        assert m.category.value not in NEVER_EXPORTED_CATEGORIES
        assert m.code not in EXCLUDED_CODES


def test_user_state_and_fetch_functions_are_excluded():
    exported = {m.code for m in exportable_manifests()}
    assert {"READ", "WATCH", "BRIEF", "TLDR", "TRQA"}.isdisjoint(exported)


def test_write_like_name_is_not_exportable():
    base = _manifest("QUOTE")
    renamed = base.model_copy(update={"name": "Order Preview Quote"})
    assert not is_exportable(renamed)


def test_write_like_action_option_is_not_exportable():
    base = _manifest("QUOTE")
    spec = InputSpec(
        name="action",
        label="Action",
        control=ControlKind.SELECT,
        required=False,
        description="what to do",
        options=["view", "delete"],
    )
    with_action = base.model_copy(update={"inputs": [spec]})
    assert not is_exportable(with_action)
    read_only = base.model_copy(update={"inputs": [spec.model_copy(update={"options": ["view", "export"]})]})
    assert is_exportable(read_only)


def test_category_counts_cover_every_enabled_category():
    counts = category_counts()
    assert set(counts) == set(EXPORT_CATEGORIES)
    assert sum(counts.values()) == len(exportable_manifests())
    assert counts["equities"] > 0


def test_tool_definition_for_quote_declares_read_only_schema():
    definition = tool_definition(_manifest("QUOTE"))
    assert definition["name"] == tool_name_for("QUOTE") == "showme_quote"
    assert definition["annotations"]["readOnlyHint"] is True
    assert definition["annotations"]["destructiveHint"] is False
    schema = definition["inputSchema"]
    assert schema["type"] == "object"
    assert schema["additionalProperties"] is False
    assert schema["required"] == ["symbol"]
    assert "symbol" in schema["properties"]
    assert "showMe category" in definition["description"]


def test_tool_names_are_unique_and_prefixed():
    names = [tool_name_for(m.code) for m in exportable_manifests()]
    assert len(names) == len(set(names))
    assert all(name.startswith("showme_") and name == name.lower() for name in names)


def test_schema_maps_number_boolean_and_multiselect_controls():
    base = _manifest("QUOTE")
    inputs = [
        InputSpec(name="n", label="N", control=ControlKind.NUMBER, required=True, description="count", min=1, max=10, unit="x"),
        InputSpec(name="flag", label="Flag", control=ControlKind.BOOLEAN, required=False, description="flag"),
        InputSpec(name="tags", label="Tags", control=ControlKind.MULTISELECT, required=False, description="tags", options=["a", "b"]),
    ]
    schema = input_schema(base.model_copy(update={"inputs": inputs}))
    assert schema["properties"]["n"]["type"] == "number"
    assert schema["properties"]["n"]["minimum"] == 1
    assert schema["properties"]["n"]["maximum"] == 10
    assert "(unit: x)" in schema["properties"]["n"]["description"]
    assert schema["properties"]["flag"]["type"] == "boolean"
    assert schema["properties"]["tags"]["type"] == "array"
    assert schema["properties"]["tags"]["items"]["enum"] == ["a", "b"]
    assert schema["required"] == ["n"]


def test_state_round_trip_and_unknown_category_rejected(home):
    path = home / "state" / "mcp_export.json"
    assert save_enabled_categories(["fx", "equities", "fx"], path) == ["equities", "fx"]
    assert load_enabled_categories(path) == ["equities", "fx"]
    with pytest.raises(ValueError):
        save_enabled_categories(["trade_execution"], path)
    assert load_enabled_categories(path) == ["equities", "fx"]


def test_corrupt_or_foreign_state_means_nothing_enabled(home):
    path = home / "state" / "mcp_export.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert load_enabled_categories(path) == []
    path.write_text(json.dumps({"enabled_categories": ["trade_execution", 7, "macro"]}), encoding="utf-8")
    assert load_enabled_categories(path) == ["macro"]


def test_envelope_carries_live_label_source_and_as_of():
    payload = {
        "data_state": "live",
        "sources": ["yfinance"],
        "fetched_at": "2026-11-29T10:00:00+00:00",
        "elapsed_ms": 12.5,
        "warnings": [],
        "data": {"last": None},
    }
    env = build_envelope(_manifest("QUOTE"), payload)
    assert env["data_mode"] == "live"
    assert env["source"] == ["yfinance"]
    assert env["as_of"] == "2026-11-29T10:00:00+00:00"
    assert env["data"] == {"last": None}  # gaps stay null, never zero


def test_envelope_without_state_is_unlabelled_and_keeps_missing_as_of_null():
    env = build_envelope(_manifest("QUOTE"), {"data": [1, 2]})
    assert env["data_mode"] == "unlabelled"
    assert env["source"] == []
    assert env["as_of"] is None


def test_failure_envelope_is_provider_unavailable_with_reason():
    env = build_envelope(_manifest("QUOTE"), None, error="RuntimeError: boom")
    assert env["data_mode"] == "provider_unavailable"
    assert env["warnings"] == ["RuntimeError: boom"]
    assert env["data"] is None
    assert env["as_of"]


def test_oversized_result_keeps_labels_and_marks_truncation():
    big = {"data_state": "synthetic", "sources": ["x"], "fetched_at": "t", "data": ["row" * 10] * 200_000}
    text = envelope_text(build_envelope(_manifest("QUOTE"), big))
    parsed = json.loads(text)
    assert parsed["truncated"] is True
    assert parsed["data_mode"] == "synthetic"
    assert parsed["source"] == ["x"]
    assert len(text) < 250_000


def test_excluded_codes_round_trip_and_keep_categories(home):
    from showme.mcp.export import load_excluded_codes, save_excluded_codes

    path = home / "state" / "mcp_export.json"
    save_enabled_categories(["charts_tech"], path)
    assert save_excluded_codes(["quote"], path) == ["QUOTE"]
    assert load_excluded_codes(path) == ["QUOTE"]
    # Saving categories must not drop the exclusions, and the reverse.
    save_enabled_categories(["charts_tech", "fx"], path)
    assert load_excluded_codes(path) == ["QUOTE"]
    assert load_enabled_categories(path) == ["charts_tech", "fx"]


def test_excluding_unknown_or_trade_code_is_rejected(home):
    from showme.mcp.export import save_excluded_codes

    path = home / "state" / "mcp_export.json"
    with pytest.raises(ValueError):
        save_excluded_codes(["NOT_A_FUNCTION"], path)
    assert not path.exists() or "disabled_functions" not in path.read_text(encoding="utf-8")


def test_enabled_entries_respect_exclusions():
    from showme.mcp.export import enabled_entries, exportable_manifests

    manifests = exportable_manifests()
    cats = sorted({m.category.value for m in manifests})
    full = {e.manifest.code for e in enabled_entries(cats)}
    less = {e.manifest.code for e in enabled_entries(cats, ["QUOTE"])}
    assert "QUOTE" in full and "QUOTE" not in less
