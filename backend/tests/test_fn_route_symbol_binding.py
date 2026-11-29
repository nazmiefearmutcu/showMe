"""The /api/fn executor binds a `symbol` field into the Instrument and removes
it from the params. Functions whose actions read params["symbol"] must still
receive it (QA: placing a PAPER order from the PAPR pane failed with
"symbol is required")."""
from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme import server


@pytest.fixture(autouse=True)
def _sandbox(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_DISABLE_BOTS", "1")
    import showme.quotes as quotes_mod

    async def _quote(symbol: str) -> dict:
        return {"symbol": symbol, "last": 100.0, "source": "test_fixture", "fetched_at": "2026-11-29T00:00:00+00:00"}

    monkeypatch.setattr(quotes_mod, "fetch_quote_snapshot", _quote)


def _run(code: str, params: dict[str, Any]) -> dict[str, Any]:
    result = asyncio.run(server._execute_showme_function(code, dict(params)))
    payload = result.to_dict() if hasattr(result, "to_dict") else result
    return payload["data"]


def test_papr_order_through_the_executor_keeps_its_symbol():
    created = _run("PAPR", {"action": "create", "name": "Route QA", "starting_cash": 10000})
    assert created["status"] == "created", created
    data = _run("PAPR", {"action": "order", "portfolio": "Route QA", "symbol": "AAPL", "side": "buy",
                         "quantity": 2, "order_type": "market"})
    assert data.get("reason") != "symbol is required", data
    assert data["status"] != "invalid_request", data


def test_alrt_symbol_and_threshold_form_through_the_executor():
    data = _run("ALRT", {"action": "add", "symbol": "AAPL", "field": "price", "op": ">", "threshold": 200})
    assert "requires a condition, or a symbol and threshold" not in str(data.get("reason") or ""), data
