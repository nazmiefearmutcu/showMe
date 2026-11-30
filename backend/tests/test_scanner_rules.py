"""Rule scanner: STRA rules applied to a universe through POST /api/scanner/rules.

Bars are faked at ``bars_loader.load_ohlcv`` so no provider is reached. The
fixture universe is one symbol per outcome: a match, a non-match, a provider
exception and a provider that returned no bars.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.strategies import bars_loader
from showme.strategies.scan_rules import (
    describe_rule,
    evaluate_symbol,
    scan_envelope,
    scan_symbols,
)
from showme.strategies.spec import IndicatorRef, Rule

CLOSES = {
    # SMA(2) last value: 25 for the rising series, 5 for the falling one.
    "UP": [10.0, 10.0, 20.0, 30.0],
    "DOWN": [30.0, 20.0, 10.0, 5.0],
}


def _frame(closes: list[float]) -> pd.DataFrame:
    idx = pd.date_range("2026-01-01", periods=len(closes), freq="D", tz="UTC", name="time")
    return pd.DataFrame(
        {"open": closes, "high": closes, "low": closes, "close": closes, "volume": [1.0] * len(closes)},
        index=idx,
    )


def _fixture_loader(monkeypatch):
    async def fake_load(symbol, interval, limit=500):
        if symbol == "BOOM":
            raise RuntimeError("provider exploded")
        if symbol == "EMPTY":
            return bars_loader.OhlcvLoad(None, symbol, interval, "yahoo", "t", "yahoo returned 0 bars")
        closes = CLOSES.get(symbol, [1.0, 1.0, 1.0, 1.0])
        return bars_loader.OhlcvLoad(_frame(closes), symbol, interval, "yahoo", "2026-11-30T00:00:00+00:00")

    monkeypatch.setattr(bars_loader, "load_ohlcv", fake_load)


FAST = [IndicatorRef(alias="fast", id="sma", params={"period": 2})]
ABOVE_20 = [Rule(kind="greater_than", left="fast", right="literal:20")]


def test_describe_rule_reads_like_the_builder():
    assert describe_rule(Rule(kind="crosses_below", left="rsi14", right="literal:30")) == "rsi14 crosses below 30"
    assert describe_rule(Rule(kind="greater_than", left="close", right="fast")) == "close > fast"


def test_evaluate_symbol_matches_on_last_bar_with_values():
    out = evaluate_symbol(_frame(CLOSES["UP"]), FAST, ABOVE_20, "all")
    assert out is not None
    assert out["matched_rules"] == ["fast > 20"]
    assert out["values"]["fast"] == pytest.approx(25.0)
    assert out["values"]["close"] == pytest.approx(30.0)
    assert out["as_of"].startswith("2026-01-04")


def test_evaluate_symbol_no_match_returns_none():
    assert evaluate_symbol(_frame(CLOSES["DOWN"]), FAST, ABOVE_20, "all") is None


def test_missing_indicator_value_never_matches_and_is_not_zero():
    # Only one bar: SMA(2) is NaN, so the rule cannot hold and nothing is reported as 0.
    assert evaluate_symbol(_frame([10.0]), FAST, ABOVE_20, "all") is None


def test_all_and_any_logic_combine_rules():
    rules = [
        Rule(kind="greater_than", left="fast", right="literal:20"),
        Rule(kind="less_than", left="close", right="literal:0"),
    ]
    assert evaluate_symbol(_frame(CLOSES["UP"]), FAST, rules, "all") is None
    out = evaluate_symbol(_frame(CLOSES["UP"]), FAST, rules, "any")
    assert out is not None and out["matched_rules"] == ["fast > 20"]


def test_scan_reports_matches_and_every_failure_by_name(monkeypatch):
    _fixture_loader(monkeypatch)
    summary = asyncio.run(scan_symbols(
        ["UP", "DOWN", "BOOM", "EMPTY"],
        interval="1d",
        indicators=FAST,
        rules=ABOVE_20,
        logic="all",
    ))
    assert [m["symbol"] for m in summary.matches] == ["UP"]
    assert summary.matches[0]["source"] == "yahoo"
    failures = {f["symbol"]: f["reason"] for f in summary.failures}
    assert set(failures) == {"BOOM", "EMPTY"}
    assert "provider exploded" in failures["BOOM"]
    assert failures["EMPTY"] == "yahoo returned 0 bars"


def test_envelope_is_partial_when_some_symbols_fail(monkeypatch):
    _fixture_loader(monkeypatch)
    summary = asyncio.run(scan_symbols(["UP", "BOOM"], interval="1d", indicators=FAST, rules=ABOVE_20, logic="all"))
    body = scan_envelope(universe=None, interval="1d", logic="all", rules=ABOVE_20, summary=summary)
    assert body["status"] == "partial"
    assert body["requested"] == 2 and body["scanned"] == 1 and body["matched"] == 1
    assert body["rules"] == ["fast > 20"]


def test_envelope_names_provider_unavailable_when_nothing_loads(monkeypatch):
    _fixture_loader(monkeypatch)
    summary = asyncio.run(scan_symbols(["BOOM", "EMPTY"], interval="1d", indicators=FAST, rules=ABOVE_20, logic="all"))
    body = scan_envelope(universe=None, interval="1d", logic="all", rules=ABOVE_20, summary=summary)
    assert body["status"] == "provider_unavailable"
    assert body["matches"] == []
    assert "No bars were loaded" in body["source_note"]


@pytest.fixture()
def client(monkeypatch):
    from showme.server_routes import scanner

    _fixture_loader(monkeypatch)
    app = FastAPI()
    scanner.register(app, SimpleNamespace(boot_state={}))
    return TestClient(app)


def _body(**extra):
    body = {
        "symbols": ["UP", "DOWN", "BOOM"],
        "interval": "1d",
        "indicators": [{"alias": "fast", "id": "sma", "params": {"period": 2}}],
        "rules": [{"kind": "greater_than", "left": "fast", "right": "literal:20"}],
        "logic": "all",
    }
    body.update(extra)
    return body


def test_route_returns_matches_with_condition_as_of_and_source(client):
    res = client.post("/api/scanner/rules", json=_body())
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["status"] == "partial"
    row = out["matches"][0]
    assert row["symbol"] == "UP"
    assert row["matched_rules"] == ["fast > 20"]
    assert row["as_of"].startswith("2026-01-04")
    assert row["source"] == "yahoo"
    assert row["values"]["fast"] == pytest.approx(25.0)
    assert out["failures"] == [{"symbol": "BOOM", "reason": "RuntimeError: provider exploded"}]


def test_route_resolves_a_universe_key(client, monkeypatch):
    from showme import scanner as universe_mod

    monkeypatch.setitem(universe_mod.UNIVERSES, "TEST:FIXTURE", ["UP", "DOWN"])
    res = client.post("/api/scanner/rules", json=_body(universe="TEST:FIXTURE", symbols=None))
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["requested"] == 2 and out["matched"] == 1 and out["status"] == "ok"
    assert out["universe"] == "TEST:FIXTURE"


def test_route_rejects_unknown_universe(client):
    res = client.post("/api/scanner/rules", json=_body(universe="NOPE", symbols=None))
    assert res.status_code == 400
    assert "unknown universe" in res.json()["detail"]


def test_route_rejects_unknown_indicator_id(client):
    body = _body(indicators=[{"alias": "x", "id": "not_real", "params": {}}])
    res = client.post("/api/scanner/rules", json=body)
    assert res.status_code == 400
    assert "not_real" in res.json()["detail"]


def test_route_caps_the_symbol_count(client):
    res = client.post("/api/scanner/rules", json=_body(symbols=[f"S{i}" for i in range(41)]))
    assert res.status_code == 400
    assert "at most 40" in res.json()["detail"]


def test_route_rejects_an_empty_rule_set(client):
    res = client.post("/api/scanner/rules", json=_body(rules=[]))
    assert res.status_code == 422


def test_named_universe_route_runs_under_the_time_budget(client, monkeypatch):
    """A full named roster is scanned under the watch pass budget: symbols not loaded in
    time are listed as unreached (not as no match), and the first chunk always completes."""
    from showme import scanner as universe_mod
    from showme.engine.services import scan_watches
    from showme.strategies import scan_rules

    roster = [f"R{i}" for i in range(scan_rules.SCAN_CHUNK_SIZE * 2 + 10)]
    monkeypatch.setitem(universe_mod.UNIVERSES, "TEST:ROSTER", roster)
    monkeypatch.setattr(scan_watches, "WATCH_PASS_BUDGET_S", 0.0)
    res = client.post("/api/scanner/rules", json=_body(universe="TEST:ROSTER", symbols=None))
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["reached"] == scan_rules.SCAN_CHUNK_SIZE
    assert out["unreached"] == roster[scan_rules.SCAN_CHUNK_SIZE:]
    assert out["resume_from"] == roster[scan_rules.SCAN_CHUNK_SIZE]
    assert out["status"] == "partial"
    assert out["matched"] == 0


def test_hand_typed_list_is_not_budgeted(client, monkeypatch):
    from showme.engine.services import scan_watches

    monkeypatch.setattr(scan_watches, "WATCH_PASS_BUDGET_S", 0.0)
    res = client.post("/api/scanner/rules", json=_body(symbols=["UP", "DOWN", "BOOM"]))
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["unreached"] == []
    assert out["reached"] == 3
