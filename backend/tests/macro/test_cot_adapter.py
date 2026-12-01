"""COT adapter — Socrata client, disk cache and the Friday expiry rule (network mocked)."""

from __future__ import annotations

import asyncio
import datetime as dt
import json
from typing import Any

import httpx
import pytest

from showme.engine.data_sources.macro import cftc_cot_adapter as adapter_mod
from showme.engine.data_sources.macro.cftc_cot_adapter import (
    BASE_URL,
    REPORT_DATASETS,
    CftcCotAdapter,
    CotProviderError,
    is_contract_code,
    next_expiry,
    sanitize_search_text,
)


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    yield


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _rows_payload() -> list[dict[str, Any]]:
    return [
        {
            "report_date_as_yyyy_mm_dd": "2026-11-17T00:00:00.000",
            "cftc_contract_market_code": "088691",
            "market_and_exchange_names": "GOLD - COMMODITY EXCHANGE INC.",
            "open_interest_all": "400000",
        }
    ]


def test_datasets_match_the_cftc_socrata_ids() -> None:
    assert REPORT_DATASETS == {
        "legacy": "6dca-aqww",
        "disaggregated": "72hh-3qpy",
        "tff": "gpe5-46if",
    }
    assert BASE_URL.startswith("https://publicreporting.cftc.gov/resource/")


def test_expiry_is_the_next_friday_after_release_for_a_midweek_write() -> None:
    monday = dt.datetime(2026, 11, 23, 10, 0, tzinfo=dt.UTC)
    expiry = dt.datetime.fromtimestamp(next_expiry(monday), tz=dt.UTC)
    assert expiry == dt.datetime(2026, 11, 27, 21, 0, tzinfo=dt.UTC)


def test_expiry_rolls_over_after_the_friday_release() -> None:
    friday_late = dt.datetime(2026, 11, 27, 22, 0, tzinfo=dt.UTC)
    expiry = dt.datetime.fromtimestamp(next_expiry(friday_late), tz=dt.UTC)
    assert expiry == dt.datetime(2026, 12, 4, 21, 0, tzinfo=dt.UTC)


def test_expiry_before_friday_release_is_that_friday() -> None:
    friday_early = dt.datetime(2026, 11, 27, 9, 0, tzinfo=dt.UTC)
    expiry = dt.datetime.fromtimestamp(next_expiry(friday_early), tz=dt.UTC)
    assert expiry == dt.datetime(2026, 11, 27, 21, 0, tzinfo=dt.UTC)


def test_search_text_is_reduced_to_safe_characters() -> None:
    assert sanitize_search_text("gold' OR '1'='1") == "GOLD OR 11"
    assert sanitize_search_text("  e-mini s&p 500 ") == "E-MINI S&P 500"
    assert len(sanitize_search_text("x" * 200)) == 40


def test_contract_code_shape() -> None:
    assert is_contract_code("088691")
    assert is_contract_code("13874A")
    assert is_contract_code("1170E1")
    assert not is_contract_code("")
    assert not is_contract_code("GOLD!")
    assert not is_contract_code("12")


def test_market_history_query_is_keyless_and_uses_the_dataset() -> None:
    seen: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["params"] = dict(request.url.params)
        seen["ua"] = request.headers.get("user-agent", "")
        return httpx.Response(200, json=_rows_payload())

    adapter = CftcCotAdapter(http_client=_client(handler), use_disk_cache=False)
    rows, state = asyncio.run(adapter.market_history("disaggregated", "088691", 10))
    assert state == "fresh"
    assert rows[0]["cftc_contract_market_code"] == "088691"
    assert "72hh-3qpy" in seen["url"]
    assert seen["params"]["$where"] == "cftc_contract_market_code = '088691'"
    assert seen["params"]["$limit"] == "10"
    assert "key" not in " ".join(seen["params"].keys()).lower()
    assert seen["ua"].startswith("showMe")


def test_search_uses_distinct_select_and_a_sanitised_like() -> None:
    seen: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["params"] = dict(request.url.params)
        return httpx.Response(200, json=[])

    adapter = CftcCotAdapter(http_client=_client(handler), use_disk_cache=False)
    rows, _ = asyncio.run(adapter.search_markets("legacy", "gold' --"))
    assert rows == []
    assert "distinct" in seen["params"]["$select"]
    assert seen["params"]["$where"] == "upper(market_and_exchange_names) like '%GOLD --%'"


def test_invalid_contract_code_is_refused_before_any_request() -> None:
    adapter = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(500)), use_disk_cache=False)
    with pytest.raises(ValueError):
        asyncio.run(adapter.market_history("legacy", "GOLD'; drop", 5))


def test_unknown_report_type_is_refused() -> None:
    adapter = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(500)), use_disk_cache=False)
    with pytest.raises(ValueError):
        asyncio.run(adapter.market_history("weekly", "088691", 5))


def test_fresh_answer_is_cached_and_the_second_call_makes_no_request() -> None:
    calls: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(1)
        return httpx.Response(200, json=_rows_payload())

    adapter = CftcCotAdapter(http_client=_client(handler))
    first, state1 = asyncio.run(adapter.market_history("legacy", "088691", 5))
    second, state2 = asyncio.run(adapter.market_history("legacy", "088691", 5))
    assert state1 == "fresh"
    assert state2 == "cached"
    assert first == second
    assert len(calls) == 1


def test_http_failure_without_cache_raises_provider_error() -> None:
    adapter = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(503)))
    with pytest.raises(CotProviderError):
        asyncio.run(adapter.market_history("legacy", "088691", 5))


def test_socrata_error_payload_is_a_provider_error() -> None:
    adapter = CftcCotAdapter(
        http_client=_client(lambda r: httpx.Response(200, json={"error": True, "message": "bad query"})),
        use_disk_cache=False,
    )
    with pytest.raises(CotProviderError, match="bad query"):
        asyncio.run(adapter.market_history("legacy", "088691", 5))


def test_non_list_payload_is_a_provider_error() -> None:
    adapter = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(200, text="<html>")), use_disk_cache=False)
    with pytest.raises(CotProviderError):
        asyncio.run(adapter.market_history("legacy", "088691", 5))


def test_expired_cache_is_served_as_stale_when_the_api_is_down() -> None:
    # A write made with a clock in 2020 expires immediately, so the next call must refetch.
    old_clock = lambda: dt.datetime(2020, 1, 8, 12, 0, tzinfo=dt.UTC)  # noqa: E731
    ok = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(200, json=_rows_payload())), clock=old_clock)
    asyncio.run(ok.market_history("legacy", "088691", 5))

    down = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(500)))
    rows, state = asyncio.run(down.market_history("legacy", "088691", 5))
    assert state == "stale"
    assert rows[0]["report_date_as_yyyy_mm_dd"] == "2026-11-17T00:00:00.000"


def test_cache_file_is_written_under_the_app_home(tmp_path) -> None:
    adapter = CftcCotAdapter(http_client=_client(lambda r: httpx.Response(200, json=_rows_payload())))
    asyncio.run(adapter.market_history("tff", "099741", 5))
    files = list((tmp_path / "home" / "cache").glob("cot_*.json"))
    assert len(files) == 1
    stored = json.loads(files[0].read_text(encoding="utf-8"))
    assert stored["rows"][0]["cftc_contract_market_code"] == "088691"
    assert stored["expires"] > 0


def test_adapter_module_exports_expected_names() -> None:
    assert set(adapter_mod.__all__) >= {"CftcCotAdapter", "CotProviderError", "next_expiry"}
