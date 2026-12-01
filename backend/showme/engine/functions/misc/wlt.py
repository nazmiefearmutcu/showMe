"""WLT - read-only wallet view for one public address (holdings and activity).

Works without any key or wallet connection. Nothing is signed or sent.

* ethereum / base: Blockscout v2 (keyless) for balances, token balances,
  transactions and token transfers.
* solana: public JSON-RPC for SOL and SPL token accounts and signatures;
  activity classification parses the newest SOLANA_TX_SAMPLE transactions.

Honesty: a holding without an independent USD price is unpriced and excluded
from the portfolio share; a transaction that was not parsed is OTHER with
classified=False. Every response carries as_of, source and data_mode.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.crypto import onchain_wallet as ow

SECTIONS = ("holdings", "activity")
ACTIVITY_TYPES = ("SWAP", "SEND", "RECEIVE", "OTHER", "UNCLASSIFIED")


@FunctionRegistry.register
class WLTFunction(BaseFunction):
    code = "WLT"
    name = "Wallet"
    asset_classes = (AssetClass.CRYPTO,)
    category = "misc"
    description = "Public wallet read: on-chain holdings with USD value and share, and classified activity. Read-only."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        chain = str(params.get("chain") or "ethereum").strip().lower()
        if chain not in ow.CHAINS:
            chain = "ethereum"
        section = str(params.get("section") or "holdings").strip().lower()
        if section not in SECTIONS:
            section = "holdings"
        address = str(params.get("address") or "").strip()
        timeout = float(params.get("timeout", 15) or 15)
        as_of = datetime.now(timezone.utc).isoformat()

        if not address or not ow.valid_address(chain, address):
            return _result(section=section, chain=chain, address=address, status="invalid_input", as_of=as_of,
                           reason=_format_hint(chain))
        try:
            if section == "holdings":
                payload = await asyncio.wait_for(self._holdings(chain, address), timeout=timeout)
            else:
                payload = await asyncio.wait_for(self._activity(chain, address), timeout=timeout)
        except httpx.HTTPStatusError as e:
            if e.response.status_code == 404:
                payload = {"status": "empty", "section": section, "rows": [], "source": [],
                           "reason": "The chain indexer has no record of this address."}
            else:
                return _result(section=section, chain=chain, address=address, status="provider_unavailable",
                               as_of=as_of, reason=f"Wallet data unavailable: HTTP {e.response.status_code}")
        except Exception as e:  # noqa: BLE001 - network or provider failure
            return _result(section=section, chain=chain, address=address, status="provider_unavailable",
                           as_of=as_of, reason=f"Wallet data unavailable: {str(e) or type(e).__name__}")
        return _result(chain=chain, address=address, as_of=as_of, **payload)

    async def _holdings(self, chain: str, address: str) -> dict[str, Any]:
        from showme.providers._http import get_client

        client = await get_client()
        if chain != "solana":
            native, tokens = await asyncio.gather(
                ow.evm_address(client, chain, address), ow.evm_token_balances(client, chain, address),
            )
            rows = ow.parse_evm_holdings(native, tokens, chain)
            source = ["blockscout"]
            price_notes: list[str] = []
            # Blockscout's exchange_rate is null for many tokens; the keyless CoinGecko token price fills those gaps.
            if any(not r["priced"] for r in rows):
                prices, native_usd = await ow.evm_prices_coingecko(
                    client, chain, [r["contract"] for r in rows if not r["priced"]], notes=price_notes,
                )
                if native_usd is not None:
                    prices = {**prices, "native": native_usd}
                ow.apply_prices(rows, prices, "coingecko")
                if any(r["price_source"] == "coingecko" for r in rows):
                    source.append("coingecko")
        else:
            balance, accounts = await asyncio.gather(
                ow.sol_balance(client, address), ow.sol_token_accounts(client, address),
            )
            rows = ow.parse_sol_holdings(balance, accounts)
            contracts = [r["contract"] for r in rows]
            price_notes = []
            prices, sol_price = await ow.solana_prices(client, contracts, notes=price_notes)
            if sol_price is not None:
                prices = {**prices, "native": sol_price}
            ow.apply_prices(rows, prices, "coingecko")
            source = ["solana_rpc", "coingecko"]
        rows, total = ow.share_of_priced(rows)
        rows.sort(key=lambda r: (r["usd_value"] is None, -(r["usd_value"] or 0.0), -(r["balance"] or 0.0)))
        priced = sum(1 for r in rows if r["priced"])
        status = "ok" if rows else "empty"
        return {
            "status": status,
            "section": "holdings",
            "rows": rows,
            "source": source,
            "total_usd": total if priced else None,
            "priced_count": priced,
            "unpriced_count": len(rows) - priced,
            "flagged_count": sum(1 for r in rows if r.get("flagged")),
            # Tokens only (the native coin has no contract to verify). Unknown means the provider sent no flag.
            "verified_count": sum(1 for r in rows if r.get("contract") != "native" and r.get("verified") is True),
            "unverified_count": sum(1 for r in rows if r.get("contract") != "native" and r.get("verified") is False),
            "verification_unknown_count": sum(
                1 for r in rows if r.get("contract") != "native" and r.get("verified") is None
            ),
            "reason": None if rows else "No token or native balance was found for this address on this chain.",
            "price_notes": price_notes,
            "methodology": _HOLDINGS_METHOD,
        }

    async def _activity(self, chain: str, address: str) -> dict[str, Any]:
        from showme.providers._http import get_client

        client = await get_client()
        if chain != "solana":
            txs, transfers = await asyncio.gather(
                ow.evm_transactions(client, chain, address), ow.evm_token_transfers(client, chain, address),
            )
            rows = ow.parse_evm_activity(address, txs, transfers, chain)
            source = ["blockscout"]
        else:
            sigs = await ow.sol_signatures(client, address, limit=20)
            sample = sigs[: ow.SOLANA_TX_SAMPLE]
            fetched = await asyncio.gather(
                *(ow.sol_transaction(client, str(s.get("signature") or "")) for s in sample),
                return_exceptions=True,
            )
            rows = []
            for sig, tx in zip(sample, fetched, strict=False):
                rows.append(ow.parse_sol_activity(address, sig, None if isinstance(tx, BaseException) else tx))
            for sig in sigs[ow.SOLANA_TX_SAMPLE:]:
                rows.append(ow.parse_sol_activity(address, sig, None))
            source = ["solana_rpc"]
        counts = {t: sum(1 for r in rows if r["type"] == t) for t in ACTIVITY_TYPES}
        return {
            "status": "ok" if rows else "empty",
            "section": "activity",
            "rows": rows,
            "source": source,
            "type_counts": counts,
            "unclassified_count": sum(1 for r in rows if not r.get("classified")),
            "reason": None if rows else "No transactions were found for this address.",
            "methodology": _ACTIVITY_METHOD,
        }


_HOLDINGS_METHOD = (
    "WLT reads a public address without a key. EVM balances come from Blockscout (the native coin and ERC-20 "
    "tokens); USD prices are Blockscout's exchange_rate, and holdings Blockscout does not price are priced from "
    "keyless CoinGecko when CoinGecko knows the contract. Solana reads SOL and SPL token accounts (Token and Token-2022 programs) over public RPC "
    "and prices them from keyless CoinGecko, one token per request (its keyless limit). A holding with no independent price is unpriced, excluded from the "
    "portfolio share, and never valued at zero. Share is the holding's USD value over the priced total."
)
_ACTIVITY_METHOD = (
    "Each transaction is classified from its own balance legs for the address: outgoing and incoming legs in "
    "different assets are SWAP, outgoing only is SEND, incoming only is RECEIVE, anything else is OTHER. EVM uses "
    "Blockscout transactions and token transfers. Solana classifies only the newest transactions sampled over "
    "public RPC; the rest are listed as UNCLASSIFIED with classified=false (not OTHER). Swap prices are not inferred."
)


def _format_hint(chain: str) -> str:
    if chain == "solana":
        return "Enter a Solana public address (base58, 32 to 44 characters)."
    return f"Enter a {chain} public address (0x followed by 40 hex characters)."


def _result(*, section: str, chain: str, address: str, as_of: str, status: str = "ok",
            reason: str | None = None, **extra: Any) -> FunctionResult:
    # "empty" is a real answer from the indexer (no balance or no transaction), so it is live data.
    live = status in ("ok", "empty")
    data_mode = "delayed_reference" if live else ("not_configured" if status in
                                                  {"provider_unavailable", "invalid_input"} else "cached_snapshot")
    rows = extra.pop("rows", [])
    data = {
        "status": status,
        "data_mode": data_mode,
        "section": section,
        "chain": chain,
        "address": address,
        "as_of": as_of,
        "reason": reason,
        "rows": rows,
        "source": extra.pop("source", []),
        "read_only": True,
        **extra,
    }
    if section == "holdings":
        data["cards"] = [
            {"key": "total_usd", "label": "Priced total", "value": extra.get("total_usd"), "unit": "USD"},
            {"key": "priced", "label": "Priced", "value": extra.get("priced_count")},
            {"key": "unpriced", "label": "Unpriced", "value": extra.get("unpriced_count")},
        ]
    warnings = [reason] if reason and status != "ok" and status != "empty" else []
    return FunctionResult(
        code="WLT",
        instrument=None,
        data=data,
        # Only providers that answered are listed; a refused or invalid request names none.
        sources=list(data["source"]) if status in ("ok", "empty") else [],
        warnings=warnings,
        metadata={"chain": chain, "section": section, "rows": len(rows)},
    )


__all__ = ["SECTIONS", "WLTFunction"]
