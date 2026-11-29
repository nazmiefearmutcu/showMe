"""ALTV analysers added in the rsxtra package: annuity, TIPS/I-bond, covered call, convertible,
preferred, commodity basis and digital-asset supply.

No network: live fetchers are replaced with fixture-backed fakes. Fixtures live in
tests/fixtures/altv/recorded_inputs.json (recorded-shape, see its _note).
"""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, date, datetime
from pathlib import Path

import pytest

from showme.analytical import alt_contracts as contracts
from showme.analytical import alt_markets as markets
from showme.analytical.mna import InputError
from showme.engine.core.base_function import FunctionRegistry

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "altv" / "recorded_inputs.json").read_text(encoding="utf-8"))
NOW = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)


def _run(coro):
    return asyncio.run(coro)


def _altv():
    import showme.engine.functions.portfolio.altv  # noqa: F401

    return FunctionRegistry.get("ALTV")


def _exec(analysis: str, payload: dict | None = None, **extra):
    params = {"analysis": analysis}
    if payload is not None:
        params["payload"] = json.dumps(payload)
    params.update(extra)
    return _run(_altv()().execute(None, **params))


# ---------------------------------------------------------------- registration

def test_altv_registration_and_new_analyses_listed():
    import showme.engine.functions.portfolio.altv as altv_mod

    assert _altv() is not None
    assert "ALTV" in FunctionRegistry.codes()
    for name in ("annuity", "tips_ibond", "covered_call", "convertible", "preferred",
                 "commodity_basis", "digital_asset"):
        assert name in altv_mod.ANALYSES
    assert _altv().description and "\n" not in _altv().description


# -------------------------------------------------------------------- annuity

def _annuity_base(kind: str, **extra) -> dict:
    base = {
        "annuity_type": kind,
        "premium": 100000,
        "current_age": 60,
        "payout_start_age": 65,
        "life_expectancy_age": 85,
        "payout_rate": 0.03,
        "admin_fee_annual": 0,
        "mortality_expense_pct": 0,
        "rider_charge_pct": 0,
        "subaccount_expense_pct": 0,
    }
    base.update(extra)
    return base


def test_fixed_annuity_no_fees_grows_at_crediting_rate_and_pays_out():
    res = contracts.annuity(_annuity_base("fixed", crediting_rate=0.04, inflation_rate=0.02))
    # Five accumulation years at 4 % with no charges.
    assert res["account_at_annuitisation"] == pytest.approx(100000 * 1.04 ** 5, rel=1e-9)
    assert res["fee_drag_pct"] == pytest.approx(0.0, abs=1e-12)
    # Payout: account over the 20-year annuity factor at 3 %.
    factor = (1 - 1.03 ** -20) / 0.03
    assert res["annual_payout"] == pytest.approx(res["account_at_annuitisation"] / factor, rel=1e-9)
    assert res["complete"] is True
    assert res["irr"] is not None and res["irr"] < 0.04  # payout discounted at 3 %, IRR below growth
    assert res["breakeven_years"] == pytest.approx(100000 / res["annual_payout"], rel=1e-9)
    assert res["breakeven_age"] == pytest.approx(65 + res["breakeven_years"], rel=1e-9)


def test_fee_drag_is_positive_and_itemised_when_charges_supplied():
    res = contracts.annuity(_annuity_base(
        "variable", gross_return=0.06, mortality_expense_pct=0.0125,
        subaccount_expense_pct=0.0075, rider_charge_pct=0.005, admin_fee_annual=50,
        inflation_rate=0.02,
    ))
    assert res["fee_drag_pct"] > 0
    assert res["charges_annual_pct"] == pytest.approx(0.0250)
    items = {i["name"]: i for i in res["fee_items"]}
    assert items["admin_fee_annual"]["status"] == "supplied"
    assert items["mortality_expense_pct"]["drag_value"] > 0
    assert res["missing_inputs"] == []


def test_missing_charge_is_a_gap_not_a_zero():
    payload = _annuity_base("fixed", crediting_rate=0.04, inflation_rate=0.02)
    del payload["rider_charge_pct"]
    res = contracts.annuity(payload)
    assert "rider_charge_pct" in res["missing_inputs"]
    assert res["complete"] is False
    item = next(i for i in res["fee_items"] if i["name"] == "rider_charge_pct")
    assert item["drag_value"] is None and item["status"] == "not supplied"


def test_indexed_credit_respects_participation_floor_and_cap():
    up = contracts.annuity(_annuity_base("indexed", index_return=0.20, participation=0.6,
                                         cap=0.08, floor=0.0, inflation_rate=0.02))
    assert up["gross_annual_rate"] == pytest.approx(0.08)  # 0.12 participated, capped at 8 %
    down = contracts.annuity(_annuity_base("indexed", index_return=-0.15, participation=0.6,
                                           cap=0.08, floor=0.0, inflation_rate=0.02))
    assert down["gross_annual_rate"] == pytest.approx(0.0)  # floored at zero
    mid = contracts.annuity(_annuity_base("indexed", index_return=0.10, participation=0.5,
                                          cap=0.08, floor=0.0, inflation_rate=0.02))
    assert mid["gross_annual_rate"] == pytest.approx(0.05)


def test_inflation_indexed_payout_grows_and_irr_is_defined():
    res = contracts.annuity(_annuity_base("inflation_indexed", real_return=0.01, inflation_rate=0.025))
    assert res["gross_annual_rate"] == pytest.approx(1.01 * 1.025 - 1)
    assert res["irr"] is not None
    assert res["inflation_erosion_pct"] is not None and res["inflation_erosion_pct"] > 0


def test_stable_value_uses_user_crediting_rate_and_surrender_schedule():
    payload = _annuity_base("stable_value", crediting_rate=0.03, inflation_rate=0.02,
                            surrender_years=7, surrender_charge_start_pct=0.07)
    res = contracts.annuity(payload)
    sched = res["surrender_schedule"]
    assert len(sched) == 7
    assert sched[0]["surrender_charge_pct"] == pytest.approx(0.07)
    assert sched[-1]["surrender_charge_pct"] == pytest.approx(0.01)
    assert sched[0]["surrender_value"] == pytest.approx(sched[0]["account_value"] * 0.93)


@pytest.mark.parametrize("payload, message", [
    ({"annuity_type": "bogus"}, "annuity_type"),
    ({"annuity_type": "fixed", "premium": 1000, "current_age": 70, "payout_start_age": 65,
      "life_expectancy_age": 85, "payout_rate": 0.03, "crediting_rate": 0.04}, "must not be younger"),
    ({"annuity_type": "fixed", "premium": 1000, "current_age": 60, "payout_start_age": 65,
      "life_expectancy_age": 64, "payout_rate": 0.03, "crediting_rate": 0.04}, "must be after"),
    ({"annuity_type": "fixed", "premium": 1000, "current_age": 60, "payout_start_age": 65,
      "life_expectancy_age": 85, "payout_rate": 0.03}, "crediting_rate"),
    ({"annuity_type": "indexed", "premium": 1000, "current_age": 60, "payout_start_age": 65,
      "life_expectancy_age": 85, "payout_rate": 0.03, "index_return": 0.1, "participation": 0.5,
      "cap": 0.02, "floor": 0.05}, "floor"),
])
def test_annuity_input_errors_name_the_field(payload, message):
    with pytest.raises(InputError) as info:
        contracts.annuity(payload)
    assert message in str(info.value)


# --------------------------------------------------- convertible and preferred

def test_bond_floor_equals_par_when_coupon_matches_discount_rate():
    res = contracts.convertible({
        "face_value": 1000, "coupon_rate": 0.05, "years_to_maturity": 5, "bond_price_pct": 98,
        "conversion_ratio": 20, "stock_price": 40, "risk_free_rate": 0.04, "credit_spread": 0.01,
    })
    assert res["bond_floor"] == pytest.approx(1000.0, rel=1e-9)
    assert res["conversion_value"] == pytest.approx(800.0)
    assert res["market_value"] == pytest.approx(980.0)
    assert res["conversion_premium_pct"] == pytest.approx(980 / 800 - 1)
    assert res["conversion_price"] == pytest.approx(50.0)


def test_convertible_scenarios_are_bounded_below_by_the_floor():
    res = contracts.convertible({
        "face_value": 1000, "coupon_rate": 0.02, "years_to_maturity": 4, "bond_price_pct": 100,
        "conversion_ratio": 10, "stock_price": 80, "risk_free_rate": 0.04, "credit_spread": 0.03,
    })
    down = next(s for s in res["scenarios"] if s["stock_move_pct"] == -0.5)
    assert down["modeled_value"] == pytest.approx(res["bond_floor"])
    up = next(s for s in res["scenarios"] if s["stock_move_pct"] == 0.25)
    assert up["modeled_value"] == pytest.approx(10 * 100)


def test_preferred_current_yield_yield_to_call_and_coverage():
    res = contracts.preferred({
        "price": 24, "annual_dividend": 1.5, "par_value": 25, "call_price": 25,
        "years_to_call": 5, "earnings_available_m": 120, "preferred_dividends_m": 80,
    })
    assert res["current_yield_pct"] == pytest.approx(1.5 / 24)
    assert res["yield_to_call_pct"] == pytest.approx((1.5 + (25 - 24) / 5) / ((25 + 24) / 2))
    assert res["dividend_coverage_x"] == pytest.approx(1.5)
    assert res["dividend_safety"] == "covered"
    assert res["call_flag"] == "trading at or below call price"
    assert res["missing_inputs"] == []


def test_preferred_missing_coverage_inputs_are_gaps():
    res = contracts.preferred({"price": 24, "annual_dividend": 1.5})
    assert res["dividend_coverage_x"] is None
    assert res["dividend_safety"] is None
    assert "earnings_available_m" in res["missing_inputs"]


# ------------------------------------------------------------------ covered call

def test_covered_call_yields_breakeven_and_called_away_return():
    res = contracts.covered_call({"stock_price": 100, "strike": 105, "premium": 2, "days_to_expiry": 30})
    assert res["premium_yield_pct"] == pytest.approx(0.02)
    assert res["annualised_yield_pct"] == pytest.approx(0.02 * 365 / 30)
    assert res["breakeven"] == pytest.approx(98)
    assert res["called_away_return_pct"] == pytest.approx(0.07)
    assert res["premium_source"] == "modeled"
    assert len(res["scenarios"]) == 7


def test_covered_call_without_premium_names_the_gap():
    res = contracts.covered_call({"stock_price": 100, "strike": 105, "days_to_expiry": 30})
    assert res["premium"] is None
    assert res["missing_inputs"] == ["premium"]


def test_covered_call_live_premium_is_labelled_live():
    res = contracts.covered_call({"stock_price": 100, "strike": 105},
                                 live={"premium": 2.05, "days_to_expiry": 28, "as_of": "2026-11-29T12:00:00+00:00"})
    assert res["premium_source"] == "live"
    assert res["as_of"] == "2026-11-29T12:00:00+00:00"
    assert res["days_to_expiry"] == 28


# -------------------------------------------------------- TIPS and I-bond real yield

def _tips_live(real: float | None, nominal: float | None) -> dict:
    return {
        "real": {t: {"value": real if t == 10 else 0.02, "as_of": "2026-11-25"} for t in markets.TIPS_TENORS},
        "nominal": {t: {"value": nominal if t == 10 else 0.04, "as_of": "2026-11-25"} for t in markets.TIPS_TENORS},
        "cpi_yoy": {"value": 0.031, "as_of": "2026-11-01"},
    }


def test_tips_breakeven_scenarios_and_ibond_composite():
    res = markets.tips_ibond({"tenor": 10, "ibond_fixed_rate": 0.009,
                              "ibond_semiannual_inflation": 0.01},
                             _tips_live(real=0.02, nominal=0.04))
    assert res["selected"]["breakeven_inflation_pct"] == pytest.approx(0.02)
    two = next(s for s in res["scenarios"] if s["inflation_pct"] == 0.02)
    assert two["tips_nominal_return_pct"] == pytest.approx(1.02 * 1.02 - 1)
    assert two["tips_minus_treasury_pct"] == pytest.approx(1.02 * 1.02 - 1 - 0.04)
    assert res["ibond"]["composite_pct"] == pytest.approx(0.009 + 0.02 + 0.009 * 0.01)
    assert res["missing_live"] == []


def test_tips_missing_live_values_are_gaps_and_named():
    res = markets.tips_ibond({"tenor": 10}, _tips_live(real=None, nominal=0.04))
    assert res["selected"]["real_yield_pct"] is None
    assert res["selected"]["breakeven_inflation_pct"] is None
    assert all(s["tips_nominal_return_pct"] is None for s in res["scenarios"])
    assert res["missing_live"] == ["DFII10"]
    assert res["ibond"] is None


def test_tips_rejects_unknown_tenor():
    with pytest.raises(InputError):
        markets.tips_ibond({"tenor": 12}, _tips_live(0.02, 0.04))


def test_fred_fixture_parses_and_cpi_year_over_year(monkeypatch):
    from showme.engine.functions import _fred_csv
    from showme.engine.functions.portfolio import altv_live

    frames = {sid: _fred_csv._parse_csv_frame(text) for sid, text in FIXTURE["fred_csv"].items()}

    async def fake_fetch(series_id, *, client=None, timeout=None, lookback_days=None):
        return frames.get(series_id)

    monkeypatch.setattr(_fred_csv, "fetch_fred_csv_series", fake_fetch)
    live = _run(altv_live.fetch_tips_live())
    assert live["real"][10]["value"] == pytest.approx(0.0196)
    assert live["real"][10]["as_of"] == "2026-11-25"
    assert live["nominal"][10]["value"] == pytest.approx(0.0417)
    # Thirteen monthly CPI points span 365 days, so the year-over-year change is last / first - 1.
    cpi = live["cpi_yoy"]
    assert cpi["as_of"] == "2026-11-01"
    assert cpi["value"] == pytest.approx(332.45 / 324.10 - 1.0, abs=1e-9)
    assert live["errors"] == []


def test_fred_outage_returns_named_gaps(monkeypatch):
    from showme.engine.functions import _fred_csv
    from showme.engine.functions.portfolio import altv_live

    async def down(*args, **kwargs):
        raise RuntimeError("fred unreachable")

    monkeypatch.setattr(_fred_csv, "fetch_fred_csv_series", down)
    live = _run(altv_live.fetch_tips_live())
    assert live["real"][10]["value"] is None
    assert "DFII10" in live["errors"] and "CPIAUCSL" in live["errors"]


# ------------------------------------------------------------- commodity basis

def test_contract_symbols_follow_listing_cycles():
    assert markets.contract_symbol("CL", 2026, 12) == "CLZ26.NYM"
    assert markets.contract_symbol("CL", 2027, 1) == "CLF27.NYM"
    assert markets.contract_symbol("GC", 2026, 12) == "GCZ26.CMX"
    assert markets.contract_symbol("GC", 2026, 12) is not None
    assert markets.contract_symbol("GC", 2026, 1) is None  # January is not a gold listing month here
    assert markets.contract_symbol("XX", 2026, 12) is None


def test_listed_months_after_the_as_of_date():
    months = markets.listed_months("CL", date(2026, 11, 29), 4)
    assert months == [(2026, 12), (2027, 1), (2027, 2), (2027, 3)]
    gold = markets.listed_months("GC", date(2026, 11, 29), 3)
    assert gold[0] == (2026, 12)


def test_commodity_contango_and_annualised_carry_from_fixture_quotes():
    quotes = {symbol: {"price": row["close"], "as_of": row["as_of"]}
              for symbol, row in FIXTURE["yahoo_closes"].items() if symbol != "CL=F"}
    quotes["spot"] = {"price": FIXTURE["yahoo_closes"]["CL=F"]["close"], "as_of": "2026-11-27"}
    res = markets.commodity_basis({"root": "CL", "contracts": 4}, quotes, as_of=date(2026, 11, 29))
    first = res["spreads"][0]
    assert first["from"] == "2026-12" and first["to"] == "2027-01"
    assert first["structure"] == "contango"
    assert first["basis_pct"] == pytest.approx(72.9 / 72.0 - 1)
    assert first["annualised_pct"] == pytest.approx((72.9 / 72.0) ** 12 - 1)
    assert res["spot_to_front_basis_pct"] == pytest.approx(72.0 / 72.4 - 1)


def test_commodity_missing_contract_is_not_interpolated():
    quotes = {"CLZ26.NYM": {"price": 70.0, "as_of": "2026-11-27"},
              "CLF27.NYM": {"price": None, "as_of": None},
              "CLG27.NYM": {"price": 68.0, "as_of": "2026-11-27"},
              "spot": {"price": 70.5, "as_of": "2026-11-27"}}
    res = markets.commodity_basis({"root": "CL", "contracts": 3}, quotes, as_of=date(2026, 11, 29))
    assert res["spreads"][0]["status"] == "not available"
    assert res["spreads"][0]["basis_pct"] is None
    assert res["spreads"][1]["status"] == "not available"


def test_commodity_backwardation_is_classified():
    quotes = {"CLZ26.NYM": {"price": 75.0}, "CLF27.NYM": {"price": 74.0}, "spot": {"price": 75.0}}
    res = markets.commodity_basis({"root": "CL", "contracts": 2}, quotes, as_of=date(2026, 11, 29))
    assert res["spreads"][0]["structure"] == "backwardation"
    assert res["spreads"][0]["basis_pct"] < 0


def test_commodity_rejects_unknown_root():
    with pytest.raises(InputError):
        markets.commodity_basis({"root": "ZZ"}, {}, as_of=date(2026, 11, 29))


# ------------------------------------------------------------ digital asset

def _btc_snapshot() -> dict:
    return FIXTURE["coingecko_bitcoin"]["snapshot"]


def _btc_chart() -> list[dict]:
    from showme.engine.data_sources.crypto.supply_history import parse_market_chart

    return parse_market_chart(FIXTURE["coingecko_bitcoin"]["market_chart_365d"])


def test_digital_asset_supply_metrics_from_fixture():
    res = markets.digital_asset({"coin_id": "bitcoin", "annual_issuance": 164250}, _btc_snapshot(),
                                _btc_chart(), now=NOW)
    assert res["max_supply_status"] == "set"
    assert res["supply_remaining_to_max_pct"] == pytest.approx(1_000_000 / 20_000_000)
    assert res["annual_issuance_pct"] == pytest.approx(164250 / 20_000_000)
    assert res["volume_to_market_cap_pct"] == pytest.approx(45e9 / 1.8e12)
    # Implied supply then = 1.2e12 / 60000 = 2e7; now = 1.8e12 / 90000 = 2e7, so the change is zero.
    assert res["supply_change_1y_pct"] == pytest.approx(0.0, abs=1e-12)


def test_digital_asset_max_supply_unset_is_labelled_not_zero():
    snap = json_copy(_btc_snapshot())
    snap["market_data"]["max_supply"] = None
    res = markets.digital_asset({"coin_id": "ethereum"}, snap, _btc_chart(), now=NOW)
    assert res["max_supply"] is None
    assert res["max_supply_status"] == "unset"
    assert res["supply_remaining_to_max_pct"] is None


def test_digital_asset_implied_price_after_supply_change():
    res = markets.digital_asset({"coin_id": "bitcoin", "supply_change": 0.05}, _btc_snapshot(), _btc_chart(), now=NOW)
    assert res["implied_price_after_supply_change"] == pytest.approx(1.8e12 / (20_000_000 * 1.05))


def test_digital_asset_rejects_ticker_style_ids():
    with pytest.raises(InputError):
        markets.digital_asset({"coin_id": "BTC"}, _btc_snapshot(), _btc_chart(), now=NOW)
    with pytest.raises(InputError):
        markets.digital_asset({"coin_id": "bitcoin usd"}, _btc_snapshot(), _btc_chart(), now=NOW)


def json_copy(value):
    return json.loads(json.dumps(value))


# -------------------------------------------------------- handler (mocked fetchers)

def test_unknown_analysis_is_input_error():
    res = _exec("nonsense")
    assert res.data["status"] == "input_error"


def test_tips_handler_live_source_and_provider_unavailable(monkeypatch):
    from showme.engine.functions.portfolio import altv_live

    def all_none():
        return {"real": {t: {"value": None, "as_of": None} for t in markets.TIPS_TENORS},
                "nominal": {t: {"value": None, "as_of": None} for t in markets.TIPS_TENORS},
                "cpi_yoy": {"value": None, "as_of": None}}

    async def ok_live():
        return {**_tips_live(0.0196, 0.0417), "source": "FRED fredgraph.csv (keyless)", "errors": []}

    monkeypatch.setattr(altv_live, "fetch_tips_live", ok_live)
    res = _exec("tips_ibond", {"tenor": 10})
    assert res.data["status"] == "ok"
    assert res.metadata["data_mode"] == "live"
    assert "FRED fredgraph.csv (keyless)" in res.sources

    async def down_live():
        return {**all_none(), "source": "FRED fredgraph.csv (keyless)",
                "errors": ["DFII10", "DGS10"]}

    monkeypatch.setattr(altv_live, "fetch_tips_live", down_live)
    down = _exec("tips_ibond", {"tenor": 10})
    assert down.data["status"] == "provider_unavailable"
    assert "DFII10" in down.data["live_missing"]
    assert "FRED" in down.data["reason"]
    assert down.metadata["live"] is False


def test_tips_partial_gap_on_selected_tenor_stays_ok_and_names_the_series(monkeypatch):
    from showme.engine.functions.portfolio import altv_live

    async def partial():
        return {**_tips_live(None, 0.04), "source": "FRED fredgraph.csv (keyless)",
                "errors": ["DFII10"]}

    monkeypatch.setattr(altv_live, "fetch_tips_live", partial)
    res = _exec("tips_ibond", {"tenor": 10})
    assert res.data["status"] == "ok"
    assert res.data["result"]["missing_live"] == ["DFII10"]
    assert res.data["result"]["selected"]["real_yield_pct"] is None


def test_commodity_handler_uses_fixture_quotes(monkeypatch):
    from showme.engine.functions.portfolio import altv as altv_mod
    from showme.engine.functions.portfolio import altv_live

    monkeypatch.setattr(altv_mod, "_now", lambda: NOW)

    quotes = {symbol: {"price": row["close"], "as_of": row["as_of"]}
              for symbol, row in FIXTURE["yahoo_closes"].items() if symbol != "CL=F"}
    quotes["spot"] = {"price": FIXTURE["yahoo_closes"]["CL=F"]["close"], "as_of": "2026-11-27"}

    async def fake_quotes(root, as_of, count):
        return {"source": "Yahoo Finance (yfinance, keyless)", "quotes": quotes, "errors": []}

    monkeypatch.setattr(altv_live, "fetch_commodity_quotes", fake_quotes)
    res = _exec("commodity_basis", {"root": "CL", "contracts": 4})
    assert res.data["status"] == "ok"
    assert res.data["result"]["spreads"][0]["structure"] == "contango"
    assert "Yahoo Finance (yfinance, keyless)" in res.sources


def test_commodity_handler_all_quotes_missing_is_provider_unavailable(monkeypatch):
    from showme.engine.functions.portfolio import altv as altv_mod
    from showme.engine.functions.portfolio import altv_live

    monkeypatch.setattr(altv_mod, "_now", lambda: NOW)

    async def empty(root, as_of, count):
        return {"source": "Yahoo Finance (yfinance, keyless)", "quotes": {}, "errors": ["CL=F"]}

    monkeypatch.setattr(altv_live, "fetch_commodity_quotes", empty)
    res = _exec("commodity_basis", {"root": "CL"})
    assert res.data["status"] == "provider_unavailable"


def test_digital_asset_handler_not_found_is_input_error(monkeypatch):
    from showme.engine.functions.portfolio import altv_live

    async def missing(coin_id, *, client=None):
        return {"source": "CoinGecko public API (keyless)", "snapshot": None, "chart": None,
                "errors": [], "not_found": True}

    monkeypatch.setattr(altv_live, "fetch_coin_supply", missing)
    res = _exec("digital_asset", {"coin_id": "btc"})
    assert res.data["status"] == "input_error"
    assert "btc" in res.data["reason"]


def test_digital_asset_handler_rejects_bad_id_before_fetching(monkeypatch):
    from showme.engine.functions.portfolio import altv_live

    called = []

    async def should_not_run(coin_id, *, client=None):
        called.append(coin_id)
        return {}

    monkeypatch.setattr(altv_live, "fetch_coin_supply", should_not_run)
    res = _exec("digital_asset", {"coin_id": "BTC"})
    assert res.data["status"] == "input_error"
    assert called == []


def test_digital_asset_handler_with_fixture_snapshot(monkeypatch):
    from showme.engine.functions.portfolio import altv as altv_mod
    from showme.engine.functions.portfolio import altv_live

    monkeypatch.setattr(altv_mod, "_now", lambda: NOW)

    async def coin(coin_id, *, client=None):
        return {"source": "CoinGecko public API (keyless)", "snapshot": _btc_snapshot(),
                "chart": _btc_chart(), "errors": [], "fetched_at": NOW.isoformat()}

    monkeypatch.setattr(altv_live, "fetch_coin_supply", coin)
    res = _exec("digital_asset", {"coin_id": "bitcoin", "annual_issuance": 164250})
    assert res.data["status"] == "ok"
    assert res.data["result"]["volume_to_market_cap_pct"] == pytest.approx(45e9 / 1.8e12)
    assert "CoinGecko public API (keyless)" in res.sources


def test_covered_call_handler_user_premium_is_modeled(monkeypatch):
    res = _exec("covered_call", {"stock_price": 100, "strike": 105, "premium": 2, "days_to_expiry": 30,
                                 "underlier": "ABC"})
    assert res.data["status"] == "ok"
    assert res.data["result"]["premium_source"] == "modeled"
    assert res.metadata["live"] is False


def test_covered_call_handler_live_row_exact_strike(monkeypatch):
    import showme.engine.functions.derivative.omon as omon

    def fake_chain(underlier, expiry):
        chain = json.loads(json.dumps(FIXTURE["omon_chain_cl_like"]))
        return chain

    monkeypatch.setattr(omon, "_fetch_chain_sync", fake_chain)
    res = _exec("covered_call", {"underlier": "abc", "strike": 105, "expiry": "2026-12-18"})
    result = res.data["result"]
    assert result["premium_source"] == "live"
    assert result["premium"] == pytest.approx((1.9 + 2.1) / 2)
    assert result["stock_price"] == pytest.approx(100.0)
    assert result["stock_source"] == "live"
    assert res.metadata["live"] is True


def test_covered_call_handler_no_exact_strike_leaves_premium_missing(monkeypatch):
    import showme.engine.functions.derivative.omon as omon

    monkeypatch.setattr(omon, "_fetch_chain_sync",
                        lambda u, e: json.loads(json.dumps(FIXTURE["omon_chain_cl_like"])))
    res = _exec("covered_call", {"underlier": "ABC", "strike": 102.5, "expiry": "2026-12-18"})
    assert res.data["status"] == "ok"
    assert res.data["result"]["premium"] is None
    assert "no listed call at strike" in res.data["result"]["live_note"]
    # The spot came from the chain, so the result is live, but the premium stays a gap.
    assert res.data["result"]["stock_source"] == "live"
    assert res.metadata["live"] is True


def test_annuity_and_convertible_handlers_run_without_network():
    res = _exec("annuity", _annuity_base("fixed", crediting_rate=0.04, inflation_rate=0.02))
    assert res.data["status"] == "ok"
    assert res.metadata["data_mode"] == "modeled"
    conv = _exec("convertible", {"face_value": 1000, "coupon_rate": 0.05, "years_to_maturity": 5,
                                 "bond_price_pct": 98, "conversion_ratio": 20, "stock_price": 40,
                                 "risk_free_rate": 0.04, "credit_spread": 0.01})
    assert conv.data["status"] == "ok"
    pref = _exec("preferred", {"price": 24, "annual_dividend": 1.5})
    assert pref.data["status"] == "ok"
    assert pref.data["result"]["current_yield_pct"] == pytest.approx(1.5 / 24)


def test_unknown_inputs_keep_input_error_contract():
    res = _exec("annuity", {"annuity_type": "fixed"})
    assert res.data["status"] == "input_error"
    assert res.data["reason"]


def test_gaps_render_as_none_not_zero_in_covered_call():
    res = contracts.covered_call({"stock_price": 100, "strike": 105})
    assert res["premium"] is None
    assert "annualised_yield_pct" not in res or res["annualised_yield_pct"] is None


# ----------------------------------------------------------- review fixes (rsxtra)


def test_annuity_deep_loss_with_fractional_accumulation_stays_real():
    # Net factor 1 - 0.5 - 0.6 is negative; a fractional power of it used to return a complex number.
    payload = _annuity_base("variable", gross_return=-0.5, mortality_expense_pct=0.2,
                            rider_charge_pct=0.2, subaccount_expense_pct=0.2, current_age=60.5)
    res = contracts.annuity(payload)
    assert isinstance(res["account_at_annuitisation"], float)
    assert res["account_at_annuitisation"] >= 0.0


def test_commodity_negative_price_is_not_a_usable_ratio():
    as_of = date(2026, 11, 29)
    months = markets.listed_months("CL", as_of, 3)
    syms = [markets.contract_symbol("CL", y, m) for y, m in months]
    quotes = {
        syms[0]: {"price": -3.5, "as_of": "2026-11-27"},
        syms[1]: {"price": 60.0, "as_of": "2026-11-27"},
        syms[2]: {"price": 61.0, "as_of": "2026-11-27"},
        "spot": {"price": 60.0, "as_of": "2026-11-27"},
    }
    res = markets.commodity_basis({"root": "CL", "contracts": 3}, quotes, as_of=as_of)
    first = res["spreads"][0]
    assert first["status"] == "not available"
    assert first["annualised_pct"] is None
    assert res["spot_to_front_basis_pct"] is None
    assert res["spreads"][1]["status"] == "ok"


def test_covered_call_expiry_not_listed_never_uses_the_first_expiry(monkeypatch):
    import showme.engine.functions.derivative.omon as omon

    def other_expiry(underlier, expiry):
        chain = json.loads(json.dumps(FIXTURE["omon_chain_cl_like"]))
        chain["expiry"] = "2027-01-15"
        return chain

    monkeypatch.setattr(omon, "_fetch_chain_sync", other_expiry)
    res = _exec("covered_call", {"underlier": "ABC", "strike": 105, "expiry": "2026-12-18"})
    assert res.data["status"] == "ok"
    assert res.data["result"]["premium"] is None
    assert "not used" in res.data["result"]["live_note"]
    # The chain's spot is still live data for the stock price, so the result is live.
    assert res.data["result"]["stock_source"] == "live"


def test_covered_call_chain_outage_is_provider_unavailable(monkeypatch):
    import showme.engine.functions.derivative.omon as omon

    def down(underlier, expiry):
        raise RuntimeError("upstream 503")

    monkeypatch.setattr(omon, "_fetch_chain_sync", down)
    res = _exec("covered_call", {"underlier": "ABC", "strike": 105, "expiry": "2026-12-18"})
    assert res.data["status"] == "provider_unavailable"
    assert "option chain unavailable" in res.data["live_missing"][0]
    assert res.data["reason"]


def test_digital_asset_as_of_is_the_provider_timestamp_when_given():
    snap = dict(_btc_snapshot())
    snap["last_updated"] = "2026-11-29T11:45:00.000Z"
    res = markets.digital_asset({"coin_id": "bitcoin"}, snap, _btc_chart(), now=NOW)
    assert res["as_of"] == "2026-11-29T11:45:00.000Z"
    assert res["as_of_source"] == "CoinGecko last_updated"


def test_digital_asset_as_of_falls_back_to_request_time_without_provider_stamp():
    snap = dict(_btc_snapshot())
    snap.pop("last_updated", None)
    res = markets.digital_asset({"coin_id": "bitcoin"}, snap, _btc_chart(), now=NOW)
    assert res["as_of_source"] == "request time"
