"""Alpaca order lookup by id, and the local product_type sidecar for live venues.

No network: Alpaca's HTTP layer is an injected stub and the sidecar writes under a
throwaway SHOWME_HOME.
"""
from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.brokers import order_meta
from showme.brokers.alpaca import AlpacaPaperBroker
from showme.brokers.base import BrokerError, OrderStatus


def _order_payload(order_id: str = "ord-1") -> dict[str, Any]:
    return {
        "id": order_id,
        "symbol": "aapl",
        "side": "buy",
        "qty": "3",
        "type": "limit",
        "time_in_force": "day",
        "limit_price": "150",
        "status": "filled",
        "filled_qty": "3",
        "filled_avg_price": "149.5",
        "submitted_at": "2026-11-30T10:00:00Z",
    }


def _broker(handler) -> AlpacaPaperBroker:
    async def _http(method, path, query, json_body):
        return handler(method, path)

    return AlpacaPaperBroker(api_key="k", secret="s", http_call=_http)


def test_alpaca_get_order_returns_the_broker_status_for_the_id() -> None:
    seen: list[str] = []

    def handler(method: str, path: str) -> Any:
        seen.append(f"{method} {path}")
        return _order_payload("ord-1")

    order = asyncio.run(_broker(handler).get_order("ord-1"))
    assert seen == ["GET /v2/orders/ord-1"]
    assert order is not None
    assert order.id == "ord-1"
    assert order.status is OrderStatus.FILLED
    assert order.filled_quantity == 3.0
    assert order.avg_fill_price == 149.5


def test_alpaca_get_order_reports_none_when_alpaca_answers_404() -> None:
    def handler(method: str, path: str) -> Any:
        raise BrokerError("alpaca GET /v2/orders/gone: 404 {\"message\":\"order not found\"}")

    assert asyncio.run(_broker(handler).get_order("gone")) is None


def test_alpaca_get_order_other_errors_are_not_hidden() -> None:
    def handler(method: str, path: str) -> Any:
        raise BrokerError("alpaca GET /v2/orders/x: 500 boom")

    with pytest.raises(BrokerError, match="500"):
        asyncio.run(_broker(handler).get_order("x"))


def test_alpaca_get_order_needs_an_id() -> None:
    with pytest.raises(BrokerError, match="order id"):
        asyncio.run(_broker(lambda m, p: {}).get_order("  "))


@pytest.fixture()
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    return tmp_path


def test_product_type_round_trips_through_the_local_sidecar(isolated_home) -> None:
    assert order_meta.record_order_meta("alpaca-paper", "ord-1", {"product_type": "intraday"})
    assert order_meta.order_meta("alpaca-paper", "ord-1") == {"product_type": "intraday"}
    rows = order_meta.enrich_rows(
        "alpaca-paper", [{"id": "ord-1", "symbol": "AAPL"}, {"id": "ord-2", "symbol": "MSFT"}],
    )
    assert rows[0]["product_type"] == "intraday"
    assert rows[0]["product_type_source"] == "local_order_meta"
    # An order showMe did not place gets no invented product type.
    assert "product_type" not in rows[1]


def test_sidecar_is_keyed_by_broker(isolated_home) -> None:
    order_meta.record_order_meta("alpaca-paper", "ord-1", {"product_type": "margin"})
    assert order_meta.order_meta("ibkr", "ord-1") is None


def test_corrupt_sidecar_reads_as_empty_and_is_replaced_on_next_write(isolated_home) -> None:
    path = order_meta._path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert order_meta.order_meta("alpaca-paper", "ord-1") is None
    assert order_meta.record_order_meta("alpaca-paper", "ord-1", {"product_type": "delivery"})
    assert order_meta.order_meta("alpaca-paper", "ord-1") == {"product_type": "delivery"}


def test_failed_write_is_reported_not_raised(isolated_home) -> None:
    # A regular file where the state directory should be makes the write fail.
    blocker = isolated_home / "blocked"
    blocker.write_text("x", encoding="utf-8")
    import os

    os.environ["SHOWME_HOME"] = str(blocker)
    try:
        assert order_meta.record_order_meta("alpaca-paper", "ord-1", {"product_type": "delivery"}) is False
    finally:
        os.environ["SHOWME_HOME"] = str(isolated_home / "home")


def test_records_without_an_order_id_are_not_stored(isolated_home) -> None:
    assert order_meta.record_order_meta("alpaca-paper", "", {"product_type": "delivery"}) is False
