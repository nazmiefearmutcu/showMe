"""ASIA handler: registration, honest views and named gaps (adapter and quotes faked)."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.asia import eastmoney
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.engine.functions.screen import asia as asia_mod
from showme.engine.functions.screen.asia import ASIAFunction, BASKETS, CATALOG
from showme.manifest import REGISTRY, load_seeds


class FakeAdapter:
    """Serves canned rows; ``fail`` makes every call raise the given ProviderError."""

    def __init__(
        self,
        *,
        fail: ProviderError | None = None,
        fetched_at: float | None = None,
        **rows: list[dict[str, Any]],
    ) -> None:
        self.rows = rows
        self.fail = fail
        self.fetched_at = fetched_at
        self.calls: list[str] = []
        self.markets: list[str] = []

    def _answer(self, name: str) -> list[dict[str, Any]]:
        self.calls.append(name)
        if self.fail is not None:
            raise self.fail
        return list(self.rows.get(name, []))

    async def spot_board(self, market: str, *, sort: str = "turnover", limit: int = 50) -> list[dict[str, Any]]:
        self.markets.append(market)
        if self.fetched_at is not None:
            eastmoney.record_fetch(self.fetched_at)
        return self._answer("spot_board")

    async def hsgt_daily(self, *, days: int = 20) -> list[dict[str, Any]]:
        return self._answer("hsgt_daily")

    async def margin_daily(self, *, days: int = 20) -> list[dict[str, Any]]:
        return self._answer("margin_daily")

    async def fund_flow(self, sym: Any, *, days: int = 20) -> list[dict[str, Any]]:
        return self._answer("fund_flow")

    async def board_ranking(self, kind: str = "industry", *, limit: int = 50) -> list[dict[str, Any]]:
        return self._answer("board_ranking")

    async def board_members(self, board: str, *, limit: int = 50) -> list[dict[str, Any]]:
        return self._answer("board_members")

    async def holders(self, sym: Any, *, limit: int = 10) -> list[dict[str, Any]]:
        return self._answer("holders")

    async def financials(self, sym: Any, *, periods: int = 8) -> list[dict[str, Any]]:
        return self._answer("financials")

    async def hot_rank(self, *, limit: int = 50) -> list[dict[str, Any]]:
        return self._answer("hot_rank")

    async def kline_daily(self, sym: Any, *, days: int = 120) -> list[dict[str, Any]]:
        return self._answer("kline_daily")


def _fn(adapter: FakeAdapter) -> ASIAFunction:
    fn = ASIAFunction()
    fn._adapter = adapter  # type: ignore[assignment]
    return fn


def _run(fn: ASIAFunction, **params: Any) -> dict[str, Any]:
    return asyncio.run(fn.execute(**params)).data


@pytest.fixture(autouse=True)
def _seeds():
    load_seeds()
    yield


def test_function_is_registered_for_the_catalog() -> None:
    assert FunctionRegistry.get("ASIA") is not None
    assert FunctionRegistry.get("asia") is ASIAFunction


def test_function_carries_a_one_line_description() -> None:
    assert ASIAFunction.description
    assert "\n" not in ASIAFunction.description


def test_manifest_is_registered_and_its_must_have_fields_are_returned() -> None:
    assert "ASIA" in REGISTRY
    entry = REGISTRY.get("ASIA")
    assert entry.name == ASIAFunction.name == "Asia Markets"
    result = _run(_fn(FakeAdapter(spot_board=[{"symbol": "600519.SS", "last": 1.0}])), view="board")
    missing = [key for key in entry.output_contract.must_have if key not in result]
    assert missing == []


def test_manifest_declares_exactly_the_inputs_the_handler_reads() -> None:
    names = {spec.name for spec in REGISTRY.get("ASIA").inputs}
    assert names == {
        "view", "market", "sort", "flow", "board_kind", "board", "symbol",
        "basket", "endpoint", "region", "days", "limit",
    }


def test_board_view_returns_rows_with_source_and_time() -> None:
    adapter = FakeAdapter(spot_board=[{"symbol": "600519.SS", "last": 1469.99, "change_pct": None}])
    data = _run(_fn(adapter), view="board", market="CN", sort="turnover", limit=10)
    assert data["status"] == "ok"
    assert data["source"]
    assert data["as_of"]
    assert data["rows"][0]["change_pct"] is None
    assert data["summary"]["count"] == 1
    assert data["summary"]["scope"] == "top 10 by turnover"


def test_hong_kong_market_is_not_silently_replaced_by_cn() -> None:
    # The UI sends the upper-case market code; a lower-case input must match it too.
    for raw in ("HK", "hk"):
        adapter = FakeAdapter(spot_board=[{"symbol": "0700.HK", "last": 300.0}])
        data = _run(_fn(adapter), view="board", market=raw)
        assert adapter.markets == ["HK"], raw
        assert data["summary"]["market"] == "HK"


def test_as_of_is_the_fetch_time_of_the_answer_not_the_request_time() -> None:
    # A cached answer written an hour ago must not be labelled as fetched now.
    written = 1_700_000_000.0
    adapter = FakeAdapter(spot_board=[{"symbol": "600519.SS", "last": 1.0}], fetched_at=written)
    data = _run(_fn(adapter), view="board")
    assert data["as_of"].startswith("2023-11-14T22:13:20")


def test_as_of_falls_back_to_the_request_time_when_no_answer_was_fetched() -> None:
    data = _run(_fn(FakeAdapter(hot_rank=[])), view="hot")
    assert data["as_of"] is not None
    assert data["as_of"][:2] == "20"


def test_empty_hsgt_says_no_rows_not_missing_net() -> None:
    data = _run(_fn(FakeAdapter(hsgt_daily=[])), view="flows", flow="hsgt", days=5)
    assert data["status"] == "empty"
    assert data["warnings"] == ["The provider returned no rows for this period."]


def test_provider_down_is_named_not_zero_filled() -> None:
    adapter = FakeAdapter(fail=ProviderError("provider_unavailable", "push2 is unreachable", "Try later."))
    data = _run(_fn(adapter), view="board")
    assert data["status"] == "provider_unavailable"
    assert data["rows"] == []
    assert data["warnings"] == ["push2 is unreachable"]


def test_empty_board_says_empty() -> None:
    data = _run(_fn(FakeAdapter(spot_board=[])), view="board")
    assert data["status"] == "empty"


def test_hsgt_without_published_net_says_so() -> None:
    rows = [{"date": "2026-11-27", "north_total_turnover": 292528.66, "north_total_net": None}]
    data = _run(_fn(FakeAdapter(hsgt_daily=rows)), view="flows", flow="hsgt", days=5)
    assert data["status"] == "ok"
    assert data["net_published"] is False
    assert data["warnings"]


def test_margin_flow_uses_margin_rows() -> None:
    data = _run(_fn(FakeAdapter(margin_daily=[{"date": "2026-11-26", "financing_balance": 1.0}])),
                view="flows", flow="margin")
    assert data["summary"]["flow"] == "margin"
    assert data["rows"][0]["financing_balance"] == 1.0


def test_fund_flow_rejects_an_unplaceable_symbol_without_calling_the_provider() -> None:
    adapter = FakeAdapter(fund_flow=[{"date": "2026-11-26", "main_net": 1.0}])
    data = _run(_fn(adapter), view="flows", flow="fund_flow", symbol="999999")
    assert data["status"] == "input_error"
    assert adapter.calls == []


def test_fund_flow_for_a_valid_a_share_uses_normalised_symbol() -> None:
    data = _run(_fn(FakeAdapter(fund_flow=[{"date": "2026-11-26", "main_net": 1.0}])),
                view="flows", flow="fund_flow", symbol="600519")
    assert data["status"] == "ok"
    assert data["symbol"] == "600519.SS"


def test_boards_drill_into_members_when_a_board_is_given() -> None:
    adapter = FakeAdapter(board_members=[{"symbol": "688409.SS", "name": "Fu Chuang"}],
                          board_ranking=[{"board_code": "BK1326"}])
    data = _run(_fn(adapter), view="boards", board="bk1326")
    assert data["board"] == "BK1326"
    assert data["rows"][0]["symbol"] == "688409.SS"
    assert adapter.calls == ["board_members"]


def test_boards_default_to_ranking() -> None:
    data = _run(_fn(FakeAdapter(board_ranking=[{"board_code": "BK1326"}])), view="boards", board_kind="concept")
    assert data["board_kind"] == "concept"
    assert data["rows"][0]["board_code"] == "BK1326"


def test_company_refuses_a_non_a_share_symbol() -> None:
    data = _run(_fn(FakeAdapter()), view="company", symbol="700")
    assert data["status"] == "input_error"


def test_company_keeps_the_working_block_when_one_endpoint_fails() -> None:
    class Partial(FakeAdapter):
        async def holders(self, sym: Any, *, limit: int = 10) -> list[dict[str, Any]]:
            raise ProviderError("provider_unavailable", "holders blocked", "Later.")

    adapter = Partial(financials=[{"report_date": "2026-09-30", "eps": 51.53}])
    data = _run(_fn(adapter), view="company", symbol="600519")
    assert data["status"] == "ok"
    assert data["blocks"]["holders"]["status"] == "provider_unavailable"
    assert data["blocks"]["holders"]["message"] == "holders blocked"
    assert data["blocks"]["financials"]["rows"][0]["eps"] == 51.53
    assert "holders blocked" in data["warnings"]


def test_hot_view_returns_ranked_rows() -> None:
    data = _run(_fn(FakeAdapter(hot_rank=[{"rank": 1, "symbol": "000158.SZ"}])), view="hot")
    assert data["rows"][0]["symbol"] == "000158.SZ"


def _quote(last: float | None, change: float | None, source: str = "yahoo_chart") -> dict[str, Any]:
    return {"last": last, "price": last, "change_pct": change, "volume": 100.0, "currency": "USD",
            "source": source, "fetched_at": "2026-11-29T00:00:00+00:00"}


def test_basket_summary_uses_only_names_that_returned_a_quote(monkeypatch) -> None:
    members = BASKETS["us_megacaps"][1]
    answers: dict[str, Any] = {}
    for index, (symbol, _name) in enumerate(members):
        if index == 0:
            answers[symbol] = _quote(190.0, 2.0)
        elif index == 1:
            answers[symbol] = _quote(410.0, -1.0)
        elif index == 2:
            answers[symbol] = _quote(None, None)
        elif index == 3:
            answers[symbol] = RuntimeError("upstream timeout")
        elif index == 4:
            answers[symbol] = _quote(1.0, 0.5, source=asia_mod.QUOTE_TEMPLATE_SOURCE)
        else:
            answers[symbol] = _quote(100.0 + index, 0.0)

    async def fake_quote(symbol: str) -> dict[str, Any]:
        value = answers[symbol]
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", fake_quote)
    data = _run(_fn(FakeAdapter()), view="baskets", basket="us_megacaps")
    summary = data["summary"]
    assert data["status"] == "ok"
    assert summary["listed"] == len(members)
    assert summary["priced"] == len(members) - 3
    assert summary["advancers"] == 1
    assert summary["decliners"] == 1
    assert data["rows"][2]["last"] is None
    assert data["rows"][3]["error"] == "upstream timeout"
    assert data["rows"][4]["last"] is None
    assert summary["median_change_pct"] is not None
    assert data["warnings"]


def test_basket_with_no_quotes_is_provider_unavailable(monkeypatch) -> None:
    async def down(symbol: str) -> dict[str, Any]:
        raise RuntimeError("no quote service")

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", down)
    data = _run(_fn(FakeAdapter()), view="baskets", basket="japan")
    assert data["status"] == "provider_unavailable"
    assert data["summary"]["priced"] == 0
    assert data["summary"]["median_change_pct"] is None


def test_explorer_lists_the_catalogue_without_calling_the_provider() -> None:
    adapter = FakeAdapter()
    data = _run(_fn(adapter), view="explorer")
    assert data["status"] == "ok"
    assert [row["id"] for row in data["rows"]] == [entry["id"] for entry in CATALOG]
    assert adapter.calls == []


def test_explorer_rejects_an_unknown_endpoint() -> None:
    data = _run(_fn(FakeAdapter()), view="explorer", endpoint="not_a_thing")
    assert data["status"] == "input_error"


def test_explorer_executes_a_listed_endpoint() -> None:
    adapter = FakeAdapter(hot_rank=[{"rank": 1, "symbol": "000158.SZ"}])
    data = _run(_fn(adapter), view="explorer", endpoint="hot_rank", limit=20)
    assert data["endpoint"] == "hot_rank"
    # region is echoed too (ALL = no filter) since the explorer gained a region filter.
    assert data["endpoint_params"] == {"limit": 20, "region": "ALL"}
    assert data["rows"][0]["symbol"] == "000158.SZ"


def test_explorer_fund_flow_refuses_a_missing_symbol() -> None:
    data = _run(_fn(FakeAdapter()), view="explorer", endpoint="stock_fund_flow")
    assert data["status"] == "input_error"
