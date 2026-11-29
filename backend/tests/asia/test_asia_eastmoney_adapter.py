"""Eastmoney adapter: parsing, honest gaps and named failure states (network mocked)."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from typing import Any, Callable

import httpx
import pytest

from showme.engine.data_sources.asia import eastmoney
from showme.engine.data_sources.asia.eastmoney import EastmoneyAsiaAdapter
from showme.engine.data_sources.asia.symbols import normalise_symbol
from showme.engine.data_sources.macro.explorer import common


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(eastmoney, "MIN_GAP_S", 0.0)
    yield


def _serve(monkeypatch, routes: list[tuple[str, Callable[[httpx.Request], httpx.Response]]]) -> list[str]:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        for needle, responder in routes:
            if needle in str(request.url):
                return responder(request)
        return httpx.Response(404, json={})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _ok(payload: Any) -> Callable[[httpx.Request], httpx.Response]:
    return lambda _request: httpx.Response(200, json=payload)


def _adapter() -> EastmoneyAsiaAdapter:
    return EastmoneyAsiaAdapter(use_cache=False)


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def test_spot_board_maps_codes_and_keeps_dashes_as_gaps(monkeypatch) -> None:
    payload = {"data": {"diff": [
        {"f2": 1469.99, "f3": 0.21, "f4": 3.0, "f5": 3980835, "f6": 5849112431.0, "f12": "600519",
         "f14": "Moutai", "f15": 1480.0, "f16": 1450.0, "f17": 1452.0, "f18": 1467.0},
        {"f2": "-", "f3": "-", "f4": "-", "f5": "-", "f6": "-", "f12": "000001", "f14": "Bank",
         "f15": "-", "f16": "-", "f17": "-", "f18": "-"},
    ]}}
    _serve(monkeypatch, [("push2.eastmoney.com/api/qt/clist/get", _ok(payload))])
    rows = _run(_adapter().spot_board("CN", sort="turnover", limit=2))
    assert [r["symbol"] for r in rows] == ["600519.SS", "000001.SZ"]
    assert rows[0]["last"] == 1469.99
    assert rows[0]["turnover"] == 5849112431.0
    assert rows[1]["last"] is None
    assert rows[1]["change_pct"] is None
    assert rows[1]["volume"] is None


def test_hk_spot_board_uses_hk_codes(monkeypatch) -> None:
    payload = {"data": {"diff": [{"f2": 187.9, "f3": 1.5, "f12": "02687", "f14": "HK name", "f6": 541555136.0}]}}
    seen = _serve(monkeypatch, [("push2.eastmoney.com", _ok(payload))])
    rows = _run(_adapter().spot_board("HK", sort="turnover", limit=5))
    assert rows[0]["symbol"] == "2687.HK"
    assert "m%3A116" in seen[0]


def test_http_failure_is_a_named_state_not_rows(monkeypatch) -> None:
    _serve(monkeypatch, [("push2.eastmoney.com", lambda _r: httpx.Response(503))])
    with pytest.raises(common.ProviderError) as info:
        _run(_adapter().spot_board("CN"))
    assert info.value.state == "provider_unavailable"


def test_connection_error_is_provider_unavailable(monkeypatch) -> None:
    def boom(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    _serve(monkeypatch, [("push2.eastmoney.com", boom)])
    with pytest.raises(common.ProviderError) as info:
        _run(_adapter().spot_board("CN"))
    assert info.value.state == "provider_unavailable"


def test_non_json_body_is_provider_unavailable(monkeypatch) -> None:
    _serve(monkeypatch, [("push2.eastmoney.com", lambda _r: httpx.Response(200, text="<html>blocked</html>"))])
    with pytest.raises(common.ProviderError) as info:
        _run(_adapter().spot_board("CN"))
    assert info.value.state == "provider_unavailable"


def test_hsgt_groups_channels_by_date_and_keeps_unpublished_net_null(monkeypatch) -> None:
    payload = {"success": True, "result": {"data": [
        {"MUTUAL_TYPE": "001", "TRADE_DATE": "2026-11-27 00:00:00", "DEAL_AMT": 140668.9, "NET_DEAL_AMT": None},
        {"MUTUAL_TYPE": "003", "TRADE_DATE": "2026-11-27 00:00:00", "DEAL_AMT": 151859.76, "NET_DEAL_AMT": None},
        {"MUTUAL_TYPE": "005", "TRADE_DATE": "2026-11-27 00:00:00", "DEAL_AMT": 292528.66, "NET_DEAL_AMT": None},
        {"MUTUAL_TYPE": "006", "TRADE_DATE": "2026-11-27 00:00:00", "DEAL_AMT": 109835.03, "NET_DEAL_AMT": 4586.57},
        {"MUTUAL_TYPE": "999", "TRADE_DATE": "2026-11-27 00:00:00", "DEAL_AMT": 1.0, "NET_DEAL_AMT": 1.0},
    ]}}
    _serve(monkeypatch, [("RPT_MUTUAL_DEAL_HISTORY", _ok(payload))])
    rows = _run(_adapter().hsgt_daily(days=5))
    assert len(rows) == 1
    row = rows[0]
    assert row["date"] == "2026-11-27"
    assert row["north_total_turnover"] == 292528.66
    assert row["north_total_net"] is None
    assert row["south_total_net"] == 4586.57
    assert "north_sh_turnover" in row


def test_margin_history_maps_balances(monkeypatch) -> None:
    payload = {"result": {"data": [
        {"DIM_DATE": "2026-11-26 00:00:00", "RZYE": 2105578910371, "RZMRE": 100002148157,
         "RZCHE": 115809131011, "RZJME": -15806982854, "RQYE": 29063306261, "RZRQYE": 2134642216632},
    ]}}
    _serve(monkeypatch, [("RPTA_RZRQ_LSHJ", _ok(payload))])
    rows = _run(_adapter().margin_daily(days=3))
    assert rows == [{
        "date": "2026-11-26",
        "financing_balance": 2105578910371.0,
        "financing_buy": 100002148157.0,
        "financing_repay": 115809131011.0,
        "financing_net": -15806982854.0,
        "lending_balance": 29063306261.0,
        "total_balance": 2134642216632.0,
    }]


def test_fund_flow_orders_newest_first_and_reads_fields_by_position(monkeypatch) -> None:
    payload = {"data": {"code": "600519", "klines": [
        "2026-11-25,354680576.0,-658234.0,-354022352.0,591397024.0,-236716448.0,5.18,-0.01,-5.17,8.64,-3.46,1474.84,1.02,0.00,0.00",
        "2026-11-26,288492400.0,-165478.0,-288326912.0,341643120.0,-53150720.0,6.08,-0.00,-6.07,8.64,-3.46,1480.00,0.34,0.00,0.00",
    ]}}
    _serve(monkeypatch, [("fflow/daykline", _ok(payload))])
    rows = _run(_adapter().fund_flow(normalise_symbol("600519"), days=2))
    assert [r["date"] for r in rows] == ["2026-11-26", "2026-11-25"]
    assert rows[0]["main_net"] == 288492400.0
    assert rows[0]["super_large_net"] == -53150720.0
    assert rows[1]["close"] == 1474.84


def test_fund_flow_refuses_hong_kong_without_calling_the_provider(monkeypatch) -> None:
    seen = _serve(monkeypatch, [("fflow/daykline", _ok({"data": {"klines": []}}))])
    with pytest.raises(common.ProviderError) as info:
        _run(_adapter().fund_flow(normalise_symbol("700"), days=5))
    assert info.value.state == "input_error"
    assert seen == []


def test_refused_report_name_is_not_found(monkeypatch) -> None:
    payload = {"version": None, "result": None, "success": False,
               "message": "报表配置不存在,RPT_X", "code": 9501}
    _serve(monkeypatch, [("RPT_LICO_FN_CPD", _ok(payload))])
    with pytest.raises(common.ProviderError) as info:
        _run(_adapter().financials(normalise_symbol("600519"), periods=4))
    assert info.value.state == "not_found"


def test_holders_keep_only_the_latest_report(monkeypatch) -> None:
    payload = {"result": {"data": [
        {"HOLDER_RANK": 1, "HOLDER_NAME": "Parent", "HOLD_NUM": 681282935, "FREE_HOLDNUM_RATIO": 54.49,
         "HOLDER_TYPE": "other", "HOLD_NUM_CHANGE": "unchanged", "END_DATE": "2026-09-30 00:00:00"},
        {"HOLDER_RANK": 2, "HOLDER_NAME": "Old", "HOLD_NUM": 1, "FREE_HOLDNUM_RATIO": 1.0,
         "HOLDER_TYPE": "other", "HOLD_NUM_CHANGE": "x", "END_DATE": "2026-06-30 00:00:00"},
    ]}}
    _serve(monkeypatch, [("RPT_F10_EH_FREEHOLDERS", _ok(payload))])
    rows = _run(_adapter().holders(normalise_symbol("600519"), limit=10))
    assert [r["holder"] for r in rows] == ["Parent"]
    assert rows[0]["end_date"] == "2026-09-30"
    assert rows[0]["free_float_pct"] == 54.49


def test_financials_map_reported_fields(monkeypatch) -> None:
    payload = {"result": {"data": [{
        "REPORTDATE": "2026-09-30 00:00:00", "TOTAL_OPERATE_INCOME": 133283652508.95,
        "PARENT_NETPROFIT": 64467425981.95, "BASIC_EPS": 51.53, "BPS": 216.9,
        "WEIGHTAVG_ROE": 24.47, "XSMLL": 89.58, "YSTZ": 1.82, "SJLTZ": -0.25,
    }]}}
    _serve(monkeypatch, [("RPT_LICO_FN_CPD", _ok(payload))])
    rows = _run(_adapter().financials(normalise_symbol("600519"), periods=4))
    assert rows[0]["report_date"] == "2026-09-30"
    assert rows[0]["eps"] == 51.53
    assert rows[0]["profit_yoy_pct"] == -0.25


def test_board_members_reject_a_non_board_code_without_a_call(monkeypatch) -> None:
    seen = _serve(monkeypatch, [("push2.eastmoney.com", _ok({"data": {"diff": []}}))])
    with pytest.raises(common.ProviderError) as info:
        _run(_adapter().board_members("600519"))
    assert info.value.state == "input_error"
    assert seen == []


def test_board_ranking_reads_leaders_and_breadth(monkeypatch) -> None:
    payload = {"data": {"diff": [{"f2": 36281.19, "f3": 17.6, "f4": 5430.86, "f8": 3.91, "f12": "BK1326",
                                  "f14": "Semis", "f104": 25, "f105": 0, "f128": "Leader", "f140": "600520",
                                  "f136": 10.02}]}}
    _serve(monkeypatch, [("push2.eastmoney.com", _ok(payload))])
    rows = _run(_adapter().board_ranking("industry", limit=5))
    assert rows[0]["board_code"] == "BK1326"
    assert rows[0]["up_count"] == 25
    assert rows[0]["leader_code"] == "600520"


def test_hot_rank_normalises_codes_and_leaves_names_empty(monkeypatch) -> None:
    payload = {"status": 0, "code": 0, "data": [{"sc": "SZ000158", "rk": 1}, {"sc": "SH600410", "rk": 2}]}
    _serve(monkeypatch, [("stockrank/getAllCurrentList", _ok(payload))])
    rows = _run(_adapter().hot_rank(limit=2))
    assert [r["symbol"] for r in rows] == ["000158.SZ", "600410.SS"]
    assert rows[0]["rank"] == 1
    assert rows[0]["name"] is None


def test_successful_fetch_is_cached_when_cache_is_on(monkeypatch) -> None:
    payload = {"data": {"diff": [{"f2": 1.0, "f3": 0.0, "f12": "600519", "f14": "x", "f6": 1.0}]}}
    seen = _serve(monkeypatch, [("push2.eastmoney.com", _ok(payload))])
    adapter = EastmoneyAsiaAdapter(use_cache=True)
    _run(adapter.spot_board("CN", sort="turnover", limit=7))
    _run(adapter.spot_board("CN", sort="turnover", limit=7))
    assert len(seen) == 1


def test_cached_answer_reports_the_time_it_was_fetched(monkeypatch) -> None:
    payload = {"data": {"diff": [{"f2": 1.0, "f3": 0.0, "f12": "600519", "f14": "x", "f6": 1.0}]}}
    seen = _serve(monkeypatch, [("push2.eastmoney.com", _ok(payload))])
    adapter = EastmoneyAsiaAdapter(use_cache=True)
    eastmoney.begin_fetch_record()
    _run(adapter.spot_board("CN", sort="turnover", limit=7))
    # Age the stored answer by 30 s (inside the 60 s quote TTL); the second read is served from the cache.
    path = common._cache_file("asia-spot", {"market": "CN", "sort": "f6", "limit": 7})
    stored = json.loads(path.read_text(encoding="utf-8"))
    stored["ts"] = float(stored["ts"]) - 30
    path.write_text(json.dumps(stored), encoding="utf-8")
    eastmoney.begin_fetch_record()
    _run(adapter.spot_board("CN", sort="turnover", limit=7))
    assert len(seen) == 1
    assert eastmoney.oldest_fetch_iso() == datetime.fromtimestamp(stored["ts"], UTC).isoformat()


def test_live_answer_reports_the_request_time(monkeypatch) -> None:
    payload = {"data": {"diff": [{"f2": 1.0, "f3": 0.0, "f12": "600519", "f14": "x", "f6": 1.0}]}}
    _serve(monkeypatch, [("push2.eastmoney.com", _ok(payload))])
    before = datetime.now(UTC).timestamp()
    eastmoney.begin_fetch_record()
    _run(_adapter().spot_board("CN", sort="turnover", limit=7))
    stamp = datetime.fromisoformat(eastmoney.oldest_fetch_iso() or "")
    assert abs(stamp.timestamp() - before) < 60
