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
