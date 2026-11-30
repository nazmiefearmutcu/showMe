"""AKSH China and Hong Kong endpoint browser: catalogue, validation, parsers, provider states.

Answers are recorded fixtures under tests/fixtures/macro_w3/cn (captured live from Eastmoney and Sina).
No test reaches the network: the HTTP layer is replaced with httpx.MockTransport or a fake fetch.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import cn_endpoint_adapter as cn
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.data_sources.macro import nbs_release_calendar as nbs
from showme.engine.functions.macro.aksh import AKSHFunction

FIX = Path(__file__).parent / "fixtures" / "macro_w3" / "cn"


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path / "cache")


def _json(name: str) -> Any:
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def _gbk(name: str) -> str:
    return (FIX / name).read_bytes().decode("gbk", errors="replace")


def _run(**params: Any) -> dict[str, Any]:
    return asyncio.run(AKSHFunction().execute(**params)).data


def _no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    async def boom(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("network must not be called in this test")

    monkeypatch.setattr(cn, "_fetch", boom)


def _fake_fetch(monkeypatch: pytest.MonkeyPatch, answer: Any, error: str | None = None) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []

    async def fake(endpoint: cn.Endpoint, query: dict[str, Any], headers: dict[str, str]) -> tuple[Any, str | None]:
        calls.append({"id": endpoint.id, "query": dict(query), "headers": dict(headers)})
        return (None, error) if error else (answer, None)

    monkeypatch.setattr(cn, "_fetch", fake)
    return calls


# ── registration and catalogue ──────────────────────────────────────────


def test_aksh_is_registered_with_a_description() -> None:
    assert FunctionRegistry.get("AKSH") is AKSHFunction
    assert AKSHFunction.description


def test_catalogue_has_twenty_unique_endpoints_with_known_parsers() -> None:
    ids = [e.id for e in cn.ENDPOINTS]
    assert len(ids) == 21
    assert len(set(ids)) == 21
    known = {"em_kline", "em_quote", "em_clist", "em_kamt", "em_report", "sina_kline", "sina_quote"}
    assert {e.parser for e in cn.ENDPOINTS} <= known
    assert {e.provider for e in cn.ENDPOINTS} == {"Eastmoney", "Sina"}


def test_empty_endpoint_returns_the_catalogue_without_any_request(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_network(monkeypatch)
    data = _run(endpoint="")
    assert data["status"] == "ok"
    assert len(data["catalogue"]) == 21
    assert data["rows"] == []
    assert data["request"] is None
    first = data["catalogue"][0]
    assert {"id", "provider", "title", "columns", "params"} <= set(first)


def test_unknown_endpoint_is_an_input_error_without_a_request(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_network(monkeypatch)
    data = _run(endpoint="akshare_anything")
    assert data["status"] == "input_error"
    assert "Unknown endpoint" in data["reason"]


# ── parameter validation and request building ───────────────────────────


@pytest.mark.parametrize(
    ("params", "message"),
    [
        ({"start": "2026-1-1"}, "must be YYYY-MM-DD"),
        ({"start": "2026-13-01"}, "not a real date"),
        ({"start": "2026-02-30"}, "not a real date"),
        ({"secid": "abc"}, "Market code must look like"),
        ({"count": 500}, "at most 100"),
        ({"count": "many"}, "whole number"),
    ],
)
def test_bad_parameters_are_input_errors_and_send_nothing(
    monkeypatch: pytest.MonkeyPatch, params: dict[str, Any], message: str
) -> None:
    _no_network(monkeypatch)
    endpoint = {"count": "em_clist_cn_gainers", "symbol": "sina_kline_cn_daily"}.get(next(iter(params)), "em_kline_daily")
    data = _run(endpoint=endpoint, **params)
    assert data["status"] == "input_error"
    assert message in data["reason"]


def test_kline_request_maps_dates_to_yyyymmdd_and_the_period_code() -> None:
    daily = cn.ENDPOINTS_BY_ID["em_kline_daily"]
    query, headers = cn.build_request(daily, {"secid": "116.00700", "start": "2026-01-02", "end": "2026-02-03"})
    assert query["secid"] == "116.00700"
    assert query["beg"] == "20260102"
    assert query["end"] == "20260203"
    assert query["klt"] == 101
    assert "User-Agent" in headers
    weekly, _ = cn.build_request(cn.ENDPOINTS_BY_ID["em_kline_weekly"], {"secid": "1.000001"})
    monthly, _ = cn.build_request(cn.ENDPOINTS_BY_ID["em_kline_monthly"], {"secid": "1.000001"})
    assert (weekly["klt"], monthly["klt"]) == (102, 103)


def test_empty_dates_use_the_documented_defaults() -> None:
    query, _ = cn.build_request(cn.ENDPOINTS_BY_ID["em_kline_daily"], {})
    assert len(query["beg"]) == 8 and len(query["end"]) == 8
    assert query["beg"] < query["end"]


def test_sina_requests_send_the_referer_and_the_symbol_as_the_list() -> None:
    query, headers = cn.build_request(cn.ENDPOINTS_BY_ID["sina_quote_us"], {"symbol": "gb_msft"})
    assert query == {"list": "gb_msft"}
    assert headers["Referer"] == "https://finance.sina.com.cn"


def test_every_catalogued_parameter_maps_to_a_provider_query_key() -> None:
    for endpoint in cn.ENDPOINTS:
        for spec in endpoint.params:
            assert spec.query, endpoint.id
            assert spec.kind in ("text", "date", "int"), endpoint.id


# ── parsers on recorded answers ─────────────────────────────────────────


def test_kline_parser_reads_the_recorded_index_bars() -> None:
    rows, as_of, reason = cn.parse_kline(_json("em_kline_daily_index.json"))
    assert reason is None
    assert rows, "the recorded answer carries bars"
    assert set(rows[0]) == {"date", "open", "close", "high", "low", "volume", "amount"}
    dates = [r["date"] for r in rows]
    assert dates == sorted(dates)
    assert as_of == dates[-1]


def test_weekly_kline_parser_keeps_gaps_as_null_not_zero() -> None:
    rows, as_of, _ = cn.parse_kline(_json("em_kline_weekly_index.json"))
    assert rows
    assert all(isinstance(r["close"], float) or r["close"] is None for r in rows)
    assert as_of == rows[-1]["date"]


def test_quote_scales_integer_prices_by_the_published_decimals() -> None:
    rows, _, reason = cn.parse_quote(_json("em_quote_index.json"))
    assert reason is None
    row = rows[0]
    assert row["code"] == "000001"
    assert row["name"] == "上证指数"
    assert row["price"] == pytest.approx(3606.49)
    assert row["prev_close"] == pytest.approx(3476.88)
    assert row["change_pct"] == pytest.approx(3.73)


def test_quote_with_no_data_is_reported_not_invented() -> None:
    rows, _, reason = cn.parse_quote({"rc": 102, "data": None, "message": "no such code"})
    assert rows == []
    assert reason and "no such code" in reason


def test_clist_parser_reads_hong_kong_rankings() -> None:
    rows, _, _ = cn.parse_clist(_json("em_clist_hk.json"))
    assert len(rows) == 5
    assert all(r["code"] and isinstance(r["code"], str) for r in rows)
    assert rows[0]["price"] == pytest.approx(187.9)


def test_clist_parser_reads_shanghai_index_list() -> None:
    rows, _, _ = cn.parse_clist(_json("em_clist_cn_indices.json"))
    assert rows[0]["name"] == "380信息"
    assert rows[0]["price"] == pytest.approx(9858.53)
    assert rows[0]["change_pct"] == pytest.approx(14.57)


def test_northbound_flow_keeps_each_channel_and_its_amounts() -> None:
    rows, latest, _ = cn.parse_kamt(_json("em_northbound_flow.json"))
    channels = {r["channel"]: r for r in rows}
    assert set(channels) == {"hk2sh", "sh2hk", "hk2sz", "sz2hk"}
    assert channels["sh2hk"]["net_in"] == 4200000
    assert latest == "2026-11-27"


def test_report_parser_keeps_catalogue_columns_and_trims_dates() -> None:
    endpoint = cn.ENDPOINTS_BY_ID["em_rpt_cn_gdp"]
    rows, as_of, _ = cn.parse_report(_json("em_rpt_gdp.json"), endpoint.columns)
    assert rows
    assert set(rows[0]) == {c.key for c in endpoint.columns}
    assert len(rows[0]["REPORT_DATE"]) == 10
    assert as_of == rows[0]["REPORT_DATE"]


def test_report_parser_for_cpi_reads_national_year_on_year() -> None:
    endpoint = cn.ENDPOINTS_BY_ID["em_rpt_cn_cpi"]
    rows, _, _ = cn.parse_report(_json("em_rpt_cpi.json"), endpoint.columns)
    assert len(rows) == 3
    assert isinstance(rows[0]["NATIONAL_SAME"], (int, float))


def test_provider_message_is_surfaced_when_a_report_is_not_configured() -> None:
    endpoint = cn.ENDPOINTS_BY_ID["em_rpt_cn_m2"]
    rows, _, reason = cn.parse_report(
        {"success": False, "message": "报表配置不存在,RPT_X", "code": 9501}, endpoint.columns
    )
    assert rows == []
    assert reason is not None and reason.startswith("Provider message:")


def test_sina_kline_parser_reads_recorded_daily_and_sixty_minute_bars() -> None:
    daily, as_of, _ = cn.parse_sina_kline(_json("sina_kline_cn_daily.json"))
    assert daily and isinstance(daily[0]["close"], float)
    assert as_of == daily[-1]["day"]
    hourly, _, _ = cn.parse_sina_kline(_json("sina_kline_cn_60m.json"))
    assert hourly and " " in hourly[0]["day"]


def test_sina_china_quote_line_is_labelled_at_documented_positions() -> None:
    rows, as_of, reason = cn.parse_sina_quote(_gbk("sina_quote_cn.txt"))
    assert reason is None
    by_symbol = {r["symbol"]: r for r in rows}
    sh = by_symbol["sh000001"]
    assert sh["name"] == "上证指数"
    assert sh["price"] == pytest.approx(3606.4868)
    assert sh["date"] == "2026-11-27"
    assert sh["time"] == "15:35:57"
    assert as_of == "2026-11-27"


def test_sina_us_quote_is_labelled_for_price_change_and_time() -> None:
    rows, _, _ = cn.parse_sina_quote(_gbk("sina_quote_us.txt"))
    aapl = rows[0]
    assert aapl["name"] == "苹果"
    assert aapl["price"] == pytest.approx(358.54)
    assert aapl["change_pct"] == pytest.approx(0.83)
    assert aapl["time"] == "2026-11-28 09:16:12"


def test_sina_hong_kong_quote_is_labelled_and_keeps_its_date() -> None:
    rows, as_of, _ = cn.parse_sina_quote(_gbk("sina_quote_hk.txt"))
    hsi = rows[0]
    assert hsi["code"] == "HSI"
    assert hsi["price"] == pytest.approx(22694.77)
    assert hsi["change_pct"] == pytest.approx(2.11)
    assert as_of == "2026/11/27"


def test_sina_futures_fields_are_not_guessed_into_named_columns() -> None:
    rows, _, _ = cn.parse_sina_quote(_gbk("sina_quote_futures.txt"))
    crude = rows[0]
    assert "price" not in crude
    assert crude["field_0"] == pytest.approx(83.246)
    assert crude["field_13"] == "纽约原油"


def test_sina_fx_keeps_non_numeric_fields_as_text() -> None:
    rows, _, _ = cn.parse_sina_quote(_gbk("sina_quote_fx.txt"))
    assert rows[0]["field_0"] == "03:00:00"


def test_sina_empty_quote_line_is_a_reason_not_a_row() -> None:
    rows, _, reason = cn.parse_sina_quote('var hq_str_sh999999="";\n')
    assert rows == []
    assert reason and "empty quote line" in reason


# ── transport: decoding, failure states and caching ─────────────────────


def _transport(monkeypatch: pytest.MonkeyPatch, handler: Any) -> None:
    real = httpx.AsyncClient
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(cn.httpx, "AsyncClient", lambda **kw: real(transport=transport, **kw))


def test_sina_quote_is_decoded_as_gbk_and_sends_the_referer(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[httpx.Request] = []
    body = (FIX / "sina_quote_us.txt").read_bytes()

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, content=body)

    _transport(monkeypatch, handler)
    data = _run(endpoint="sina_quote_us", symbol="gb_aapl")
    assert data["status"] == "ok"
    assert data["rows"][0]["name"] == "苹果"
    assert seen[0].headers["referer"] == "https://finance.sina.com.cn"


def test_eastmoney_json_is_parsed_through_the_transport(monkeypatch: pytest.MonkeyPatch) -> None:
    body = (FIX / "em_quote_index.json").read_bytes()
    _transport(monkeypatch, lambda request: httpx.Response(200, content=body))
    data = _run(endpoint="em_quote_stock", secid="1.000001")
    assert data["status"] == "ok"
    assert data["rows"][0]["price"] == pytest.approx(3606.49)
    assert data["request"]["params"]["secid"] == "1.000001"


def test_http_error_is_provider_unavailable_with_the_status(monkeypatch: pytest.MonkeyPatch) -> None:
    _transport(monkeypatch, lambda request: httpx.Response(503, content=b"busy"))
    data = _run(endpoint="em_quote_stock", secid="1.000001")
    assert data["status"] == "provider_unavailable"
    assert "HTTP 503" in data["reason"]
    assert data["rows"] == []


def test_network_error_is_provider_unavailable_and_names_only_the_error_type(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    _transport(monkeypatch, handler)
    data = _run(endpoint="em_quote_stock", secid="1.000001")
    assert data["status"] == "provider_unavailable"
    assert "ConnectError" in data["reason"]
    assert "http" not in data["reason"].lower()


def test_non_json_answer_is_reported_not_parsed(monkeypatch: pytest.MonkeyPatch) -> None:
    _transport(monkeypatch, lambda request: httpx.Response(200, content=b"<html>blocked</html>"))
    data = _run(endpoint="em_quote_stock", secid="1.000001")
    assert data["status"] == "provider_unavailable"
    assert "not JSON" in data["reason"]


def test_successful_answers_are_cached_per_request(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _fake_fetch(monkeypatch, _json("em_quote_index.json"))
    first = _run(endpoint="em_quote_stock", secid="1.000001")
    second = _run(endpoint="em_quote_stock", secid="1.000001")
    assert first["status"] == second["status"] == "ok"
    assert len(calls) == 1
    assert second.get("from_cache") is True


def test_failed_answers_are_never_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _fake_fetch(monkeypatch, None, error="unreachable (ReadTimeout)")
    _run(endpoint="em_quote_stock", secid="1.000001")
    _run(endpoint="em_quote_stock", secid="1.000001")
    assert len(calls) == 2


def test_empty_rows_are_no_data_with_the_provider_message(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_fetch(monkeypatch, {"success": False, "message": "报表配置不存在", "code": 9501})
    data = _run(endpoint="em_rpt_cn_m2")
    assert data["status"] == "no_data"
    assert data["rows"] == []


def test_handler_quote_answer_carries_the_request_and_the_source_key(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_fetch(monkeypatch, _json("em_quote_index.json"))
    result = asyncio.run(AKSHFunction().execute(endpoint="em_quote_stock", secid="1.000001"))
    assert result.sources == ["cn_public_endpoints"]
    assert result.data["request"]["url"] == cn.EM_QUOTE
    assert result.data["endpoint"]["provider"] == "Eastmoney"
    assert result.data["columns"][0]["key"] == "code"


def test_handler_failure_has_no_sources(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_fetch(monkeypatch, None, error="HTTP 500")
    result = asyncio.run(AKSHFunction().execute(endpoint="sina_quote_fx"))
    assert result.sources == []
    assert result.data["status"] == "provider_unavailable"
    assert result.warnings


def test_kline_rows_fill_no_missing_values_with_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    answer = {"data": {"klines": ["2026-11-25,3500,,3520,3490,100,1000", "2026-11-26,3500,3510,-,3490,-,1000"]}}
    _fake_fetch(monkeypatch, answer)
    data = _run(endpoint="em_kline_daily", secid="1.000001")
    rows = data["rows"]
    assert rows[0]["close"] is None
    assert rows[1]["high"] is None
    assert rows[1]["volume"] is None
    assert all(r["close"] != 0 for r in rows if r["close"] is not None)


def test_sina_futures_columns_are_the_fields_the_rows_carry() -> None:
    _fake_quote = _gbk("sina_quote_futures.txt")
    rows, _, _ = cn.parse_sina_quote(_fake_quote)
    assert rows and "price" not in rows[0]
    assert rows[0]["field_0"] == 83.246


def test_sina_futures_answer_has_no_empty_declared_column(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_fetch(monkeypatch, _gbk("sina_quote_futures.txt"))
    data = _run(endpoint="sina_quote_futures", symbol="hf_CL")
    assert data["status"] == "ok"
    keys = [c["key"] for c in data["columns"]]
    assert "price" not in keys
    assert "field_0" in keys
    labels = {c["key"]: c["label"] for c in data["columns"]}
    assert labels["field_0"] == "Field 0"
    assert all(all(k in row for k in keys) for row in data["rows"])


def test_sina_fx_answer_shows_position_columns_not_a_time_column(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_fetch(monkeypatch, _gbk("sina_quote_fx.txt"))
    data = _run(endpoint="sina_quote_fx", symbol="fx_susdcny")
    keys = [c["key"] for c in data["columns"]]
    assert "time" not in keys
    assert data["rows"][0]["field_0"] == "03:00:00"
    assert "field_0" in keys


def test_sina_named_quote_keeps_its_verified_labels(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_fetch(monkeypatch, _gbk("sina_quote_us.txt"))
    data = _run(endpoint="sina_quote_us", symbol="gb_aapl")
    keys = [c["key"] for c in data["columns"]]
    assert keys[:3] == ["symbol", "name", "price"]
    assert "change_pct" in keys


# ── China PPI endpoint and CHMA (NBS macro series) ─────────────────────────


def test_ppi_report_parses_year_on_year_rate_and_index_level() -> None:
    endpoint = cn.ENDPOINTS_BY_ID["em_rpt_cn_ppi"]
    rows, latest, reason = cn.parse_report(_json("em_rpt_ppi.json"), endpoint.columns)
    assert reason is None
    assert len(rows) == 12
    assert latest == "2026-10-01"
    assert isinstance(rows[0]["BASE_SAME"], float)
    assert rows[0]["BASE"] == pytest.approx(105.7)


def _chma_fake_fetch(monkeypatch: pytest.MonkeyPatch, failing: dict[str, str] | None = None) -> list[str]:
    """Route each NBS report to its recorded fixture; ``failing`` maps an endpoint id to a provider error."""
    fixtures = {
        "em_rpt_cn_cpi": "em_rpt_cpi.json",
        "em_rpt_cn_ppi": "em_rpt_ppi.json",
        "em_rpt_cn_gdp": "em_rpt_gdp.json",
        "em_rpt_cn_pmi": "em_rpt_pmi.json",
    }
    called: list[str] = []

    async def fake(endpoint: cn.Endpoint, query: dict[str, Any], headers: dict[str, str]) -> tuple[Any, str | None]:
        called.append(endpoint.id)
        if failing and endpoint.id in failing:
            return None, failing[endpoint.id]
        return _json(fixtures[endpoint.id]), None

    monkeypatch.setattr(cn, "_fetch", fake)
    _nbs_fake_pages(monkeypatch)
    return called


def _nbs_fake_pages(monkeypatch: pytest.MonkeyPatch) -> None:
    """The NBS release list answers from the recorded one-page excerpt; any other page is a 404."""
    sample = (FIX / "nbs_zxfb_index_sample.html").read_text(encoding="utf-8")

    async def fake_page(index: int, *_client: Any) -> tuple[str | None, str | None]:
        if index == 0:
            return sample, None
        return None, "HTTP 404"

    monkeypatch.setattr(nbs, "_get_page", fake_page)


def _chma(**params: Any) -> dict[str, Any]:
    from showme.engine.functions.macro.chma import CHMAFunction

    return asyncio.run(CHMAFunction().execute(**params)).data


def test_chma_is_registered_with_a_description() -> None:
    from showme.engine.functions.macro.chma import CHMAFunction

    assert FunctionRegistry.get("CHMA") is CHMAFunction
    assert CHMAFunction.description


def test_chma_gap_fills_monthly_series_and_keeps_missing_months_null() -> None:
    from showme.engine.functions.macro.chma import SERIES_SPECS, build_series

    spec = next(s for s in SERIES_SPECS if s["key"] == "cpi")
    rows = [
        {"REPORT_DATE": "2026-01-01", "NATIONAL_SAME": 0.2},
        {"REPORT_DATE": "2026-03-01", "NATIONAL_SAME": -0.1},
    ]
    observations = build_series(spec, rows)
    assert [o["period"] for o in observations] == ["2026-01", "2026-02", "2026-03"]
    assert [o["value"] for o in observations] == [0.2, None, -0.1]


def test_chma_quarterly_gdp_is_year_to_date_and_gaps_are_null() -> None:
    from showme.engine.functions.macro.chma import SERIES_SPECS, build_series

    spec = next(s for s in SERIES_SPECS if s["key"] == "gdp")
    rows = [
        {"REPORT_DATE": "2026-03-01", "SUM_SAME": 5.0},
        {"REPORT_DATE": "2026-09-01", "SUM_SAME": 4.6},
    ]
    observations = build_series(spec, rows)
    assert [o["period"] for o in observations] == [
        "2026-Q1 (year to date)",
        "2026-Q2 (year to date)",
        "2026-Q3 (year to date)",
    ]
    assert [o["value"] for o in observations] == [5.0, None, 4.6]


def test_chma_states_the_basis_of_each_series() -> None:
    from showme.engine.functions.macro.chma import SERIES_SPECS

    basis = {s["key"]: s["basis"] for s in SERIES_SPECS}
    assert basis["cpi"] == "YoY"
    assert basis["ppi"] == "YoY"
    assert basis["gdp"].startswith("YoY, cumulative")
    assert "diffusion" in basis["pmi_manufacturing"]


def test_chma_returns_all_five_series_with_source_and_release_dates_from_the_nbs_list(monkeypatch: pytest.MonkeyPatch) -> None:
    called = _chma_fake_fetch(monkeypatch)
    data = _chma()
    assert data["status"] == "ok"
    assert [s["key"] for s in data["series"]] == ["cpi", "ppi", "gdp", "pmi_manufacturing", "pmi_non_manufacturing"]
    assert sorted(called) == sorted(["em_rpt_cn_cpi", "em_rpt_cn_ppi", "em_rpt_cn_gdp", "em_rpt_cn_pmi"])
    assert "National Bureau of Statistics" in data["source"]
    dated = {(r["series"], r["date"][:7]): r["release_date"] for r in data["rows"] if r["release_date"]}
    assert dated[("cpi", "2026-10")] == "2026-11-09"
    assert dated[("ppi", "2026-10")] == "2026-11-09"
    assert dated[("cpi", "2026-09")] == "2026-10-14"
    assert data["release_calendar"]["status"] == "ok"
    assert data["as_of"] is not None
    pmi = next(s for s in data["series"] if s["key"] == "pmi_manufacturing")
    assert pmi["pmi_expansion_level"] == 50.0


def test_chma_one_failing_report_is_a_named_state_and_the_rest_still_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    _chma_fake_fetch(monkeypatch, failing={"em_rpt_cn_gdp": "unreachable (ReadTimeout)"})
    data = _chma()
    assert data["status"] == "ok"
    gdp = next(s for s in data["series"] if s["key"] == "gdp")
    assert gdp["status"] == "provider_unavailable"
    assert "ReadTimeout" in (gdp["reason"] or "")
    assert gdp["observations"] == []
    assert any(s["status"] == "ok" for s in data["series"])


def test_chma_all_reports_failing_is_a_provider_state_with_no_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    failing = {eid: "unreachable (ConnectError)" for eid in ("em_rpt_cn_cpi", "em_rpt_cn_ppi", "em_rpt_cn_gdp", "em_rpt_cn_pmi")}
    _chma_fake_fetch(monkeypatch, failing=failing)
    data = _chma()
    assert data["status"] == "provider_unavailable"
    assert data["rows"] == []
    assert data["as_of"] is None


def test_chma_single_series_asks_only_its_report(monkeypatch: pytest.MonkeyPatch) -> None:
    called = _chma_fake_fetch(monkeypatch)
    data = _chma(series="pmi_non_manufacturing")
    assert called == ["em_rpt_cn_pmi"]
    assert [s["key"] for s in data["series"]] == ["pmi_non_manufacturing"]
    assert data["status"] == "ok"


def test_chma_unknown_series_is_an_input_error_without_a_request(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_network(monkeypatch)
    data = _chma(series="housing")
    assert data["status"] == "input_error"
    assert data["rows"] == []
