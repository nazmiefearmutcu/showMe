"""Polymarket open-orders blotter — signed-account state. No network is used.

The blotter's account state rides on the POLY payload (``data.account``), so
no second function is added to the registry. Gamma is stood in with
httpx.MockTransport, the same way test_poly_status_filters does.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx

from showme.engine.data_sources.alt.polymarket_account import (
    CREDENTIAL_ENV_VARS,
    account_state,
)
from showme.engine.data_sources.alt.polymarket_adapter import PolymarketAdapter
from showme.engine.functions.misc.poly import POLYFunction

SECRET_KEY = "pmk-SECRET-KEY-VALUE-1234"
SECRET_SECRET = "pmk-SECRET-SIGNING-VALUE-5678"
SECRET_PASS = "pmk-SECRET-PASSPHRASE-9012"

MARKET = {
    "id": "open-one",
    "slug": "open-one",
    "question": "Question open-one?",
    "closed": False,
    "active": True,
    "endDate": "2099-01-01T00:00:00Z",
    "liquidity": "50000",
    "volume": "90000",
    "outcomes": '["Yes", "No"]',
    "outcomePrices": '["0.6", "0.4"]',
    "umaResolutionStatus": None,
}


def _gamma(request: httpx.Request) -> httpx.Response:
    if int(request.url.params.get("offset", "0")) > 0:
        return httpx.Response(200, json=[])
    return httpx.Response(200, json=[MARKET])


def _poly_payload(monkeypatch, env: dict[str, str]):
    for name in CREDENTIAL_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    async def run():
        adapter = PolymarketAdapter()
        async with httpx.AsyncClient(transport=httpx.MockTransport(_gamma)) as client:
            adapter._client = client
            return await POLYFunction(SimpleNamespace(polymarket=adapter)).execute(
                status="open", min_liquidity_usd=0
            )

    return asyncio.run(run())


def test_no_credentials_reports_not_connected_with_every_variable_missing():
    state = account_state({})
    assert state["status"] == "not_connected"
    assert state["connected"] is False
    assert state["credentials_present"] == []
    assert state["missing"] == list(CREDENTIAL_ENV_VARS)
    assert "signed Polymarket account" in state["reason"]


def test_partial_credentials_name_only_the_missing_variables():
    state = account_state({"POLYMARKET_API_KEY": SECRET_KEY})
    assert state["status"] == "not_connected"
    assert state["credentials_present"] == ["POLYMARKET_API_KEY"]
    assert state["missing"] == ["POLYMARKET_API_SECRET", "POLYMARKET_API_PASSPHRASE"]


def test_blank_credential_counts_as_missing():
    state = account_state(
        {
            "POLYMARKET_API_KEY": "   ",
            "POLYMARKET_API_SECRET": SECRET_SECRET,
            "POLYMARKET_API_PASSPHRASE": SECRET_PASS,
        }
    )
    assert state["status"] == "not_connected"
    assert "POLYMARKET_API_KEY" in state["missing"]


def test_all_credentials_present_still_lists_no_orders_honestly():
    state = account_state(
        {
            "POLYMARKET_API_KEY": SECRET_KEY,
            "POLYMARKET_API_SECRET": SECRET_SECRET,
            "POLYMARKET_API_PASSPHRASE": SECRET_PASS,
        }
    )
    assert state["status"] == "signed_listing_unavailable"
    assert state["connected"] is False
    assert state["missing"] == []
    assert "does not sign" in state["reason"]


def test_reason_never_promises_a_connection_from_credentials_alone():
    # Setting the three credentials does not connect showMe: order listing is
    # not implemented, so the copy must not tell users that it will connect.
    not_connected = account_state({}).get("reason", "")
    assert "to connect" not in not_connected.lower()
    all_set = account_state(
        {
            "POLYMARKET_API_KEY": SECRET_KEY,
            "POLYMARKET_API_SECRET": SECRET_SECRET,
            "POLYMARKET_API_PASSPHRASE": SECRET_PASS,
        }
    )
    assert all_set["connected"] is False
    assert "does not sign" in all_set["reason"]
    assert "to connect" not in all_set["reason"].lower()


def test_open_orders_is_a_gap_never_an_empty_list():
    state = account_state({})
    assert state["open_orders"] is None
    assert state["as_of"]


def test_credential_values_never_appear_in_the_state():
    env = {
        "POLYMARKET_API_KEY": SECRET_KEY,
        "POLYMARKET_API_SECRET": SECRET_SECRET,
        "POLYMARKET_API_PASSPHRASE": SECRET_PASS,
    }
    dumped = json.dumps(account_state(env))
    for value in (SECRET_KEY, SECRET_SECRET, SECRET_PASS):
        assert value not in dumped


def test_poly_payload_carries_the_account_block_without_credentials(monkeypatch):
    result = _poly_payload(
        monkeypatch,
        {
            "POLYMARKET_API_KEY": SECRET_KEY,
            "POLYMARKET_API_SECRET": SECRET_SECRET,
            "POLYMARKET_API_PASSPHRASE": SECRET_PASS,
        },
    )
    account = result.data["account"]
    assert account["status"] == "signed_listing_unavailable"
    assert account["open_orders"] is None
    assert account["connected"] is False
    assert SECRET_KEY not in json.dumps(result.data, default=str)
    assert SECRET_SECRET not in json.dumps(result.data, default=str)


def test_poly_payload_reports_not_connected_by_default(monkeypatch):
    result = _poly_payload(monkeypatch, {})
    assert result.data["account"]["status"] == "not_connected"
    assert result.data["account"]["missing"] == list(CREDENTIAL_ENV_VARS)
    # The market list is unaffected by the account state.
    assert [m["slug"] for m in result.data["markets"]] == ["open-one"]
