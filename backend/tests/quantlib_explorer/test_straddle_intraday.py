"""Intraday straddle route, service and OSA view: ok, needs_input, insufficient_bars and provider states.

The bars and chain loaders are replaced by fakes; no test touches the network.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.services import straddle_intraday as si
from showme.engine.services.straddle_sim import MODEL_LABEL
from showme.server import build_app

AS_OF = datetime(2026, 11, 27, 15, 0, tzinfo=UTC)
EXPIRY = (AS_OF + timedelta(days=30)).date().isoformat()


def _bars(prices: list[float | None], minutes: int = 5) -> list[dict]:
    t0 = AS_OF - timedelta(hours=2)
    return [{"ts": (t0 + timedelta(minutes=minutes * i)).isoformat(), "close": p} for i, p in enumerate(prices)]


def _chain(spot: float = 100.0) -> dict:
    calls = [
        {"strike": 95.0, "impliedVolatility": 0.30},
        {"strike": 100.0, "impliedVolatility": 0.26},
        {"strike": 105.0, "impliedVolatility": 0.28},
    ]
    puts = [
        {"strike": 100.0, "impliedVolatility": 0.24},
        {"strike": 110.0, "impliedVolatility": 0.40},
    ]
    return {"spot": spot, "expiry": EXPIRY, "expiries": [EXPIRY], "calls": calls, "puts": puts}


async def _bars_ok(symbol, window_days, as_of):
    return _bars([100.0, 100.2, 100.4, 101.5, 100.1, 99.9])


async def _chain_ok(symbol, expiry):
    return _chain()


async def _bars_empty(symbol, window_days, as_of):
    return []


async def _bars_raise(symbol, window_days, as_of):
    raise RuntimeError("upstream timeout")


async def _bars_one(symbol, window_days, as_of):
    return _bars([100.0])


async def _chain_no_iv(symbol, expiry):
    return {"spot": 100.0, "expiry": EXPIRY, "calls": [{"strike": 100.0}], "puts": []}


def _run(**overrides):
    kwargs = dict(expiry=None, threshold=0.01, slippage_pct=0.0, window_days=1, as_of=AS_OF,
                  rate=0.04, dividend=0.0, bars_loader=_bars_ok, chain_loader=_chain_ok)
    kwargs.update(overrides)
    return asyncio.run(si.run_straddle("AAPL", **kwargs))


def test_ok_run_returns_pnl_trades_summary_and_model_label() -> None:
    out = _run(slippage_pct=0.01)
    assert out["status"] == "ok", out
    assert out["model"] == MODEL_LABEL
    assert out["bars_used"] == 6
    assert out["expiry"] == EXPIRY
    assert out["atm_strike"] == 100.0
    assert out["iv"] == pytest.approx((0.26 + 0.24) / 2)
    assert out["pnl"] and out["trades"]
    assert out["summary"]["slippage_pct_per_leg"] == pytest.approx(0.01)
    assert out["sources"]["bars"] == si.SOURCE_BARS


def test_empty_bars_is_needs_input_naming_the_bars() -> None:
    out = _run(bars_loader=_bars_empty)
    assert out["status"] == "needs_input"
    assert out["pnl"] == [] and out["trades"] == []
    assert any("intraday" in m and "AAPL" in m for m in out["missing"])


def test_bars_provider_failure_is_provider_unavailable_not_a_zero() -> None:
    out = _run(bars_loader=_bars_raise)
    assert out["status"] == "provider_unavailable"
    assert "upstream timeout" in out["reason"]
    assert out["summary"] is None


def test_single_bar_is_insufficient_bars() -> None:
    out = _run(bars_loader=_bars_one)
    assert out["status"] == "insufficient_bars"
    assert out["missing"]


def test_chain_without_usable_iv_is_needs_input() -> None:
    out = _run(chain_loader=_chain_no_iv)
    assert out["status"] == "needs_input"
    assert any("implied vol" in m for m in out["missing"])


def test_atm_iv_uses_nearest_strike_and_refuses_when_empty() -> None:
    res = si.atm_iv([{"strike": 99.0, "impliedVolatility": 0.2}, {"strike": 101.0, "impliedVolatility": 0.4}],
                    [{"strike": 101.0, "impliedVolatility": 0.3}], 100.4)
    assert res == {"strike": 101.0, "iv": pytest.approx(0.35), "sides": ["call", "put"]}
    assert si.atm_iv([{"strike": 100.0, "impliedVolatility": 0.0}], [], 100.0) is None
    assert si.atm_iv([], [], 100.0) is None
    assert si.atm_iv([{"strike": 100.0, "impliedVolatility": 0.2}], [], None) is None


def test_bars_from_frame_drops_missing_closes() -> None:
    pd = pytest.importorskip("pandas")
    idx = pd.DatetimeIndex(["2026-11-27 14:30", "2026-11-27 14:35", "2026-11-27 14:40"], tz="UTC")
    frame = pd.DataFrame({"close": [100.0, float("nan"), 101.0]}, index=idx)
    bars = si.bars_from_frame(frame)
    assert [b["close"] for b in bars] == [100.0, 101.0]
    assert si.bars_from_frame(pd.DataFrame()) == []


def test_query_validation_names_the_bad_parameter() -> None:
    _, errors = si.parse_straddle_query("aapl", None, "0.5", None, None, None, None, None)
    assert [e["param"] for e in errors] == ["threshold"]
    _, errors = si.parse_straddle_query("bad symbol!", "2026/01/01", None, None, "9", "not a date", None, None)
    assert {e["param"] for e in errors} == {"symbol", "expiry", "window_days", "as_of"}
    params, errors = si.parse_straddle_query("aapl", None, None, None, None, None, None, None)
    assert errors == [] and params["symbol"] == "AAPL" and params["threshold"] == si.THRESHOLD_DEFAULT


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    monkeypatch.setattr(si, "load_bars_yahoo", _bars_ok)
    monkeypatch.setattr(si, "load_chain_yahoo", _chain_ok)
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def test_route_ok_and_validation(client) -> None:
    res = client.get("/api/osa/straddle-sim", params={"symbol": "AAPL", "slippage_pct": "0.005"})
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["model"] == MODEL_LABEL
    bad = client.get("/api/osa/straddle-sim", params={"symbol": "AAPL", "threshold": "9"})
    assert bad.status_code == 422
    assert bad.json()["errors"][0]["param"] == "threshold"


def test_route_needs_input_when_bars_are_missing(client, monkeypatch) -> None:
    monkeypatch.setattr(si, "load_bars_yahoo", _bars_empty)
    res = client.get("/api/osa/straddle-sim", params={"symbol": "AAPL"})
    assert res.status_code == 200
    assert res.json()["status"] == "needs_input"
    assert res.json()["missing"]


def test_registry_has_the_osa_straddle_view_and_qlex_is_registered() -> None:
    from showme.engine.functions.derivative import _stubs  # noqa: F401 - registers OSA
    from showme.engine.functions.derivative import qlex  # noqa: F401 - registers QLEX

    assert FunctionRegistry.get("OSA") is not None
    assert FunctionRegistry.get("QLEX") is not None


def test_osa_straddle_view_runs_through_the_handler(monkeypatch) -> None:
    from showme.engine.functions.derivative._stubs import OSAFunction

    monkeypatch.setattr(si, "load_bars_yahoo", _bars_ok)
    monkeypatch.setattr(si, "load_chain_yahoo", _chain_ok)
    result = asyncio.run(OSAFunction().execute(None, view="straddle_sim", underlying="AAPL", straddle_threshold=0.02))
    assert result.data["view"] == "straddle_sim"
    assert result.data["status"] == "ok"
    assert result.data["iv"] == pytest.approx((0.26 + 0.24) / 2)


def test_osa_straddle_view_names_missing_symbol() -> None:
    from showme.engine.functions.derivative._stubs import OSAFunction

    result = asyncio.run(OSAFunction().execute(None, view="straddle_sim"))
    assert result.data["status"] == "input_error"
    assert result.data["errors"][0]["param"] == "underlying"


# ---- expiry clock: 16:00 US Eastern close, same-day (0DTE) expiries, time base from the first bar.


def test_expiry_close_is_16_00_eastern_with_daylight_saving() -> None:
    winter = si.expiry_close("2026-11-27")
    summer = si.expiry_close("2026-07-15")
    assert winter == datetime(2026, 11, 27, 21, 0, tzinfo=UTC)  # EST, UTC-5
    assert summer == datetime(2026, 7, 15, 20, 0, tzinfo=UTC)  # EDT, UTC-4
    assert si.expiry_close("2026-02-30") is None
    assert si.expiry_close("not-a-date") is None


def test_same_day_expiry_is_valid_for_an_intraday_run() -> None:
    same_day = si.expiry_close("2026-11-27").date().isoformat()

    async def chain_same_day(symbol, expiry):
        chain = _chain()
        chain["expiry"] = same_day
        return chain

    out = _run(expiry=same_day, chain_loader=chain_same_day)
    assert out["status"] == "ok", out
    assert out["days_to_expiry"] == 0
    assert out["time_to_expiry_years"] == pytest.approx((datetime(2026, 11, 27, 21, 0, tzinfo=UTC) - AS_OF).total_seconds() / (365 * 86400))


def test_simulator_is_given_time_left_at_the_first_bar(monkeypatch) -> None:
    captured: dict = {}
    real = si.simulate_short_straddle

    def spy(bars, **kwargs):
        captured.update(kwargs)
        return real(bars, **kwargs)

    monkeypatch.setattr(si, "simulate_short_straddle", spy)
    out = _run()
    close = si.expiry_close(EXPIRY)
    first_ts = datetime.fromisoformat(_bars([100.0])[0]["ts"])
    # The first bar is two hours before the window end; the time left there is the expiry time less that gap.
    assert captured["time_to_expiry_years"] == pytest.approx((close - (AS_OF - timedelta(hours=2))).total_seconds() / (365 * 86400))
    assert captured["time_to_expiry_years"] > out["time_to_expiry_years"]
    assert first_ts.tzinfo is not None


def test_expiry_already_closed_is_needs_input_not_a_model_run() -> None:
    past = (AS_OF - timedelta(days=1)).date().isoformat()

    async def chain_past(symbol, expiry):
        chain = _chain()
        chain["expiry"] = past
        return chain

    out = _run(expiry=past, chain_loader=chain_past)
    assert out["status"] == "needs_input"
    assert out["trades"] == [] and out["pnl"] == []
    assert "future" in out["reason"] or "close" in out["reason"]


def test_unlisted_requested_expiry_is_reported_as_a_warning() -> None:
    out = _run(expiry="2030-01-18")
    assert out["expiry"] == EXPIRY
    assert any("not listed" in w and EXPIRY in w for w in out["warnings"])
