"""ASIA baskets: ``all`` (every basket quoted) and ``catalog`` (members, no quotes) modes."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.screen import asia as asia_mod
from showme.engine.functions.screen.asia import INDEX_BASKETS, ASIAFunction, BASKETS

# Index baskets (ICX rosters) are part of ``all`` and ``catalog`` alongside the regional lists.
ALL_BASKETS = {**{k: (v[0], v[1]) for k, v in BASKETS.items()}, **{k: (v[0], v[1]) for k, v in INDEX_BASKETS.items()}}


def _run(**params: Any) -> dict[str, Any]:
    return asyncio.run(ASIAFunction().execute(view="baskets", **params)).data


def _quote(last: float | None, change: float | None) -> dict[str, Any]:
    return {"last": last, "price": last, "change_pct": change, "volume": 10.0, "currency": "USD",
            "source": "yahoo_chart", "fetched_at": "2026-11-29T00:00:00+00:00"}


def test_asia_is_registered_for_the_catalog() -> None:
    assert FunctionRegistry.get("ASIA") is not None


def test_catalog_lists_every_member_without_calling_the_quote_service(monkeypatch) -> None:
    async def forbidden(symbol: str) -> dict[str, Any]:
        raise AssertionError(f"catalog must not quote {symbol}")

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", forbidden)
    data = _run(basket="catalog")
    assert data["status"] == "ok"
    expected = [(key, symbol) for key, (_label, members) in ALL_BASKETS.items() for symbol, _name in members]
    assert [(row["basket"], row["symbol"]) for row in data["rows"]] == expected
    assert all(row["last"] is None for row in data["rows"])
    assert {row["country"] for row in data["rows"]} == {"IN", "CN", "JP", "KR", "HK", "US"}
    assert {row["basket"] for row in data["rows"]} == set(ALL_BASKETS)


def test_all_quotes_every_basket_and_summarises_each(monkeypatch) -> None:
    async def fake_quote(symbol: str) -> dict[str, Any]:
        if symbol == "RELIANCE.NS":
            raise RuntimeError("upstream timeout")
        if symbol == "BABA":
            return _quote(None, None)
        return _quote(100.0, 1.0)

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", fake_quote)
    data = _run(basket="all")
    total = sum(len(members) for _label, members in ALL_BASKETS.values())
    summary = data["summary"]
    assert data["status"] == "ok"
    assert len(data["rows"]) == total
    assert summary["listed"] == total
    assert summary["priced"] == total - 2
    assert {b["basket"] for b in summary["baskets"]} == set(ALL_BASKETS)
    india = next(b for b in summary["baskets"] if b["basket"] == "india")
    assert india["listed"] == len(BASKETS["india"][1])
    assert india["priced"] == india["listed"] - 1
    reliance = next(r for r in data["rows"] if r["symbol"] == "RELIANCE.NS")
    assert reliance["last"] is None and reliance["error"] == "upstream timeout"
    assert reliance["basket_label"] == BASKETS["india"][0]
    assert data["warnings"]


def test_all_with_no_quotes_is_provider_unavailable(monkeypatch) -> None:
    async def down(symbol: str) -> dict[str, Any]:
        raise RuntimeError("no quote service")

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", down)
    data = _run(basket="all")
    assert data["status"] == "provider_unavailable"
    assert data["summary"]["priced"] == 0
    assert data["summary"]["median_change_pct"] is None


@pytest.mark.parametrize("basket", ["india", "japan"])
def test_single_basket_still_returns_only_its_rows(monkeypatch, basket: str) -> None:
    async def fake_quote(symbol: str) -> dict[str, Any]:
        return _quote(50.0, -0.5)

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", fake_quote)
    data = _run(basket=basket)
    assert {row["basket"] for row in data["rows"]} == {basket}
    assert data["summary"]["label"] == BASKETS[basket][0]
    assert data["summary"]["decliners"] == len(BASKETS[basket][1])
