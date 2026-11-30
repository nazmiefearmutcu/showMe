"""Best-symbol live run: real outputs labelled by data mode, a bounded TTL cache, and honest gaps.

Every function call is faked; no network is touched.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.server_routes import _agent_runtime as rt
from showme.server_routes import agent_live
from showme.server_routes._models import FunctionIndexEntry
from showme.server_routes.agent_evidence import candidate_mode_counts


@pytest.fixture(autouse=True)
def _fresh_cache():
    agent_live.clear_live_cache()
    yield
    agent_live.clear_live_cache()


def _entries(*codes: str) -> list[FunctionIndexEntry]:
    return [FunctionIndexEntry(code=c, name=c, category="equity") for c in codes]


def _payload(code: str, mode: str | None, value: float = 2.5, **extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {"code": code, "data": {"momentum_pct": value, "rank_score": value}}
    if mode is not None:
        body["data_mode"] = mode
    body.update(extra)
    return body


def _install(monkeypatch, entries, behaviour, calls: list[str]) -> None:
    """``behaviour`` maps a function code to a payload dict, or an exception to raise."""

    async def fake_execute(code: str, params: dict[str, Any]) -> dict[str, Any]:
        calls.append(code)
        outcome = behaviour[code]
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(rt, "_load_function_index", lambda: entries)
    monkeypatch.setattr(rt, "_execute_showme_function", fake_execute)


def _row(report: dict[str, Any], symbol: str, code: str) -> dict[str, Any]:
    candidate = next(r for r in report["ranked"] if r["symbol"] == symbol)
    return next(f for f in candidate["functions"] if f["code"] == code)


def test_live_rows_carry_the_mode_and_fetch_time_the_function_reported(monkeypatch):
    calls: list[str] = []
    _install(monkeypatch, _entries("AAA"), {"AAA": _payload("AAA", "live")}, calls)
    report = agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"], "use_cache": False})
    row = _row(report, "AAPL", "AAA")
    assert row["status"] == "pass"
    assert row["data_mode"] == "live"
    assert row["as_of"]  # an ISO stamp, never empty for a live row
    assert row["from_cache"] is False
    assert report["method"] == agent_live.LIVE_METHOD
    assert "live" in report["method"]


def test_a_function_that_reports_no_mode_is_unreported_not_live(monkeypatch):
    calls: list[str] = []
    _install(monkeypatch, _entries("AAA"), {"AAA": _payload("AAA", None)}, calls)
    report = agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"], "use_cache": False})
    row = _row(report, "AAPL", "AAA")
    assert row["data_mode"] is None
    counts = candidate_mode_counts(report["ranked"][0]["functions"])
    assert counts["unreported"] == 1
    assert counts["live"] is None and counts["cached"] is None


def test_failed_call_is_a_failed_row_with_no_mode(monkeypatch):
    calls: list[str] = []
    _install(monkeypatch, _entries("AAA", "BBB"), {
        "AAA": _payload("AAA", "live"),
        "BBB": RuntimeError("provider down"),
    }, calls)
    report = agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"], "use_cache": False})
    failed = _row(report, "AAPL", "BBB")
    assert failed["status"] == "fail"
    assert failed["data_mode"] is None
    assert "provider down" in failed["reason"]
    counts = candidate_mode_counts(report["ranked"][0]["functions"])
    assert counts["failed"] == 1
    assert report["ranked"][0]["fail"] == 1


def test_a_repeat_run_serves_the_real_output_from_cache_with_its_original_time(monkeypatch):
    calls: list[str] = []
    _install(monkeypatch, _entries("AAA"), {"AAA": _payload("AAA", "live")}, calls)
    first = agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"]})
    second = agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"]})
    assert calls == ["AAA"]  # the second run did not call the provider again
    fresh = _row(first, "AAPL", "AAA")
    cached = _row(second, "AAPL", "AAA")
    assert cached["data_mode"] == "cached"
    assert cached["from_cache"] is True
    assert cached["as_of"] == fresh["as_of"]
    assert cached["score"] == fresh["score"]
    assert second["cache"]["enabled"] is True and second["cache"]["entries"] >= 1


def test_use_cache_false_always_calls_the_function(monkeypatch):
    calls: list[str] = []
    _install(monkeypatch, _entries("AAA"), {"AAA": _payload("AAA", "live")}, calls)
    agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"], "use_cache": False})
    agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"], "use_cache": False})
    assert calls == ["AAA", "AAA"]


def test_unreported_and_failed_outputs_are_never_cached(monkeypatch):
    calls: list[str] = []
    _install(monkeypatch, _entries("AAA", "BBB"), {
        "AAA": _payload("AAA", None),
        "BBB": RuntimeError("down"),
    }, calls)
    agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"]})
    agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"]})
    assert calls.count("AAA") == 2
    assert calls.count("BBB") == 2


def test_cache_entries_expire_after_the_ttl():
    key = agent_live.cache_key("AAA", {"symbol": "AAPL"})
    agent_live.cache_put(key, {"code": "AAA"}, "2026-11-30T10:00:00+00:00", now=0.0)
    assert agent_live.cache_get(key, now=agent_live.LIVE_CACHE_TTL_S - 1) is not None
    assert agent_live.cache_get(key, now=agent_live.LIVE_CACHE_TTL_S + 1) is None
    assert agent_live.live_cache_size() == 0


def test_cache_is_bounded(monkeypatch):
    monkeypatch.setattr(agent_live, "LIVE_CACHE_MAX_ENTRIES", 3)
    for i in range(5):
        agent_live.cache_put(f"k{i}", {"code": "X"}, "2026-11-30T10:00:00+00:00", now=float(i))
    assert agent_live.live_cache_size() == 3
    assert agent_live.cache_get("k0", now=0.0) is None
    assert agent_live.cache_get("k4", now=4.0) is not None


def test_cache_key_depends_on_code_and_params():
    a = agent_live.cache_key("aaa", {"symbol": "AAPL", "days": 5})
    assert a == agent_live.cache_key("AAA", {"days": 5, "symbol": "AAPL"})
    assert a != agent_live.cache_key("AAA", {"symbol": "MSFT", "days": 5})


def test_route_sends_live_requests_to_the_live_runner(monkeypatch):
    from showme.server_routes import agent

    seen: dict[str, Any] = {}

    def fake_live(body):
        seen["body"] = body
        return {"best": None, "ranked": [], "method": agent_live.LIVE_METHOD}

    monkeypatch.setattr(agent, "run_live_best_symbol_blocking", fake_live)

    class _Deps:
        boot_state = {"engine_attached": True}

    app = FastAPI()
    agent.register(app, _Deps())
    client = TestClient(app)
    resp = client.post("/api/agent/best-symbol", json={"candidates": ["AAPL"], "execute_functions": True})
    assert resp.status_code == 200
    assert resp.json()["method"] == agent_live.LIVE_METHOD
    assert seen["body"]["include_functions"] is True


def test_a_fallback_payload_gets_no_mode_even_when_it_names_one(monkeypatch):
    calls: list[str] = []
    placeholder = _payload("AAA", "live", metadata={"fallback": True})
    _install(monkeypatch, _entries("AAA"), {"AAA": placeholder}, calls)
    report = agent_live.run_live_best_symbol_blocking({"candidates": ["AAPL"], "use_cache": False})
    row = _row(report, "AAPL", "AAA")
    assert row["data_mode"] is None
    assert row["fallback"] is True
    assert agent_live.live_cache_size() == 0
