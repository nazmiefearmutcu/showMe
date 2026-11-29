"""Rolling walk-forward schedules: validation, the persisted store, per-window OOS
records, the window preview, and the run path and routes.

The BTFW function is replaced by a canned result in the run and route tests (no
network). The window preview is checked against the real WalkForwardBacktest
fold layout on synthetic bars."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.functions.portfolio import btfw as btfw_mod
from showme.engine.services import btfw_schedule_runner as runner
from showme.engine.services.backtest_framework import WalkForwardBacktest
from showme.engine.services.btfw_schedule_store import (
    MAX_RUNS,
    BtfwScheduleStore,
    ScheduleSpecError,
    UnknownSchedule,
    validate_spec,
)
from showme.server_routes import AppDeps, btfw_schedules

NOW = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)


def test_btfw_is_registered_in_function_registry() -> None:
    assert FunctionRegistry.get("BTFW") is not None


# ---------------------------------------------------------------- validation


def test_validate_spec_fills_defaults_and_normalises_symbol() -> None:
    spec = validate_spec({"symbol": " aapl "})
    assert spec["symbol"] == "AAPL"
    assert spec["strategy_id"] == "sma_crossover"
    assert spec["window_length"] == "3Y"
    assert spec["walk_steps"] == 5
    assert spec["cadence"] == "weekly"
    assert spec["enabled"] is True


@pytest.mark.parametrize(
    ("payload", "field"),
    [
        ({"symbol": "../etc"}, "symbol"),
        ({"symbol": "AAPL", "window_length": "10Y"}, "window_length"),
        ({"symbol": "AAPL", "cadence": "hourly"}, "cadence"),
        ({"symbol": "AAPL", "walk_steps": 2.5}, "walk_steps"),
        ({"symbol": "AAPL", "walk_steps": 1}, "walk_steps"),
        ({"symbol": "AAPL", "train_pct": 0.99}, "train_pct"),
        ({"symbol": "AAPL", "commission_bps": "lots"}, "commission_bps"),
        ({"symbol": "AAPL", "walk_mode": "expanding"}, "walk_mode"),
    ],
)
def test_validate_spec_names_the_bad_field(payload: dict[str, Any], field: str) -> None:
    with pytest.raises(ScheduleSpecError) as info:
        validate_spec(payload)
    assert field in str(info.value)


# ---------------------------------------------------------------- store


def test_store_round_trip_list_get_delete(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    rec = store.create({"symbol": "MSFT", "cadence": "monthly"}, now=NOW)
    assert store.get(rec["id"])["symbol"] == "MSFT"
    rows = store.list(NOW)
    assert [r["id"] for r in rows] == [rec["id"]]
    assert rows[0]["run_count"] == 0 and rows[0]["last_run"] is None
    assert store.delete(rec["id"]) is True
    assert store.delete(rec["id"]) is False
    with pytest.raises(UnknownSchedule):
        store.get(rec["id"])


def test_store_rejects_path_traversal_ids(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    with pytest.raises(ValueError):
        store.get("../escape")
    with pytest.raises(ValueError):
        store.delete("..%2Fx")


def test_next_run_is_one_cadence_after_creation_and_due_follows_the_clock(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    rec = store.create({"symbol": "SPY", "cadence": "weekly"}, now=NOW)
    assert rec["next_run_at"].startswith("2026-12-07")
    assert store.due(NOW) == []
    assert store.due(NOW + timedelta(days=8)) == [rec["id"]]


def test_disabled_schedule_is_never_due(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    rec = store.create({"symbol": "SPY", "cadence": "daily", "enabled": False}, now=NOW)
    assert store.due(NOW + timedelta(days=30)) == []
    assert rec["enabled"] is False


def test_record_run_persists_each_window_and_moves_the_next_run(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    rec = store.create({"symbol": "SPY", "cadence": "daily"}, now=NOW)
    windows = [{"window": 1, "sharpe": 0.8, "measured": True}, {"window": 2, "sharpe": None, "measured": False}]
    run = {"run_id": "r1", "ran_at": NOW.isoformat(), "status": "ok", "summary": {"oos_sharpe": 0.8},
           "windows": windows, "drift": {"status": "ok", "events": []}}
    later = NOW + timedelta(hours=5)
    updated = store.record_run(rec["id"], run, now=later)
    assert updated["last_run_at"] == later.isoformat()
    assert updated["next_run_at"].startswith("2026-12-01T17:00")
    stored = store.get(rec["id"])["runs"][0]
    assert stored["windows"] == windows
    assert store.list(later)[0]["last_run"]["status"] == "ok"


def test_run_history_is_capped(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    rec = store.create({"symbol": "SPY"}, now=NOW)
    for i in range(MAX_RUNS + 5):
        store.record_run(rec["id"], {"run_id": f"r{i}", "status": "ok", "windows": []}, now=NOW)
    runs = store.get(rec["id"])["runs"]
    assert len(runs) == MAX_RUNS
    assert runs[-1]["run_id"] == f"r{MAX_RUNS + 4}"


def test_corrupt_and_temp_files_are_skipped(tmp_path: Path) -> None:
    store = BtfwScheduleStore(tmp_path)
    good = store.create({"symbol": "QQQ"}, now=NOW)
    (tmp_path / "broken.json").write_text("{not json", encoding="utf-8")
    (tmp_path / "empty.json").write_text("", encoding="utf-8")
    (tmp_path / f"{good['id']}.json.tmp").write_text("{}", encoding="utf-8")
    assert [r["id"] for r in store.list(NOW)] == [good["id"]]


# ---------------------------------------------------------------- window preview


def _bars(n: int, seed: int = 3) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0003, 0.01, n)))
    idx = pd.bdate_range("2021-01-01", periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.01, "low": close * 0.99,
                         "close": close, "volume": 1_000_000.0}, index=idx)


@pytest.mark.parametrize("mode", ["anchored", "rolling"])
def test_window_preview_matches_the_real_walk_forward_layout(mode: str) -> None:
    n = 420
    res = WalkForwardBacktest(_bars(n), "sma_crossover", n_splits=5, train_pct=0.7,
                              mode=mode, warmup=30).run()
    prev = btfw_mod.window_preview(n, walk_steps=5, train_pct=0.7, walk_mode=mode, warmup=30)
    assert prev["status"] == "ok"
    assert [f["train_bars"] for f in prev["folds"]] == [f.train_bars for f in res.folds]
    assert [f["test_bars"] for f in prev["folds"]] == [f.test_bars for f in res.folds]


def test_window_preview_names_insufficient_bars() -> None:
    prev = btfw_mod.window_preview(40, walk_steps=5, train_pct=0.7)
    assert prev["status"] == "insufficient_bars"
    assert prev["folds"] == []


def test_estimated_bars_scales_with_interval() -> None:
    assert btfw_mod.estimated_bars(365, "1d", crypto=False) == 252
    assert btfw_mod.estimated_bars(365, "1d", crypto=True) == 365


# ---------------------------------------------------------------- per-window OOS records


def test_oos_window_records_measure_each_window_on_its_own_slice() -> None:
    rng = np.random.default_rng(4)
    # Two folds of 30 bars each contribute 29 returns apiece, so the stitched curve
    # has 1 + 29 + 29 = 59 points; fold 2 starts where fold 1 ended (index 29).
    eq = pd.Series(100.0 * np.cumprod(np.r_[1.0, 1.0 + rng.normal(0.001, 0.01, 58)]))
    assert eq.size == 59
    folds = [
        SimpleNamespace(fold=0, test_start="a", test_end="b", test_bars=30, metrics={"trades": 2}),
        SimpleNamespace(fold=1, test_start="c", test_end="d", test_bars=30, metrics={"trades": 1}),
    ]
    recs = btfw_mod.oos_window_records(eq, folds, ppy=252.0)
    assert [r["window"] for r in recs] == [1, 2]
    assert all(r["measured"] for r in recs)
    assert recs[0]["oos_return"] == pytest.approx(eq.iloc[29] / eq.iloc[0] - 1.0, abs=1e-6)
    assert recs[1]["oos_return"] == pytest.approx(eq.iloc[58] / eq.iloc[29] - 1.0, abs=1e-6)
    assert recs[0]["sharpe"] is not None and np.isfinite(recs[0]["sharpe"])
    assert recs[1]["trades"] == 1


def test_oos_window_records_tie_to_each_folds_own_return_on_real_walk_forward() -> None:
    # Regression: the windows after the first used to slide one bar per window,
    # so their returns no longer matched the fold's own out-of-sample total return.
    res = WalkForwardBacktest(_bars(420), "sma_crossover", n_splits=5, train_pct=0.7,
                              mode="anchored", warmup=30).run()
    assert res.oos_equity_curve.size == 1 + sum(f.test_bars - 1 for f in res.folds)
    recs = btfw_mod.oos_window_records(res.oos_equity_curve, res.folds, ppy=252.0)
    assert len(recs) == len(res.folds)
    for rec, fold in zip(recs, res.folds):
        assert rec["measured"] is True
        assert rec["oos_return"] == pytest.approx(fold.oos_return, abs=1e-6)


def test_oos_window_record_with_one_bar_is_unmeasured_not_zero() -> None:
    eq = pd.Series([100.0, 101.0, 102.0])
    folds = [SimpleNamespace(fold=0, test_start="a", test_end="b", test_bars=1, metrics={})]
    rec = btfw_mod.oos_window_records(eq, folds, ppy=252.0)[0]
    assert rec["measured"] is False
    assert rec["sharpe"] is None and rec["oos_return"] is None
    assert "reason" in rec and rec["reason"]


# ---------------------------------------------------------------- run path (BTFW replaced)


def _canned_ok(record_windows: int = 3) -> dict[str, Any]:
    windows = [
        {"window": i + 1, "test_start": f"2025-0{i + 1}-01", "test_end": f"2025-0{i + 1}-28",
         "test_bars": 40, "oos_return": 0.01 * (i + 1), "sharpe": 0.5 + 0.1 * i,
         "max_drawdown": -0.02, "trades": 3, "measured": True, "reason": None}
        for i in range(record_windows)
    ]
    return {
        "status": "ok",
        "summary": {"oos_sharpe": 0.7, "oos_total_return": 0.06, "oos_max_drawdown": -0.04,
                    "sample_sufficient": True},
        "walk_steps": record_windows,
        "oos_windows": windows,
        "provenance": {"bars": 500, "first_bar": "2024-01-02", "last_bar": "2026-11-27",
                       "as_of": "2026-11-27T00:00:00+00:00", "source": "OHLCV provider via yfinance adapter"},
        "drift": {"status": "ok", "drift_count": 1, "last_drift_date": "2025-06-02",
                  "drift_events": [{"date": "2025-06-02", "index": 100}],
                  "prequential_hit_rate": 0.52, "momentum_baseline_hit_rate": 0.5,
                  "as_of": "2026-11-27"},
    }


def _patch_btfw(monkeypatch: pytest.MonkeyPatch, data: dict[str, Any]) -> None:
    async def fake_execute(self: Any, instrument: Any = None, **params: Any) -> FunctionResult:
        return FunctionResult(code="BTFW", instrument=instrument, data=dict(data), sources=["test"],
                              warnings=[], metadata={})

    monkeypatch.setattr(btfw_mod.BTFWFunction, "execute", fake_execute)
    monkeypatch.setattr(runner, "default_deps", lambda: FunctionDeps())


def test_run_schedule_records_windows_and_drift(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _patch_btfw(monkeypatch, _canned_ok())
    store = BtfwScheduleStore(tmp_path)
    rec = store.create({"symbol": "AAPL", "walk_steps": 3}, now=NOW)
    run = asyncio.run(runner.run_schedule(rec, now=NOW))
    assert run["status"] == "ok"
    assert [w["window"] for w in run["windows"]] == [1, 2, 3]
    assert run["summary"]["oos_sharpe"] == 0.7
    assert run["drift"]["drift_count"] == 1
    store.record_run(rec["id"], run, now=NOW)
    assert len(store.get(rec["id"])["runs"][0]["windows"]) == 3


def test_run_schedule_keeps_a_named_provider_gap_without_metrics(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    _patch_btfw(monkeypatch, {"status": "provider_unavailable",
                              "reason": "Live OHLCV was unavailable for this symbol."})
    rec = BtfwScheduleStore(tmp_path).create({"symbol": "AAPL"}, now=NOW)
    run = asyncio.run(runner.run_schedule(rec, now=NOW))
    assert run["status"] == "provider_unavailable"
    assert run["windows"] == []
    assert run["summary"]["oos_sharpe"] is None
    assert run["drift"]["status"] == "unavailable"


# ---------------------------------------------------------------- routes


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setattr(BtfwScheduleStore, "fresh", classmethod(lambda cls: BtfwScheduleStore(tmp_path)))
    monkeypatch.setattr(runner, "default_deps", lambda: FunctionDeps())
    app = FastAPI()
    btfw_schedules.register(app, AppDeps())
    return TestClient(app)


def test_route_create_rejects_bad_symbol_and_names_it(client: TestClient) -> None:
    res = client.post("/api/btfw/schedules", json={"symbol": "../x"})
    assert res.status_code == 400
    assert "symbol" in res.json()["detail"]


def test_route_create_list_get_and_delete(client: TestClient) -> None:
    created = client.post("/api/btfw/schedules", json={"symbol": "AAPL", "cadence": "monthly"})
    assert created.status_code == 200
    sid = created.json()["schedule"]["id"]
    listed = client.get("/api/btfw/schedules").json()
    assert [s["id"] for s in listed["schedules"]] == [sid]
    assert {c["id"] for c in listed["cadences"]} == {"daily", "weekly", "monthly"}
    assert client.get(f"/api/btfw/schedules/{sid}").json()["schedule"]["symbol"] == "AAPL"
    assert client.delete(f"/api/btfw/schedules/{sid}").json()["deleted"] is True
    assert client.get(f"/api/btfw/schedules/{sid}").status_code == 404


def test_route_run_now_stores_windows_and_history_reads_them_back(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_btfw(monkeypatch, _canned_ok(2))
    sid = client.post("/api/btfw/schedules", json={"symbol": "AAPL", "walk_steps": 2}).json()["schedule"]["id"]
    run = client.post(f"/api/btfw/schedules/{sid}/run")
    assert run.status_code == 200
    body = run.json()
    assert body["run"]["status"] == "ok"
    hist = client.get(f"/api/btfw/schedules/{sid}/history").json()
    assert hist["run_count"] == 1
    assert [w["window"] for w in hist["runs"][0]["windows"]] == [1, 2]


def test_route_run_due_runs_only_schedules_whose_time_passed(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_btfw(monkeypatch, _canned_ok(2))
    store = BtfwScheduleStore(tmp_path)
    old = store.create({"symbol": "AAPL", "cadence": "daily"}, now=datetime.now(timezone.utc) - timedelta(days=30))
    fresh = store.create({"symbol": "MSFT", "cadence": "monthly"}, now=datetime.now(timezone.utc))
    out = client.post("/api/btfw/schedules/run-due").json()
    assert out["due_count"] == 1
    assert [r["schedule_id"] for r in out["ran"]] == [old["id"]]
    assert store.get(fresh["id"])["runs"] == []


def test_route_preview_returns_five_folds_marked_as_estimated(client: TestClient) -> None:
    res = client.get("/api/btfw/windows/preview", params={"window_length": "1Y", "walk_steps": 5})
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert len(body["folds"]) == 5
    assert body["estimated"] is True


def test_route_preview_rejects_unknown_window(client: TestClient) -> None:
    res = client.get("/api/btfw/windows/preview", params={"window_length": "10Y"})
    assert res.status_code == 400


def test_route_history_for_unknown_schedule_is_404(client: TestClient) -> None:
    res = client.get("/api/btfw/schedules/deadbeef/history")
    assert res.status_code == 404
