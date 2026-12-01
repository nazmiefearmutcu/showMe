"""Evidence, grounding and narrative validation for ASK (no network)."""
from __future__ import annotations

from showme.assistant.grounding import (
    count_rows,
    deterministic_narrative,
    evidence_from_call,
    grounding_payload,
    numbers_in,
    sample_rows,
    sentence_is_grounded,
    validate_narrative,
)


def test_count_rows_handles_lists_and_nested_payloads():
    assert count_rows([{"a": 1}, {"a": 2}, "x"]) == 2
    assert count_rows({"rows": [{"a": 1}]}) == 1
    assert count_rows({"data": {"items": [{}, {}, {}]}}) == 3
    assert count_rows({"unrelated": 5}) is None
    assert count_rows(None) is None


def test_missing_rows_stay_none_not_zero():
    item = evidence_from_call(1, code="des", origin="tool", status="error", payload=None)
    assert item.rows is None
    assert item.code == "DES"
    assert item.sample == []


def test_sample_rows_keeps_only_scalar_fields():
    payload = {"rows": [{"symbol": "AAPL", "close": 190.0, "nested": {"x": 1}, "none": None}]}
    rows = sample_rows(payload)
    assert rows == [{"symbol": "AAPL", "close": 190.0}]


def test_numbers_in_ignores_citation_markers():
    assert numbers_in("Price rose to 12.5 [1] and [22].") == ["12.5"]


def test_sentence_grounding_requires_every_number_in_evidence():
    corpus = [190.0, 12.5]
    assert sentence_is_grounded("AAPL closed at 190 [1].", corpus)
    assert not sentence_is_grounded("Volume was 999.", corpus)


def test_precision_is_respected_when_matching_numbers():
    corpus = [12.5]
    assert sentence_is_grounded("It moved 12.50%.", corpus)
    assert not sentence_is_grounded("It moved 12.57%.", corpus)


def test_validate_narrative_drops_ungrounded_sentences_and_keeps_citations():
    payload = '{"evidence":[{"n":1,"code":"DES","rows":3,"close":190.0}]}'
    text = "AAPL closed at 190 [1]. Volume was 999 shares. The data covers three rows [1]."
    clean, dropped = validate_narrative(text, payload)
    assert "190 [1]" in clean
    assert "999" not in clean
    assert dropped == 1


def test_validate_narrative_with_no_numbers_passes_through():
    clean, dropped = validate_narrative("Sources are listed above.", "{}")
    assert clean == "Sources are listed above."
    assert dropped == 0


def test_deterministic_narrative_names_only_evidence_facts():
    ok = evidence_from_call(1, code="TOP", origin="planner", status="ok",
                            payload={"rows": [{"t": 1}, {"t": 2}]},
                            as_of="2026-11-29T10:00:00+00:00")
    failed = evidence_from_call(2, code="ECO", origin="tool", status="error", payload=None,
                                as_of="2026-11-29T10:00:00+00:00")
    text = deterministic_narrative([ok, failed])
    assert "[1] TOP returned ok, 2 rows" in text
    assert "[2] ECO did not return data (error)." in text


def test_deterministic_narrative_without_evidence_says_so():
    assert "no sourced answer" in deterministic_narrative([])


def test_grounding_payload_is_json_with_evidence_key():
    item = evidence_from_call(1, code="DES", origin="tool", status="ok",
                              payload={"rows": [{"symbol": "AAPL", "close": 190.0}]},
                              as_of="2026-11-29T10:00:00+00:00")
    text = grounding_payload([item])
    assert text.startswith('{"evidence":[')
    assert "190.0" in text
    assert len(text) <= 24_000
