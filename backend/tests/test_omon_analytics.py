"""OMON analytics: PCR, max pain, IV rank and build-up are pure and honest about gaps.

Pure-function tests; no network. The handler-level cases patch the chain fetch
and point SHOWME_HOME at a temp dir so the local history is isolated.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.functions.derivative import omon as omon_mod
from showme.engine.functions.derivative import omon_analytics as an
from showme.engine.functions.derivative import omon_history as hist


def _row(strike, call_oi=None, put_oi=None, call_vol=None, put_vol=None):
    return {
        "strike": strike,
        "call_oi": call_oi,
        "put_oi": put_oi,
        "call_volume": call_vol,
        "put_volume": put_vol,
    }


# --- PCR ------------------------------------------------------------------


def test_pcr_divides_put_by_call_totals():
    rows = [_row(90, call_oi=100, put_oi=50, call_vol=10, put_vol=30), _row(100, call_oi=300, put_oi=150)]
    out = an.pcr(rows)
    assert out["pcr_oi"] == pytest.approx(0.5)
    assert out["call_oi"] == 400
    assert out["put_oi"] == 200
    assert out["pcr_volume"] == pytest.approx(3.0)


def test_pcr_is_null_not_zero_when_a_side_is_missing():
    rows = [_row(90, call_oi=None, put_oi=None), _row(100, call_oi=None, put_oi=10)]
    out = an.pcr(rows)
    assert out["pcr_oi"] is None
    assert out["pcr_volume"] is None
    assert out["caveat"] is not None


def test_pcr_is_null_when_call_total_is_zero():
    out = an.pcr([_row(90, call_oi=0, put_oi=5)])
    assert out["pcr_oi"] is None


# --- Max pain -------------------------------------------------------------


def test_max_pain_picks_the_writer_payout_minimum():
    # Calls heavy at 90, puts heavy at 110: the payout is least at 100.
    rows = [
        _row(90, call_oi=1000, put_oi=0),
        _row(100, call_oi=10, put_oi=10),
        _row(110, call_oi=0, put_oi=1000),
    ]
    out = an.max_pain(rows)
    assert out["max_pain_strike"] == 100
    by_strike = {p["strike"]: p["pain"] for p in out["curve"]}
    # At 100: call 90 pays (100-90)*1000 = 10000, put 110 pays (110-100)*1000 = 10000.
    assert by_strike[100] == pytest.approx(20000 + 0 + 0)
    assert out["coverage"] == pytest.approx(1.0)
    assert out["caveat"] is None


def test_max_pain_excludes_missing_legs_and_reports_coverage():
    rows = [
        _row(90, call_oi=100, put_oi=None),
        _row(100, call_oi=50, put_oi=50),
    ]
    out = an.max_pain(rows)
    assert out["coverage"] == pytest.approx(0.5)
    assert "50.0%" in out["caveat"]
    assert out["max_pain_strike"] in (90, 100)


def test_max_pain_is_null_without_any_open_interest():
    out = an.max_pain([_row(90), _row(100)])
    assert out["max_pain_strike"] is None
    assert out["curve"] == []
    assert "no open interest" in out["caveat"]


# --- ATM strike -----------------------------------------------------------


def test_atm_strike_is_nearest_then_lower_on_tie():
    rows = [_row(95), _row(100), _row(105)]
    assert an.atm_strike(rows, 101) == 100
    assert an.atm_strike(rows, 102.5) == 100  # tie: lower strike
    assert an.atm_strike(rows, 100) == 100
    assert an.atm_strike(rows, None) is None


# --- IV rank --------------------------------------------------------------


def _history(days: int, start: datetime, values):
    out = []
    for i in range(days):
        d = (start + timedelta(days=i)).date().isoformat()
        out.append((d, values(i)))
    return out


def test_iv_rank_reports_building_history_below_thirty_days():
    today = "2026-11-29"
    hist_rows = _history(12, datetime(2026, 11, 1, tzinfo=timezone.utc), lambda i: 0.2 + i * 0.01)
    out = an.iv_rank(hist_rows, 0.25, today)
    assert out["status"] == "building_history"
    assert out["rank"] is None and out["percentile"] is None
    assert out["history_days"] == 12
    assert out["collecting_since"] == "2026-11-01"


def test_iv_rank_and_percentile_once_thirty_prior_days_exist():
    today = "2026-11-29"
    hist_rows = _history(30, datetime(2026, 10, 30, tzinfo=timezone.utc), lambda i: 0.10 + i * 0.01)
    # Values run 0.10..0.39; 0.245 sits at (0.245-0.10)/(0.29) = 50%.
    out = an.iv_rank(hist_rows, 0.245, today)
    assert out["status"] == "ok"
    assert out["rank"] == pytest.approx(50.0, abs=0.2)
    assert 0 <= out["percentile"] <= 100


def test_iv_rank_excludes_today_and_null_history_values():
    today = "2026-11-29"
    hist_rows = _history(30, datetime(2026, 10, 30, tzinfo=timezone.utc), lambda i: 0.2)
    hist_rows.append((today, 9.9))  # today must not rank against itself
    hist_rows.append(("2026-10-01", None))
    out = an.iv_rank(hist_rows, 0.3, today)
    assert out["history_days"] == 30
    assert out["status"] == "flat_history"


def test_iv_rank_without_today_iv_is_no_iv_not_zero():
    out = an.iv_rank([], None, "2026-11-29")
    assert out["status"] == "no_iv"
    assert out["rank"] is None


# --- Build-up -------------------------------------------------------------


@pytest.mark.parametrize(
    ("price", "oi", "state"),
    [
        (2.0, 100, an.BUILDUP_LONG),
        (-2.0, 100, an.BUILDUP_SHORT),
        (2.0, -100, an.BUILDUP_SHORT_COVER),
        (-2.0, -100, an.BUILDUP_LONG_UNWIND),
        (0.0, 100, an.BUILDUP_FLAT),
        (2.0, 0, an.BUILDUP_FLAT),
    ],
)
def test_classify_buildup_four_states(price, oi, state):
    assert an.classify_buildup(price, oi) == state


def test_classify_buildup_respects_min_move_threshold():
    assert an.classify_buildup(0.05, 100, min_price_move=0.1) == an.BUILDUP_FLAT


def test_classify_buildup_unknown_inputs_are_none():
    assert an.classify_buildup(None, 10) is None
    assert an.classify_buildup(1.0, None) is None


def test_buildup_rows_compare_current_with_previous_map():
    current = {100.0: [150, 40, 3.0, 1.0]}
    previous = {100.0: [100, 50, 2.0, 1.5]}
    rows = {(r["strike"], r["side"]): r for r in an.buildup_rows(current, previous)}
    call = rows[(100.0, "call")]
    assert call["oi_change"] == 50
    assert call["state"] == an.BUILDUP_LONG
    assert call["ltp_change_pct"] == pytest.approx(50.0)
    put = rows[(100.0, "put")]
    assert put["oi_change"] == -10
    assert put["state"] == an.BUILDUP_LONG_UNWIND  # price fell, OI fell


def test_buildup_rows_empty_without_previous_snapshot():
    assert an.buildup_rows({100.0: [1, 1, 1, 1]}, None) == []


def test_buildup_rows_gap_when_a_leg_is_missing():
    rows = an.buildup_rows({100.0: [None, 5, 2.0, 1.0]}, {100.0: [10, 5, 1.0, 1.0]})
    call = next(r for r in rows if r["side"] == "call")
    assert call["oi_change"] is None
    assert call["state"] is None


# --- Handler integration (network mocked, history isolated) ---------------


def _chain(spot_trade_age_min=5):
    trade_ts = datetime.now(timezone.utc) - timedelta(minutes=spot_trade_age_min)
    calls = [
        {"strike": 95.0, "bid": 6.0, "ask": 6.2, "impliedVolatility": 0.30, "openInterest": 500,
         "volume": 40, "lastPrice": 6.1, "lastTradeDate": trade_ts},
        {"strike": 100.0, "bid": 2.0, "ask": 2.2, "impliedVolatility": 0.25, "openInterest": 300,
         "volume": 20, "lastPrice": 2.1, "lastTradeDate": trade_ts},
    ]
    puts = [
        {"strike": 100.0, "bid": 2.4, "ask": 2.6, "impliedVolatility": 0.26, "openInterest": 600,
         "volume": 90, "lastPrice": 2.5, "lastTradeDate": trade_ts},
        {"strike": 105.0, "bid": 6.5, "ask": 6.8, "impliedVolatility": 0.31, "openInterest": 200,
         "volume": 10, "lastPrice": 6.6, "lastTradeDate": trade_ts},
    ]
    return calls, puts


def _patch(monkeypatch, *, calls, puts, spot=100.0):
    def _fake(underlier, requested_expiry):  # noqa: ARG001
        return {"spot": spot, "expiry": "2026-12-18", "expiries": ["2026-12-18"],
                "calls": calls, "puts": puts}

    monkeypatch.setattr(omon_mod, "_fetch_chain_sync", _fake)


def test_handler_returns_pcr_max_pain_and_collecting_states(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    calls, puts = _chain()
    _patch(monkeypatch, calls=calls, puts=puts)
    res = asyncio.run(omon_mod.OMONFunction().execute(instrument=None, underlier="TEST"))
    data = res.data
    assert data["status"] == "ok"
    assert data["pcr"]["pcr_oi"] == pytest.approx(800 / 800)
    assert data["max_pain"]["max_pain_strike"] in (95.0, 100.0, 105.0)
    assert data["iv_rank"]["status"] == "building_history"
    assert data["buildup"]["status"] == "collecting_since"
    assert data["summary"]["pcr_oi"] == data["pcr"]["pcr_oi"]
    assert data["history"]["recorded"] is True
    assert data["history"]["intraday_appended"] is True
    assert data["oi_history"]["strike"] == 100.0  # ATM by default
    assert data["oi_history"]["strike_source"] == "atm"


def test_handler_buildup_uses_prior_day_snapshot(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    yesterday = (datetime.now(timezone.utc) - timedelta(days=1)).date().isoformat()
    # Seed a previous-day close directly into the store.
    doc = {
        "version": 1,
        "underliers": {
            "TEST": {
                "daily": {
                    yesterday: {
                        "spot": 99.0,
                        "expiries": {
                            "2026-12-18": {
                                "atm_iv": 0.2,
                                "ts": "x",
                                "strikes": {
                                    "100.0000": [200, 500, 1.0, 2.0],
                                    "95.0000": [400, 10, 4.0, 0.5],
                                    "105.0000": [50, 100, 0.2, 6.0],
                                },
                            }
                        },
                    }
                },
                "intraday": {},
            }
        },
    }
    import json as _json

    (tmp_path / "state").mkdir(parents=True, exist_ok=True)
    (tmp_path / "state" / hist.HISTORY_FILE).write_text(_json.dumps(doc), encoding="utf-8")

    calls, puts = _chain()
    _patch(monkeypatch, calls=calls, puts=puts)
    res = asyncio.run(omon_mod.OMONFunction().execute(instrument=None, underlier="TEST"))
    bu = res.data["buildup"]
    assert bu["status"] == "ok"
    assert bu["baseline_date"] == yesterday
    atm_call = next(r for r in bu["rows"] if r["strike"] == 100.0 and r["side"] == "call")
    # Call OI 200 -> 300 (+100) and LTP 1.0 -> 2.1 (up): long build-up.
    assert atm_call["oi_change"] == 100
    assert atm_call["state"] == an.BUILDUP_LONG


def test_handler_stale_chain_is_not_written_to_intraday(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    calls, puts = _chain(spot_trade_age_min=60 * 24 * 3)
    _patch(monkeypatch, calls=calls, puts=puts)
    res = asyncio.run(omon_mod.OMONFunction().execute(instrument=None, underlier="STALE"))
    assert res.data["history"]["intraday_appended"] is False
    assert res.data["oi_history"]["points"] == []
    assert res.data["oi_history"]["accumulating_since"] is None


def test_handler_explicit_oi_strike_param_is_honoured(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    calls, puts = _chain()
    _patch(monkeypatch, calls=calls, puts=puts)
    res = asyncio.run(omon_mod.OMONFunction().execute(instrument=None, underlier="PARAM", oi_strike=105))
    assert res.data["oi_history"]["strike"] == 105.0
    assert res.data["oi_history"]["strike_source"] == "param"


def test_pcr_caveat_names_strikes_missing_open_interest():
    rows = [
        _row(90, call_oi=100, put_oi=50),
        _row(100, call_oi=None, put_oi=50),
        _row(110, call_oi=100, put_oi=None),
    ]
    block = an.pcr(rows)
    # Each side sums only the strikes that report it; the caveat counts the affected strikes.
    assert block["caveat"] is not None
    assert "2 of 3 strikes" in block["caveat"]
    complete = an.pcr([_row(90, call_oi=100, put_oi=50)])
    assert complete["caveat"] is None


def test_handler_files_a_stale_chain_under_its_trade_day(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    calls, puts = _chain(spot_trade_age_min=60 * 24 * 3)
    _patch(monkeypatch, calls=calls, puts=puts)
    res = asyncio.run(omon_mod.OMONFunction().execute(instrument=None, underlier="LASTSESS"))
    trade_day = (datetime.now(timezone.utc) - timedelta(minutes=60 * 24 * 3)).date().isoformat()
    doc = json.loads((tmp_path / "state" / hist.HISTORY_FILE).read_text(encoding="utf-8"))
    assert list(doc["underliers"]["LASTSESS"]["daily"]) == [trade_day]
    assert res.data["iv_rank"]["status"] == "building_history"
    # The snapshot is its own day, so it never becomes its own build-up baseline.
    assert res.data["buildup"]["status"] == "collecting_since"
