"""Tool-result budget: a cut must drop whole rows or absent keys, never blank text.

Regression for a live-shaped payload: a long price series whose date strings ran
past the text budget used to keep every row with ``date == ""`` after the cut.
"""
from __future__ import annotations

from showme.assistant import guardrails


def _series(n: int) -> dict:
    return {"series": [{"date": f"2026-01-{i % 28 + 1:02d}", "close": float(i)} for i in range(n)]}


def test_budget_cut_drops_rows_instead_of_blanking_dates() -> None:
    report = guardrails.scan_tool_result(_series(3000))
    rows = report.payload["series"]
    assert report.truncated is True
    assert 0 < len(rows) < 3000
    assert all(row["date"] for row in rows), "no kept row may carry an empty date"
    # Rows that survive keep their numbers in order.
    assert [row["close"] for row in rows] == [float(i) for i in range(len(rows))]


def test_numeric_only_rows_never_use_the_text_budget() -> None:
    payload = {"closes": [float(i) for i in range(5000)]}
    report = guardrails.scan_tool_result(payload, max_chars=10)
    assert len(report.payload["closes"]) == 5000
    assert report.truncated is False


def test_cut_string_keeps_its_prefix_and_is_flagged() -> None:
    report = guardrails.scan_tool_result({"note": "abcdefghij"}, max_chars=4)
    assert report.payload["note"] == "abcd"
    assert report.truncated is True


def test_absent_key_after_budget_is_missing_not_empty() -> None:
    payload = {"first": "x" * 20, "second": "later text"}
    report = guardrails.scan_tool_result(payload, max_chars=20)
    assert report.payload.get("first") == "x" * 20
    assert "second" not in report.payload
    assert report.truncated is True


def test_top_level_string_over_budget_becomes_none() -> None:
    report = guardrails.scan_tool_result("hello", max_chars=0)
    assert report.payload is None
    assert report.truncated is True
