"""ASIA wave-4 finish: CN B-share ranking, board member counts for MAP sizing (network mocked)."""

from __future__ import annotations

import asyncio
from typing import Any, Callable

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.asia import eastmoney
from showme.engine.data_sources.asia.eastmoney import CN_B_SPOT_FS, CN_SPOT_FS, EastmoneyAsiaAdapter
from showme.engine.data_sources.macro.explorer import common
from showme.engine.functions.screen.asia import ASIAFunction
from showme.manifest import load_seeds


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(eastmoney, "MIN_GAP_S", 0.0)
    load_seeds()
    yield


def _serve(monkeypatch, responder: Callable[[httpx.Request], httpx.Response]) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _diff_payload(rows: list[dict[str, Any]], total: int | None = None) -> dict[str, Any]:
    data: dict[str, Any] = {"diff": rows}
    if total is not None:
        data["total"] = total
    return {"data": data}


def _spot_row(code: str, name: str, change: float) -> dict[str, Any]:
    return {"f12": code, "f14": name, "f2": 10.0, "f3": change, "f4": 0.1, "f5": 1000, "f6": 5e6,
            "f15": 10.5, "f16": 9.5, "f17": 9.8, "f18": 9.9}


def _run(coro):
    return asyncio.run(coro)


def test_asia_is_still_registered_for_the_wave4_handlers() -> None:
    assert FunctionRegistry.get("ASIA") is not None


def test_cn_b_ranking_asks_the_b_share_feed_not_the_a_share_feed(monkeypatch) -> None:
    seen = _serve(monkeypatch, lambda _r: httpx.Response(200, json=_diff_payload([
        _spot_row("200011", "Vanke B", 0.4),
        _spot_row("900901", "Shanghai B", -0.2),
    ])))
    rows = _run(EastmoneyAsiaAdapter(use_cache=False).spot_board("CN B", limit=10))
    fs = seen[0].url.params["fs"]
    assert fs == CN_B_SPOT_FS
    assert "t:7" in fs and "t:3" in fs
    assert fs != CN_SPOT_FS
    assert [r["symbol"] for r in rows] == ["200011.SZ", "900901.SS"]


def test_explorer_cn_b_region_calls_the_b_share_ranking(monkeypatch) -> None:
    calls: list[str] = []

    class _Adapter:
        async def spot_board(self, market: str, *, sort: str = "turnover", limit: int = 50):
            calls.append(market)
            return [
                {"symbol": "200011.SZ", "name": "Vanke B", "change_pct": 0.4},
                {"symbol": "000001.SZ", "name": "Ping An", "change_pct": 1.0},
            ]

    fn = ASIAFunction()
    fn._adapter = _Adapter()  # type: ignore[assignment]
    data = asyncio.run(fn.execute(view="explorer", endpoint="cn_spot", region="CN B")).data
    assert calls == ["CN B"]
    assert [r["symbol"] for r in data["rows"]] == ["200011.SZ"]
    assert data["summary"]["region"] == "CN B"


def test_explorer_cn_a_region_keeps_the_a_share_ranking(monkeypatch) -> None:
    calls: list[str] = []

    class _Adapter:
        async def spot_board(self, market: str, *, sort: str = "turnover", limit: int = 50):
            calls.append(market)
            return []

    fn = ASIAFunction()
    fn._adapter = _Adapter()  # type: ignore[assignment]
    asyncio.run(fn.execute(view="explorer", endpoint="cn_spot", region="CN A"))
    assert calls == ["CN"]


def test_board_size_reads_the_member_total_from_one_row_request(monkeypatch) -> None:
    seen = _serve(monkeypatch, lambda _r: httpx.Response(200, json=_diff_payload([_spot_row("600519", "x", 1)], total=42)))
    size = _run(EastmoneyAsiaAdapter(use_cache=False).board_size("bk0475"))
    assert size == 42
    params = seen[0].url.params
    assert params["fs"] == "b:BK0475"
    assert params["pz"] == "1"


def test_board_size_is_a_gap_when_the_provider_omits_the_total(monkeypatch) -> None:
    _serve(monkeypatch, lambda _r: httpx.Response(200, json=_diff_payload([_spot_row("600519", "x", 1)])))
    assert _run(EastmoneyAsiaAdapter(use_cache=False).board_size("BK0475")) is None


def test_board_size_is_a_gap_when_the_provider_is_down(monkeypatch) -> None:
    _serve(monkeypatch, lambda _r: httpx.Response(503))
    assert _run(EastmoneyAsiaAdapter(use_cache=False).board_size("BK0475")) is None


def test_board_size_refuses_a_malformed_board_code_without_a_request(monkeypatch) -> None:
    seen = _serve(monkeypatch, lambda _r: httpx.Response(200, json={}))
    assert _run(EastmoneyAsiaAdapter(use_cache=False).board_size("not-a-board")) is None
    assert seen == []


def test_board_sizes_keeps_each_board_and_marks_failures(monkeypatch) -> None:
    def responder(request: httpx.Request) -> httpx.Response:
        if request.url.params["fs"] == "b:BK0002":
            return httpx.Response(503)
        return httpx.Response(200, json=_diff_payload([], total=17))

    _serve(monkeypatch, responder)
    sizes = _run(EastmoneyAsiaAdapter(use_cache=False).board_sizes(["BK0001", "BK0002"]))
    assert sizes == {"BK0001": 17, "BK0002": None}


def test_boards_view_adds_constituents_only_when_asked(monkeypatch) -> None:
    board_rows = [
        {"board_code": "BK0475", "name": "Banks", "change_pct": 1.2, "up_count": 3, "down_count": 1},
        {"board_code": "BK0477", "name": "Liquor", "change_pct": -0.5, "up_count": 1, "down_count": 4},
    ]
    sized: list[list[str]] = []

    class _Adapter:
        async def board_ranking(self, kind: str = "industry", *, limit: int = 50):
            return [dict(r) for r in board_rows]

        async def board_sizes(self, codes: list[str]):
            sized.append(codes)
            return {"BK0475": 40, "BK0477": None}

    fn = ASIAFunction()
    fn._adapter = _Adapter()  # type: ignore[assignment]
    plain = asyncio.run(fn.execute(view="boards", board_kind="industry")).data
    assert sized == []
    assert "constituents" not in plain["rows"][0]

    flagged = asyncio.run(fn.execute(view="boards", board_kind="industry", with_totals=True)).data
    assert sized == [["BK0475", "BK0477"]]
    assert [r["constituents"] for r in flagged["rows"]] == [40, None]
    assert any("have no member count yet" in w for w in flagged["warnings"])


def test_board_sizes_stops_at_the_time_budget_and_keeps_the_rest_as_gaps(monkeypatch) -> None:
    """push2 is paced, so a sweep of many boards must not outlive one page load (gaps, not waits)."""
    import time

    async def slow_call(self, method, url, *, params=None, json_body=None):
        await asyncio.sleep(0.2)
        return _diff_payload([], total=9)

    monkeypatch.setattr(EastmoneyAsiaAdapter, "_call", slow_call)
    codes = [f"BK{n:04d}" for n in range(1, 41)]
    started = time.monotonic()
    sizes = _run(EastmoneyAsiaAdapter(use_cache=False).board_sizes(codes, budget_s=0.5))
    elapsed = time.monotonic() - started
    assert set(sizes) == set(codes)
    assert elapsed < 1.5
    assert any(value == 9 for value in sizes.values())
    assert any(value is None for value in sizes.values())
