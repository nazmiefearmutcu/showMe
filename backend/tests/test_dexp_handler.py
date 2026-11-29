"""DEXP handler contract: modes, named states, gaps, cards and provenance.

Routed offline through the same MockTransport seam as test_dexp_providers.py.
"""

from __future__ import annotations

import asyncio
import json
from datetime import date
from pathlib import Path

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import common
from showme.engine.functions.macro.dexp import _cards, window_start

FIX = Path(__file__).parent / "fixtures" / "dexp"


def _fx(name: str) -> bytes:
    return (FIX / name).read_bytes()


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    for env in ("FRED_API_KEY", "BLS_API_KEY", "EIA_API_KEY"):
        monkeypatch.delenv(env, raising=False)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _route(monkeypatch, responder) -> None:
    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(responder))


def _dexp():
    return FunctionRegistry.get("DEXP")()


def _execute(**params):
    return asyncio.run(_dexp().execute(None, **params))


def _fred_csv(request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, content=_fx("fred_fredgraph.csv"), headers={"content-type": "text/csv"})


# ---------------------------------------------------------------- modes


def test_presets_mode_lists_grouped_series_without_network(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("presets must not touch the network"))
    result = _execute(mode="presets")
    presets = result.data["presets"]
    assert result.data["status"] == "ok"
    assert len(presets) >= 20
    assert {"ECB", "World Bank", "Eurostat", "BLS", "FRED", "EIA"} <= {item["group"] for item in presets}
    assert all(item["provider"] for item in presets)


def test_providers_mode_reports_key_state_and_next_action(monkeypatch):
    monkeypatch.setenv("EIA_API_KEY", "eia-secret-value")
    monkeypatch.setenv("WTO_API_KEY", "wto-secret-value")
    result = _execute(mode="providers")
    rows = {row["code"]: row for row in result.data["providers"]}
    assert rows["eia"]["key_present"] is True
    assert rows["wto"]["key_present"] is True
    assert rows["fred"]["key_present"] is False
    assert "eia-secret-value" not in json.dumps(result.to_dict())
    assert "wto-secret-value" not in json.dumps(result.to_dict())
    # Only required keys produce a next action; EIA and WTO keys are present, so none is listed.
    assert result.data["next_actions"] == []


def test_providers_mode_names_wto_key_when_unset(monkeypatch):
    monkeypatch.setenv("EIA_API_KEY", "eia-secret-value")
    monkeypatch.delenv("WTO_API_KEY", raising=False)
    result = _execute(mode="providers")
    assert "Set WTO_API_KEY to enable this source." in result.data["next_actions"]


def test_unknown_mode_is_an_input_error():
    result = _execute(mode="teleport")
    assert result.data["status"] == "input_error"
    assert result.data["data_state"] == "input_error"


# ---------------------------------------------------------------- fetch


def test_fetch_preset_resolves_provider_and_returns_normalised_series(monkeypatch):
    _route(monkeypatch, _fred_csv)
    result = _execute(mode="fetch", preset="fred-dgs10", date_range="MAX")
    data = result.data
    assert data["status"] == "ok"
    assert data["provider"] == "fred"
    assert data["series"]["title"] == "10-year Treasury constant maturity"
    assert data["series"]["unit"] == "%"
    assert set(data["series"]) == {"id", "title", "unit", "frequency", "source", "observations"}
    assert data["as_of"] == "2024-01-04"
    assert result.sources and "FRED" in result.sources[0]


def test_gaps_stay_null_and_are_never_zero(monkeypatch):
    _route(monkeypatch, _fred_csv)
    result = _execute(provider="fred", series_id="DGS10", date_range="MAX")
    values = [item["value"] for item in result.data["series"]["observations"]]
    assert values == [3.95, None, 3.98]
    assert 0.0 not in values


def test_cards_give_latest_change_and_year_earlier_or_null(monkeypatch):
    _route(monkeypatch, _fred_csv)
    result = _execute(provider="fred", series_id="DGS10", date_range="MAX")
    cards = {card["key"]: card for card in result.data["cards"]}
    assert cards["latest"]["value"] == 3.98
    assert cards["latest"]["as_of"] == "2024-01-04"
    assert cards["change"]["value"] == pytest.approx(0.03)
    assert cards["yoy"]["value"] is None, "no observation a year earlier, so no change is invented"


def test_window_before_the_data_is_an_empty_state_not_zeros(monkeypatch):
    _route(monkeypatch, _fred_csv)
    result = _execute(provider="fred", series_id="DGS10", date_range="1Y")
    assert result.data["status"] == "empty"
    assert result.data["series"] is None


def test_key_missing_for_eia_is_named_and_carries_no_value(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("no key means no request"))
    result = _execute(provider="eia", series_id="RNGWHHD")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["data_state"] == "key_missing"
    assert result.data["series"] is None
    assert result.data["rows"] == []
    assert any("EIA_API_KEY" in action for action in result.data["next_actions"])


def test_rate_limit_is_named_for_bls(monkeypatch):
    message = {"status": "REQUEST_NOT_PROCESSED", "message": ["daily threshold reached"], "Results": {}}
    _route(monkeypatch, lambda request: httpx.Response(200, json=message))
    result = _execute(provider="bls", series_id="LNS14000000")
    assert result.data["data_state"] == "rate_limited"
    assert result.data["series"] is None


def test_unknown_preset_is_an_input_error():
    result = _execute(preset="no-such-preset")
    assert result.data["status"] == "input_error"


def test_missing_series_id_is_an_input_error():
    result = _execute(provider="fred")
    assert result.data["status"] == "input_error"
    assert "series id" in result.data["reason"]


def test_unknown_provider_is_an_input_error():
    result = _execute(provider="mystery", series_id="X")
    assert result.data["status"] == "input_error"


def test_bad_date_range_is_an_input_error_and_no_window_is_guessed(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("bad input must not call a provider"))
    result = _execute(provider="fred", series_id="DGS10", date_range="7 weeks")
    assert result.data["status"] == "input_error"


def test_country_override_applies_to_worldbank_preset(monkeypatch):
    seen = []

    def responder(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        return httpx.Response(200, content=_fx("worldbank_indicator.json"),
                              headers={"content-type": "application/json"})

    _route(monkeypatch, responder)
    result = _execute(preset="wb-gdp-usd", country="DEU", date_range="MAX")
    assert result.data["status"] == "ok"
    assert seen and "/country/DEU/indicator/NY.GDP.MKTP.CD" in seen[0]


# ---------------------------------------------------------------- search and datasets


def test_search_needs_two_characters():
    result = _execute(mode="search", query="g")
    assert result.data["status"] == "input_error"


def test_search_fred_without_key_falls_back_and_says_so(monkeypatch):
    _route(monkeypatch, lambda request: httpx.Response(200, content=_fx("dbnomics_search.json"),
                                                     headers={"content-type": "application/json"}))
    result = _execute(mode="search", provider="fred", query="gdp")
    assert result.data["status"] == "ok"
    assert result.data["count"] == 2
    assert any("FRED_API_KEY" in warning for warning in result.warnings)


def test_search_without_text_search_says_what_to_use_instead(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("no request expected"))
    result = _execute(mode="search", provider="ons", query="gdp")
    assert result.data["status"] == "input_error"
    assert any("DBnomics" in action for action in result.data["next_actions"])


def test_datasets_mode_lists_dbnomics_providers_first(monkeypatch):
    payload = {"providers": {"docs": [{"code": "IMF", "name": "International Monetary Fund"}]}}
    _route(monkeypatch, lambda request: httpx.Response(200, json=payload))
    result = _execute(mode="datasets")
    assert result.data["level"] == "providers"
    assert result.data["rows"] == [{"code": "IMF", "name": "International Monetary Fund"}]


def test_datasets_mode_lists_series_of_a_dataset(monkeypatch):
    payload = {"series": {"docs": [{"code": "M.U2.Y", "series_name": "M3 growth", "frequency": "monthly"}]}}
    _route(monkeypatch, lambda request: httpx.Response(200, json=payload))
    result = _execute(mode="datasets", dbn_provider="ECB", dbn_dataset="ILM")
    assert result.data["level"] == "series"
    assert result.data["rows"][0]["id"] == "ECB/ILM/M.U2.Y"


# ---------------------------------------------------------------- helpers


def test_window_start_understands_only_listed_windows():
    today = date(2026, 11, 29)
    assert window_start("5Y", today) == "2021-11-29"
    assert window_start("MAX", today) is None
    assert window_start(None, today) == "2016-11-29"
    with pytest.raises(ValueError):
        window_start("6M", today)


def test_window_start_handles_leap_day():
    assert window_start("1Y", date(2024, 2, 29)) == "2023-02-28"


def test_cards_helper_on_empty_and_single_points():
    assert _cards([{"date": "2024-01-01", "value": None}], "%")[0]["value"] is None
    single = _cards([{"date": "2024-01-01", "value": 2.0}], "%")
    assert single[0]["value"] == 2.0
    assert single[1]["value"] is None
