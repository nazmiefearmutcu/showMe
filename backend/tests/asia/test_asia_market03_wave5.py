"""ASIA wave-5 finish (market03): board member totals are kept for a day and the boards answer counts
sized and unsized boards, so MAP and ASIA can size tiles by real constituents only. Network mocked."""

from __future__ import annotations

import asyncio
from typing import Any, Callable

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.asia import eastmoney
from showme.engine.data_sources.asia.eastmoney import EastmoneyAsiaAdapter
from showme.engine.data_sources.macro.explorer import common
from showme.engine.functions.screen.asia import ASIAFunction
from showme.manifest import load_seeds


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(eastmoney, "MIN_GAP_S", 0.0)
    monkeypatch.setattr(eastmoney, "_size_miss_until", {})
    load_seeds()
    yield


def _serve(monkeypatch, responder: Callable[[httpx.Request], httpx.Response]) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _total_payload(total: int) -> dict[str, Any]:
    return {"data": {"diff": [], "total": total}}


def _run(coro):
    return asyncio.run(coro)


def test_asia_is_registered_for_the_board_handlers() -> None:
    assert FunctionRegistry.get("ASIA") is not None


def test_board_total_is_kept_for_a_day_so_later_loads_do_not_refetch(monkeypatch) -> None:
    assert eastmoney.TTL_BOARD_SIZE_S == 24 * 3600
    seen = _serve(monkeypatch, lambda _r: httpx.Response(200, json=_total_payload(42)))
    adapter = EastmoneyAsiaAdapter(use_cache=True)
    assert _run(adapter.board_size("BK0475")) == 42
    assert _run(adapter.board_size("BK0475")) == 42
    assert len(seen) == 1


def test_boards_summary_counts_sized_and_unsized_boards(monkeypatch) -> None:
    board_rows = [
        {"board_code": "BK0475", "name": "Banks", "change_pct": 1.2, "up_count": 3, "down_count": 1},
        {"board_code": "BK0477", "name": "Liquor", "change_pct": -0.5, "up_count": 1, "down_count": 4},
        {"board_code": "BK0479", "name": "Steel", "change_pct": 0.1, "up_count": 2, "down_count": 2},
    ]

    class _Adapter:
        async def board_ranking(self, kind: str = "industry", *, limit: int = 50):
            return [dict(r) for r in board_rows]

        async def board_sizes(self, codes: list[str]):
            return {"BK0475": 40, "BK0477": None, "BK0479": 12}

    fn = ASIAFunction()
    fn._adapter = _Adapter()  # type: ignore[assignment]
    data = asyncio.run(fn.execute(view="boards", board_kind="industry", with_totals=True)).data
    assert data["summary"]["sized"] == 2
    assert data["summary"]["unsized"] == 1
    assert [r["constituents"] for r in data["rows"]] == [40, None, 12]
    assert any("left out of the size map" in w for w in data["warnings"])


def test_boards_without_totals_carry_no_size_fields(monkeypatch) -> None:
    class _Adapter:
        async def board_ranking(self, kind: str = "industry", *, limit: int = 50):
            return [{"board_code": "BK0475", "name": "Banks", "change_pct": 1.2}]

    fn = ASIAFunction()
    fn._adapter = _Adapter()  # type: ignore[assignment]
    data = asyncio.run(fn.execute(view="boards", board_kind="industry")).data
    assert "sized" not in data["summary"]
    assert "constituents" not in data["rows"][0]


def test_failed_board_count_is_not_asked_again_inside_the_miss_window(monkeypatch) -> None:
    monkeypatch.setattr(eastmoney, "_size_miss_until", {})
    seen = _serve(monkeypatch, lambda _r: httpx.Response(502))
    adapter = EastmoneyAsiaAdapter(use_cache=True)
    assert _run(adapter.board_size("BK0475")) is None
    assert _run(adapter.board_size("BK0475")) is None
    assert len(seen) == 1


def test_failed_board_count_is_asked_again_after_the_miss_window(monkeypatch) -> None:
    monkeypatch.setattr(eastmoney, "_size_miss_until", {})
    state = {"down": True}

    def responder(_r: httpx.Request) -> httpx.Response:
        if state["down"]:
            return httpx.Response(502)
        return httpx.Response(200, json=_total_payload(42))

    seen = _serve(monkeypatch, responder)
    adapter = EastmoneyAsiaAdapter(use_cache=True)
    assert _run(adapter.board_size("BK0475")) is None
    state["down"] = False
    # The miss window has passed: the board is asked again and its count is taken, not a stale gap.
    eastmoney._size_miss_until["BK0475"] = 0.0
    assert _run(adapter.board_size("BK0475")) == 42
    assert len(seen) == 2


def test_a_missing_total_is_a_gap_and_is_not_cached_as_zero(monkeypatch) -> None:
    monkeypatch.setattr(eastmoney, "_size_miss_until", {})
    _serve(monkeypatch, lambda _r: httpx.Response(200, json={"data": {"diff": []}}))
    adapter = EastmoneyAsiaAdapter(use_cache=True)
    assert _run(adapter.board_size("BK0477")) is None
