"""Crypto parity package 2: supply history (SUPH), wallet view (WLT), swap quote (SWQ).

Every network call is replaced by a fake. Fixture payloads are small hand-written
shapes used only to exercise parsers; they are not market data.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.crypto import onchain_wallet as ow
from showme.engine.data_sources.crypto import supply_history as sh
from showme.engine.functions.misc import suph as suph_mod
from showme.engine.functions.misc import swq as swq_mod
from showme.engine.functions.misc import wlt as wlt_mod
from showme.providers import _http

ADDR = "0x1111111111111111111111111111111111111111"
SOL_ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"
USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
WSOL_MINT = "So11111111111111111111111111111111111111112"


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


class _Client:
    """Placeholder for httpx.AsyncClient; the fetchers under test are patched."""


@pytest.fixture
def fake_client(monkeypatch: pytest.MonkeyPatch) -> _Client:
    client = _Client()

    async def _get_client() -> _Client:
        return client

    monkeypatch.setattr(_http, "get_client", _get_client)
    return client


# ── SUPH: supply history ────────────────────────────────────────────────────

def test_market_chart_implied_supply_is_cap_over_price_and_gaps_stay_null() -> None:
    payload = {
        "prices": [[1_700_000_000_000, 2.0], [1_700_086_400_000, 2.5], [1_700_172_800_000, 0]],
        "market_caps": [[1_700_000_000_000, 200.0], [1_700_172_800_000, 50.0]],
    }
    points = sh.parse_market_chart(payload)
    assert len(points) == 3
    assert points[0]["implied_circulating"] == pytest.approx(100.0)
    # No market cap at the second timestamp: a gap, not a zero.
    assert points[1]["implied_circulating"] is None
    assert points[1]["market_cap_usd"] is None
    # Zero price cannot divide: gap.
    assert points[2]["implied_circulating"] is None


def test_snapshot_parse_keeps_missing_supply_as_none() -> None:
    snap = sh.parse_snapshot({"name": "Testcoin", "symbol": "tc",
                              "market_data": {"circulating_supply": 10, "total_supply": None, "max_supply": None}})
    assert snap == {"name": "Testcoin", "symbol": "TC", "circulating_supply": 10.0,
                    "total_supply": None, "max_supply": None}


def test_suph_rejects_malformed_symbol_without_network(fake_client: _Client) -> None:
    result = _run(suph_mod.SUPHFunction(FunctionDeps()).execute(symbol="BTC/USD!!"))
    assert result.data["status"] == "invalid_input"
    assert result.data["series"] == []
    assert result.data["snapshot"]["burned_supply"] is None


def test_suph_execute_with_faked_coingecko(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _chart(client: Any, cg_id: str, days: str) -> Any:
        assert cg_id == "bitcoin"
        assert days == "365"
        return {"prices": [[1_700_000_000_000, 100.0]], "market_caps": [[1_700_000_000_000, 2_000.0]]}

    async def _snap(client: Any, cg_id: str) -> Any:
        return {"name": "Bitcoin", "symbol": "btc",
                "market_data": {"circulating_supply": 20.0, "total_supply": 21.0, "max_supply": 21.0}}

    monkeypatch.setattr(sh, "fetch_market_chart", _chart)
    monkeypatch.setattr(sh, "fetch_snapshot", _snap)
    result = _run(suph_mod.SUPHFunction(FunctionDeps()).execute(symbol="BTC", days="365"))
    data = result.data
    assert data["status"] == "ok"
    assert data["data_mode"] == "delayed_reference"
    assert data["series"][0]["implied_circulating"] == pytest.approx(20.0)
    assert data["snapshot"]["total_supply"] == 21.0
    assert data["snapshot"]["burned_supply"] is None
    assert result.sources == ["coingecko"]


def test_suph_unknown_asset_is_not_found(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _chart(client: Any, cg_id: str, days: str) -> Any:
        raise sh.SupplyNotFound(cg_id)

    async def _snap(client: Any, cg_id: str) -> Any:
        raise sh.SupplyNotFound(cg_id)

    monkeypatch.setattr(sh, "fetch_market_chart", _chart)
    monkeypatch.setattr(sh, "fetch_snapshot", _snap)
    result = _run(suph_mod.SUPHFunction(FunctionDeps()).execute(symbol="ZZZZ"))
    assert result.data["status"] == "not_found"


def test_suph_outage_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _chart(client: Any, cg_id: str, days: str) -> Any:
        raise httpx.ConnectError("refused")

    async def _snap(client: Any, cg_id: str) -> Any:
        return {}

    monkeypatch.setattr(sh, "fetch_market_chart", _chart)
    monkeypatch.setattr(sh, "fetch_snapshot", _snap)
    result = _run(suph_mod.SUPHFunction(FunctionDeps()).execute(symbol="ETH"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["series"] == []


# ── WLT: wallet holdings and activity ───────────────────────────────────────

def test_wallet_address_validation() -> None:
    assert ow.valid_address("ethereum", ADDR)
    assert not ow.valid_address("ethereum", "0x123")
    assert ow.valid_address("solana", SOL_ADDR)
    assert not ow.valid_address("solana", ADDR)


def test_evm_holdings_price_from_blockscout_and_gap_unpriced() -> None:
    native = {"coin_balance": str(2 * 10**18), "exchange_rate": "3000.0"}
    tokens = [
        {"token": {"address": "0xtok1", "symbol": "AAA", "decimals": "6", "exchange_rate": "2.0"},
         "value": "5000000"},
        {"token": {"address": "0xtok2", "symbol": "BBB", "decimals": "18", "exchange_rate": None},
         "value": str(3 * 10**18)},
        {"token": {"address": "0xtok3", "symbol": "SCAM", "decimals": "0", "reputation": "scam"},
         "value": "7"},
    ]
    rows = ow.parse_evm_holdings(native, tokens, "ethereum")
    eth = rows[0]
    assert eth["symbol"] == "ETH"
    assert eth["balance"] == pytest.approx(2.0)
    assert eth["usd_value"] == pytest.approx(6000.0)
    aaa = rows[1]
    assert aaa["balance"] == pytest.approx(5.0)
    assert aaa["usd_value"] == pytest.approx(10.0)
    bbb = rows[2]
    assert bbb["priced"] is False
    assert bbb["usd_value"] is None
    assert rows[3]["flagged"] is True

    priced, total = ow.share_of_priced(rows)
    assert total == pytest.approx(6010.0)
    assert priced[0]["share"] == pytest.approx(6000.0 / 6010.0)
    assert priced[2]["share"] is None  # unpriced rows never get a share


def test_evm_activity_classifies_swap_send_and_receive() -> None:
    me = ADDR
    other = "0x2222222222222222222222222222222222222222"
    txs = [
        {"hash": "0xswap", "timestamp": "2026-01-03T00:00:00Z", "from": {"hash": me}, "to": {"hash": other},
         "value": "0", "status": "ok"},
        {"hash": "0xsend", "timestamp": "2026-01-02T00:00:00Z", "from": {"hash": me}, "to": {"hash": other},
         "value": str(10**18), "status": "ok"},
        {"hash": "0xrecv", "timestamp": "2026-01-01T00:00:00Z", "from": {"hash": other}, "to": {"hash": me},
         "value": "0", "status": "error"},
    ]
    transfers = [
        {"transaction_hash": "0xswap", "from": {"hash": me}, "to": {"hash": other},
         "total": {"value": "1000000", "decimals": "6"}, "token": {"address": "0xusdc", "symbol": "USDC"}},
        {"transaction_hash": "0xswap", "from": {"hash": other}, "to": {"hash": me},
         "total": {"value": str(5 * 10**17), "decimals": "18"}, "token": {"address": "0xweth", "symbol": "WETH"}},
        {"transaction_hash": "0xrecv", "from": {"hash": other}, "to": {"hash": me},
         "total": {"value": "250000", "decimals": "6"}, "token": {"address": "0xusdc", "symbol": "USDC"}},
    ]
    rows = {r["hash"]: r for r in ow.parse_evm_activity(me, txs, transfers, "ethereum")}
    assert rows["0xswap"]["type"] == "SWAP"
    assert rows["0xsend"]["type"] == "SEND"
    # A failed transaction moves no value, so an inbound token row on it is not a receive.
    assert rows["0xrecv"]["type"] == "OTHER"
    assert rows["0xrecv"]["legs"] == []
    assert rows["0xrecv"]["status"] == "failed"
    assert rows["0xrecv"]["explorer_url"].startswith("https://etherscan.io/tx/")


def test_solana_holdings_price_only_known_mints() -> None:
    accounts = [
        {"account": {"data": {"parsed": {"info": {"mint": USDC_MINT, "tokenAmount": {"uiAmount": 12.5,
                                                                                    "amount": "12500000",
                                                                                    "decimals": 6}}}}}},
        {"account": {"data": {"parsed": {"info": {"mint": "UnknownMint111111111111111111111111111111111",
                                                  "tokenAmount": {"uiAmount": 4, "decimals": 2}}}}}},
    ]
    rows = ow.parse_sol_holdings(1.5, accounts)
    assert rows[0]["symbol"] == "SOL"
    assert rows[1]["contract"] == USDC_MINT
    ow.apply_prices(rows, {USDC_MINT: 1.0, "native": 150.0}, "coingecko")
    assert rows[0]["usd_value"] == pytest.approx(225.0)
    assert rows[1]["usd_value"] == pytest.approx(12.5)
    assert rows[2]["priced"] is False
    assert rows[2]["usd_value"] is None


def test_solana_activity_uses_owner_deltas_and_marks_unparsed_as_unclassified() -> None:
    sig = {"signature": "sig1", "blockTime": 1_700_000_000, "err": None}
    tx = {
        "transaction": {"message": {"accountKeys": [{"pubkey": SOL_ADDR}, {"pubkey": "Other111111111111111111111111111111111111111"}]}},
        "meta": {
            "preBalances": [5_000_000_000, 0],
            "postBalances": [4_000_000_000, 0],
            "preTokenBalances": [{"owner": SOL_ADDR, "mint": USDC_MINT, "uiTokenAmount": {"uiAmount": 10.0}}],
            "postTokenBalances": [{"owner": SOL_ADDR, "mint": USDC_MINT, "uiTokenAmount": {"uiAmount": 0.0}},
                                  {"owner": SOL_ADDR, "mint": WSOL_MINT, "uiTokenAmount": {"uiAmount": 2.0}}],
        },
    }
    swap = ow.parse_sol_activity(SOL_ADDR, sig, tx)
    assert swap["classified"] is True
    assert swap["type"] == "SWAP"
    unparsed = ow.parse_sol_activity(SOL_ADDR, {"signature": "sig2"}, None)
    assert unparsed["classified"] is False
    assert unparsed["type"] == "UNCLASSIFIED"


def test_wlt_invalid_address_returns_invalid_input_without_network(fake_client: _Client) -> None:
    result = _run(wlt_mod.WLTFunction(FunctionDeps()).execute(chain="ethereum", address="not-an-address"))
    assert result.data["status"] == "invalid_input"
    assert result.data["rows"] == []


def test_wlt_holdings_execute_with_faked_blockscout(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _addr(client: Any, chain: str, address: str) -> dict[str, Any]:
        return {"coin_balance": str(10**18), "exchange_rate": "2000"}

    async def _tokens(client: Any, chain: str, address: str) -> list[dict[str, Any]]:
        return []

    monkeypatch.setattr(ow, "evm_address", _addr)
    monkeypatch.setattr(ow, "evm_token_balances", _tokens)
    result = _run(wlt_mod.WLTFunction(FunctionDeps()).execute(chain="ethereum", address=ADDR, section="holdings"))
    data = result.data
    assert data["status"] == "ok"
    assert data["total_usd"] == pytest.approx(2000.0)
    assert data["unpriced_count"] == 0
    assert data["read_only"] is True
    assert result.sources == ["blockscout"]


def test_wlt_network_failure_is_explicit(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _addr(client: Any, chain: str, address: str) -> dict[str, Any]:
        raise httpx.ConnectError("down")

    async def _tokens(client: Any, chain: str, address: str) -> list[dict[str, Any]]:
        return []

    monkeypatch.setattr(ow, "evm_address", _addr)
    monkeypatch.setattr(ow, "evm_token_balances", _tokens)
    result = _run(wlt_mod.WLTFunction(FunctionDeps()).execute(chain="base", address=ADDR))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []


# ── SWQ: swap quote preview ─────────────────────────────────────────────────

def test_parse_quote_converts_units_and_keeps_route_legs() -> None:
    payload = {
        "outAmount": "2500000",
        "otherAmountThreshold": "2487500",
        "priceImpactPct": "0.02",
        "contextSlot": 123,
        "timeTaken": 0.05,
        "routePlan": [
            {"percent": 70, "swapInfo": {"label": "Venue A", "inAmount": "700000000", "outAmount": "1750000"}},
            {"percent": 30, "swapInfo": {"label": "Venue B", "inAmount": "300000000", "outAmount": "750000"}},
        ],
    }
    q = swq_mod.parse_quote(payload, dec_in=9, dec_out=6, amount=1.0)
    assert q["out_amount"] == pytest.approx(2.5)
    assert q["min_received"] == pytest.approx(2.4875)
    assert q["implied_rate"] == pytest.approx(2.5)
    assert q["price_impact_pct"] == pytest.approx(0.02)
    assert [leg["label"] for leg in q["route"]] == ["Venue A", "Venue B"]


def test_parse_quote_without_output_is_no_route() -> None:
    with pytest.raises(RuntimeError):
        swq_mod.parse_quote({"outAmount": None}, dec_in=9, dec_out=6, amount=1.0)


def test_swq_same_mint_is_invalid_without_network(fake_client: _Client) -> None:
    result = _run(swq_mod.SWQFunction(FunctionDeps()).execute(from_mint=WSOL_MINT, to_mint=WSOL_MINT, amount=1))
    assert result.data["status"] == "invalid_input"
    assert result.data["quote"] is None


def test_swq_rejects_non_positive_amount(fake_client: _Client) -> None:
    result = _run(swq_mod.SWQFunction(FunctionDeps()).execute(from_mint=WSOL_MINT, to_mint=USDC_MINT, amount=0))
    assert result.data["status"] == "invalid_input"


def test_swq_execute_with_faked_rpc_and_quote(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _decimals(client: Any, mint: str) -> int:
        return 9 if mint == WSOL_MINT else 6

    class _Resp:
        status_code = 200

        def raise_for_status(self) -> None:
            return None

        def json(self) -> Any:
            return {"outAmount": "2500000", "otherAmountThreshold": "2487500", "priceImpactPct": "0.01",
                    "routePlan": []}

    async def _fake_get(url: str, params: Any = None, **kwargs: Any) -> _Resp:
        assert params["inputMint"] == WSOL_MINT
        assert params["amount"] == str(10**9)
        assert params["slippageBps"] == "50"
        return _Resp()

    monkeypatch.setattr(swq_mod, "_decimals", _decimals)
    fake_client.get = _fake_get  # type: ignore[attr-defined]
    result = _run(swq_mod.SWQFunction(FunctionDeps()).execute(
        from_mint=WSOL_MINT, to_mint=USDC_MINT, amount=1, slippage_bps=50,
    ))
    assert result.data["status"] == "ok"
    assert result.data["quote"]["out_amount"] == pytest.approx(2.5)
    assert result.data["read_only"] is True
    assert "Nothing is signed" in result.data["methodology"]


def test_swq_no_route_is_empty_not_zero(monkeypatch: pytest.MonkeyPatch, fake_client: _Client) -> None:
    async def _decimals(client: Any, mint: str) -> int:
        return 6

    class _Resp:
        status_code = 400

        def raise_for_status(self) -> None:
            return None

        def json(self) -> Any:
            return {"error": "COULD_NOT_FIND_ANY_ROUTE"}

    async def _fake_get(url: str, params: Any = None, **kwargs: Any) -> _Resp:
        return _Resp()

    monkeypatch.setattr(swq_mod, "_decimals", _decimals)
    fake_client.get = _fake_get  # type: ignore[attr-defined]
    result = _run(swq_mod.SWQFunction(FunctionDeps()).execute(from_mint=WSOL_MINT, to_mint=USDC_MINT, amount=1))
    assert result.data["status"] == "empty"
    assert result.data["quote"] is None
    assert "COULD_NOT_FIND_ANY_ROUTE" in result.data["reason"]
