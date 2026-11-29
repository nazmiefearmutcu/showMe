"""Per-call data mode in ASK evidence: reported modes pass through, unknown ones stay null."""
from __future__ import annotations

from showme.agents.orchestrator import _branch_evidence, _data_mode


def test_known_mode_from_payload_is_kept_and_lowercased():
    branch = {"kind": "ok", "data": {"sources": ["yahoo"], "elapsed_ms": 12,
                                     "data": {"status": "ok", "data_mode": "Cached", "rows": []}}}
    [item] = _branch_evidence("scan", branch)
    assert item["data_mode"] == "cached"
    assert item["sources"] == ["yahoo"]


def test_unknown_mode_is_reported_as_none_not_guessed():
    branch = {"kind": "ok", "data": {"sources": [], "data": {"data_mode": "external"}}}
    [item] = _branch_evidence("news", branch)
    assert item["data_mode"] is None


def test_missing_mode_is_none_and_branch_level_mode_is_used_when_present():
    assert _data_mode({"data": {}}) is None
    branch = {"kind": "ok", "data_mode": "live", "data": {"sources": []}}
    [item] = _branch_evidence("portfolio", branch)
    assert item["data_mode"] == "live"


def test_branch_supplied_evidence_keeps_its_own_mode():
    branch = {"evidence": [{"code": "QUOT", "status": "ok", "rows": 1, "data_mode": "snapshot"}]}
    [item] = _branch_evidence("scan", branch)
    assert item["data_mode"] == "snapshot"
    assert item["branch"] == "scan"


def test_branch_item_with_unknown_mode_is_normalised_to_none():
    # An item's own unknown label must not pass through to the UI (**item used to win).
    branch = {"evidence": [{"code": "NEWS", "status": "ok", "rows": 2, "data_mode": "external"}]}
    [item] = _branch_evidence("news", branch)
    assert item["data_mode"] is None


def test_branch_item_known_mode_is_lowercased():
    branch = {"evidence": [{"code": "QUOT", "status": "ok", "rows": 1, "data_mode": "LIVE"}]}
    [item] = _branch_evidence("quote", branch)
    assert item["data_mode"] == "live"


def test_grounding_evidence_takes_mode_from_payload_or_explicit_argument():
    from showme.assistant.grounding import evidence_from_call

    from_payload = evidence_from_call(
        1, code="quot", origin="tool", status="ok", payload={"data_mode": "Delayed", "rows": []},
    )
    assert from_payload.data_mode == "delayed"
    nested = evidence_from_call(
        2, code="quot", origin="tool", status="ok", payload={"data": {"data_mode": "stale"}},
    )
    assert nested.data_mode == "stale"
    explicit = evidence_from_call(3, code="quot", origin="planner", status="ok", data_mode="cached")
    assert explicit.data_mode == "cached"
    unknown = evidence_from_call(4, code="quot", origin="tool", status="ok", payload={"data_mode": "maybe"})
    assert unknown.data_mode is None


def test_streamed_trace_event_carries_the_mode_the_ui_reads():
    from showme.assistant.grounding import evidence_from_call
    from showme.assistant.service import _trace_event

    live = evidence_from_call(1, code="QUOT", origin="tool", status="ok", payload={"data_mode": "live"})
    assert _trace_event(live)["data_mode"] == "live"
    silent = evidence_from_call(2, code="DES", origin="tool", status="ok", payload={"rows": []})
    assert _trace_event(silent)["data_mode"] is None


def test_planner_fanout_leg_mode_reaches_the_trace():
    from types import SimpleNamespace

    from showme.assistant.service import _planner_evidence

    res = SimpleNamespace(search={
        "kind": "fanout",
        "evidence": [
            {"code": "QUOT", "status": "ok", "rows": 1, "data_mode": "Snapshot"},
            {"code": "NEWS", "status": "ok", "rows": 3},
        ],
    })
    first, second = _planner_evidence(res, 1)
    assert first.data_mode == "snapshot"
    assert second.data_mode is None
