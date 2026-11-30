"""Read-only on-chain wallet data for a public address. Nothing is signed.

Keyless sources only:
    EVM (ethereum, base)  Blockscout v2 API, e.g. https://eth.blockscout.com/api/v2
    Solana                public JSON-RPC, https://api.mainnet-beta.solana.com
    Prices                CoinGecko keyless simple/price and simple/token_price

Parsers are pure. A missing field is None (a gap), never zero. A holding the
provider does not price is reported as unpriced, never valued at zero.
"""

from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Any

import httpx

EVM_CHAINS: dict[str, dict[str, str]] = {
    "ethereum": {
        "api": "https://eth.blockscout.com/api/v2",
        "explorer": "https://etherscan.io/tx/",
        "native": "ETH",
        "native_name": "Ether",
        "coingecko_platform": "ethereum",
    },
    "base": {
        "api": "https://base.blockscout.com/api/v2",
        "explorer": "https://basescan.org/tx/",
        "native": "ETH",
        "native_name": "Ether",
        "coingecko_platform": "base",
    },
}
SOLANA: dict[str, str] = {
    "rpc": "https://api.mainnet-beta.solana.com",
    "explorer": "https://solscan.io/tx/",
    "native": "SOL",
    "native_name": "Solana",
    "token_program": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    # Token-2022 (token extensions) mints live under their own program; holdings read both.
    "token2022_program": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
}
CHAINS = ("ethereum", "base", "solana")
COINGECKO = "https://api.coingecko.com/api/v3"
# The keyless CoinGecko API prices one contract per token_price request (more answers HTTP 400,
# checked live 2026-11-30) and allows only a few calls a minute, so each read looks up at most
# COINGECKO_TOKEN_LOOKUPS contracts and reuses answers for COINGECKO_PRICE_TTL_S seconds.
COINGECKO_TOKEN_LOOKUPS = 8
COINGECKO_PRICE_TTL_S = 300.0
_token_price_cache: dict[tuple[str, str], tuple[float, float | None]] = {}
SOLANA_TX_SAMPLE = 10  # getTransaction calls per activity request (keyless RPC budget)
SOL_FEE_NOISE = 0.001  # SOL deltas at or below this are fee noise, not a transfer leg

_EVM_ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")
_SOL_ADDR = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")


def valid_address(chain: str, address: str) -> bool:
    if chain == "solana":
        return bool(_SOL_ADDR.match(address or ""))
    return bool(_EVM_ADDR.match(address or ""))


def _num(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if out != out or out in (float("inf"), float("-inf")):
        return None
    return out


def _scaled(raw: Any, decimals: Any) -> float | None:
    """Raw integer amount in base units to a human amount."""
    value = _num(raw)
    dec = _num(decimals)
    if value is None or dec is None or dec < 0:
        return None
    return value / (10 ** int(dec))


def _items(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, dict) and isinstance(payload.get("items"), list):
        return [i for i in payload["items"] if isinstance(i, dict)]
    if isinstance(payload, list):
        return [i for i in payload if isinstance(i, dict)]
    return []


def _iso(block_time: Any) -> str | None:
    ts = _num(block_time)
    if ts is None:
        return None
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


# ── EVM (Blockscout) fetchers ────────────────────────────────────────────────

async def evm_address(client: httpx.AsyncClient, chain: str, address: str) -> dict[str, Any]:
    r = await client.get(f"{EVM_CHAINS[chain]['api']}/addresses/{address}")
    r.raise_for_status()
    body = r.json()
    return body if isinstance(body, dict) else {}


async def evm_token_balances(client: httpx.AsyncClient, chain: str, address: str) -> list[dict[str, Any]]:
    r = await client.get(f"{EVM_CHAINS[chain]['api']}/addresses/{address}/token-balances")
    r.raise_for_status()
    return _items(r.json())


async def evm_transactions(client: httpx.AsyncClient, chain: str, address: str) -> list[dict[str, Any]]:
    r = await client.get(f"{EVM_CHAINS[chain]['api']}/addresses/{address}/transactions")
    r.raise_for_status()
    return _items(r.json())


async def evm_token_transfers(client: httpx.AsyncClient, chain: str, address: str) -> list[dict[str, Any]]:
    r = await client.get(f"{EVM_CHAINS[chain]['api']}/addresses/{address}/token-transfers")
    r.raise_for_status()
    return _items(r.json())


def parse_evm_holdings(native: dict[str, Any], tokens: list[dict[str, Any]], chain: str) -> list[dict[str, Any]]:
    """Native coin plus ERC-20 balances. Blockscout's exchange_rate is the USD price.

    Zero balances are not holdings and are left out.
    """
    rows: list[dict[str, Any]] = []
    native_bal = _scaled(native.get("coin_balance"), 18)
    if native_bal is not None and native_bal > 0:
        rate = _price(native.get("exchange_rate"))
        rows.append(_holding(
            symbol=EVM_CHAINS[chain]["native"], name=EVM_CHAINS[chain]["native_name"], contract="native",
            balance=native_bal, price=rate, price_source="blockscout" if rate is not None else None,
        ))
    for item in tokens:
        token = item.get("token") if isinstance(item.get("token"), dict) else {}
        raw = _num(item.get("value"))
        bal = _scaled(item.get("value"), token.get("decimals"))
        if raw is None or raw <= 0:
            continue
        rate = _price(token.get("exchange_rate"))
        contract = str(token.get("address") or token.get("address_hash") or "")
        flagged = str(token.get("reputation") or "").lower() == "scam"
        verified = _verified(token)
        if bal is None:
            # The balance is real but its size is unknown without decimals: a gap, never dropped and never zero.
            rows.append(_holding(
                symbol=str(token.get("symbol") or "") or None, name=token.get("name"), contract=contract,
                balance=None, price=None, price_source=None, flagged=flagged, verified=verified,
            ))
            continue
        rows.append(_holding(
            symbol=str(token.get("symbol") or "") or None,
            name=token.get("name"),
            contract=contract,
            balance=bal,
            price=rate,
            price_source="blockscout" if rate is not None else None,
            flagged=flagged,
            verified=verified,
        ))
    return rows


def _price(value: Any) -> float | None:
    """A usable USD price: finite and above zero. Zero or missing is no price (a gap), never a $0 value."""
    price = _num(value)
    return price if price is not None and price > 0 else None


def parse_evm_activity(address: str, txs: list[dict[str, Any]], transfers: list[dict[str, Any]],
                       chain: str) -> list[dict[str, Any]]:
    """One row per transaction hash, classified from its native and token legs."""
    addr = address.lower()
    native = EVM_CHAINS[chain]["native"]
    legs: dict[str, list[dict[str, Any]]] = {}
    meta: dict[str, dict[str, Any]] = {}
    for tx in txs:
        h = str(tx.get("hash") or "").lower()
        if not h:
            continue
        failed = str(tx.get("status") or "").lower() == "error"
        meta[h] = {"timestamp": tx.get("timestamp"), "status": "failed" if failed else "ok"}
        value = _scaled(tx.get("value"), 18)
        if not value or failed:
            # A failed transaction moves no value: it is listed, never classified as a transfer.
            continue
        if _addr(tx.get("from")) == addr:
            legs.setdefault(h, []).append(_leg("out", native, value, "native"))
        elif _addr(tx.get("to")) == addr:
            legs.setdefault(h, []).append(_leg("in", native, value, "native"))
    for t in transfers:
        h = str(t.get("transaction_hash") or "").lower()
        total = t.get("total") if isinstance(t.get("total"), dict) else {}
        amount = _scaled(total.get("value"), total.get("decimals"))
        if not h or amount is None:
            continue
        token = t.get("token") if isinstance(t.get("token"), dict) else {}
        symbol = str(token.get("symbol") or "") or "?"
        contract = str(token.get("address") or token.get("address_hash") or "")
        meta.setdefault(h, {"timestamp": t.get("timestamp"), "status": "ok"})
        if meta[h].get("status") == "failed":
            continue
        frm = _addr(t.get("from"))
        to = _addr(t.get("to"))
        if frm == addr and to != addr:
            legs.setdefault(h, []).append(_leg("out", symbol, amount, contract))
        elif to == addr and frm != addr:
            legs.setdefault(h, []).append(_leg("in", symbol, amount, contract))
    return _rows(legs, meta, chain)


# ── Solana (JSON-RPC) fetchers ───────────────────────────────────────────────

async def sol_rpc(client: httpx.AsyncClient, method: str, params: list[Any]) -> Any:
    r = await client.post(SOLANA["rpc"], json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    r.raise_for_status()
    body = r.json()
    if not isinstance(body, dict):
        return None
    if body.get("error"):
        message = body["error"].get("message") if isinstance(body["error"], dict) else None
        raise RuntimeError(str(message or "rpc error"))
    return body.get("result")


async def sol_balance(client: httpx.AsyncClient, address: str) -> float | None:
    result = await sol_rpc(client, "getBalance", [address])
    return _scaled((result or {}).get("value"), 9) if isinstance(result, dict) else None


async def sol_token_accounts(client: httpx.AsyncClient, address: str) -> list[dict[str, Any]]:
    """Token accounts under the SPL Token program and the Token-2022 program, in that order."""
    out: list[dict[str, Any]] = []
    for program in (SOLANA["token_program"], SOLANA["token2022_program"]):
        result = await sol_rpc(client, "getTokenAccountsByOwner", [
            address, {"programId": program}, {"encoding": "jsonParsed"},
        ])
        value = (result or {}).get("value") if isinstance(result, dict) else None
        out.extend(a for a in value or [] if isinstance(a, dict))
    return out


async def sol_signatures(client: httpx.AsyncClient, address: str, limit: int = 20) -> list[dict[str, Any]]:
    result = await sol_rpc(client, "getSignaturesForAddress", [address, {"limit": limit}])
    return [s for s in (result or []) if isinstance(s, dict)]


async def sol_transaction(client: httpx.AsyncClient, signature: str) -> dict[str, Any] | None:
    result = await sol_rpc(client, "getTransaction", [
        signature, {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0},
    ])
    return result if isinstance(result, dict) else None


def parse_sol_holdings(sol_balance_value: float | None, accounts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """SOL plus SPL balances. Several token accounts for one mint are summed into one holding.

    Zero balances are not holdings and are left out.
    """
    rows: list[dict[str, Any]] = []
    if sol_balance_value is not None and sol_balance_value > 0:
        rows.append(_holding(symbol=SOLANA["native"], name=SOLANA["native_name"], contract="native",
                             balance=sol_balance_value, price=None, price_source=None))
    by_mint: dict[str, float] = {}
    for acc in accounts:
        info = _sol_info(acc)
        amount = info.get("tokenAmount") if isinstance(info.get("tokenAmount"), dict) else {}
        balance = _num(amount.get("uiAmount"))
        if balance is None:
            balance = _scaled(amount.get("amount"), amount.get("decimals"))
        mint = str(info.get("mint") or "")
        if balance is None or not mint:
            continue
        by_mint[mint] = by_mint.get(mint, 0.0) + balance
    for mint, balance in by_mint.items():
        if balance <= 0:
            continue
        rows.append(_holding(symbol=None, name=None, contract=mint, balance=balance, price=None, price_source=None))
    return rows


def parse_sol_activity(address: str, signature: dict[str, Any], tx: dict[str, Any] | None) -> dict[str, Any]:
    """One Solana transaction classified from owner-scoped SOL and token deltas.

    Without the parsed transaction (beyond the sampled count) the row is
    reported as UNCLASSIFIED with classified=False, never guessed as OTHER.
    """
    sig = str(signature.get("signature") or "")
    legs: list[dict[str, Any]] = []
    if tx is not None:
        meta = tx.get("meta") if isinstance(tx.get("meta"), dict) else {}
        message = (tx.get("transaction") or {}).get("message") if isinstance(tx.get("transaction"), dict) else {}
        keys = [_pubkey(k) for k in (message or {}).get("accountKeys") or []]
        pre_b = meta.get("preBalances") or []
        post_b = meta.get("postBalances") or []
        if address in keys:
            i = keys.index(address)
            if i < len(pre_b) and i < len(post_b):
                pre, post = _num(pre_b[i]), _num(post_b[i])
                if pre is not None and post is not None:
                    delta = (post - pre) / 1e9
                    if abs(delta) > SOL_FEE_NOISE:
                        legs.append(_leg("out" if delta < 0 else "in", SOLANA["native"], abs(delta), "native"))
        deltas: dict[str, float] = {}
        for side, sign in (("preTokenBalances", -1.0), ("postTokenBalances", 1.0)):
            for bal in meta.get(side) or []:
                if not isinstance(bal, dict) or bal.get("owner") != address:
                    continue
                ui = _num((bal.get("uiTokenAmount") or {}).get("uiAmount"))
                mint = str(bal.get("mint") or "")
                if ui is None or not mint:
                    continue
                deltas[mint] = deltas.get(mint, 0.0) + sign * ui
        for mint, delta in deltas.items():
            if abs(delta) < 1e-12:
                continue
            legs.append(_leg("out" if delta < 0 else "in", mint[:6] + "…", abs(delta), mint))
    classified = tx is not None
    return {
        "hash": sig,
        "timestamp": _iso(signature.get("blockTime")),
        "status": "failed" if signature.get("err") else "ok",
        "classified": classified,
        "legs": legs,
        "type": _classify(legs) if classified else "UNCLASSIFIED",
        "chain": "solana",
        "explorer_url": f"{SOLANA['explorer']}{sig}",
    }


# ── shared helpers ───────────────────────────────────────────────────────────

def _classify(legs: list[dict[str, Any]]) -> str:
    outs = {l["contract"] for l in legs if l["direction"] == "out"}
    ins = {l["contract"] for l in legs if l["direction"] == "in"}
    if outs and ins and outs != ins:
        return "SWAP"
    if outs and not ins:
        return "SEND"
    if ins and not outs:
        return "RECEIVE"
    return "OTHER"


def _rows(legs: dict[str, list[dict[str, Any]]], meta: dict[str, dict[str, Any]], chain: str) -> list[dict[str, Any]]:
    """Every transaction the address took part in is listed, including those with no value legs (OTHER)."""
    explorer = EVM_CHAINS[chain]["explorer"]
    out: list[dict[str, Any]] = []
    for h in dict.fromkeys([*legs.keys(), *meta.keys()]):
        leg_list = legs.get(h, [])
        m = meta.get(h, {})
        out.append({
            "hash": h,
            "timestamp": m.get("timestamp"),
            "status": m.get("status", "ok"),
            "classified": True,
            "legs": leg_list,
            "type": _classify(leg_list),
            "chain": chain,
            "explorer_url": f"{explorer}{h}",
        })
    out.sort(key=lambda r: r.get("timestamp") or "", reverse=True)
    return out


def _leg(direction: str, symbol: str, amount: float, contract: str) -> dict[str, Any]:
    return {"direction": direction, "symbol": symbol, "amount": amount, "contract": contract}


def _verified(token: dict[str, Any]) -> bool | None:
    """Blockscout token verification. True/False when the payload states it, else None (unknown).

    The token-balances payload carries no verification flag today, so most tokens read as unknown.
    ``reputation`` (ok / scam) is a separate signal and is not treated as verification.
    """
    for key in ("is_verified", "verified"):
        value = token.get(key)
        if isinstance(value, bool):
            return value
    return None


def _holding(*, symbol: str | None, name: str | None, contract: str, balance: float | None,
             price: float | None, price_source: str | None, flagged: bool = False,
             verified: bool | None = None) -> dict[str, Any]:
    usd = round(balance * price, 2) if price is not None and balance is not None else None
    return {
        "symbol": symbol,
        "name": name,
        "contract": contract,
        "balance": balance,
        "price_usd": price,
        "usd_value": usd,
        "price_source": price_source,
        "priced": price is not None,
        "flagged": flagged,
        "verified": verified,
        "share": None,
    }


def _addr(node: Any) -> str:
    if isinstance(node, dict):
        return str(node.get("hash") or "").lower()
    return str(node or "").lower()


def _pubkey(node: Any) -> str:
    if isinstance(node, dict):
        return str(node.get("pubkey") or "")
    return str(node or "")


def _sol_info(acc: dict[str, Any]) -> dict[str, Any]:
    account = acc.get("account") if isinstance(acc.get("account"), dict) else {}
    data = account.get("data") if isinstance(account.get("data"), dict) else {}
    parsed = data.get("parsed") if isinstance(data.get("parsed"), dict) else {}
    info = parsed.get("info")
    return info if isinstance(info, dict) else {}


def apply_prices(rows: list[dict[str, Any]], prices: dict[str, float], source: str) -> list[dict[str, Any]]:
    """Price Solana rows from a contract -> USD map. Rows already priced are kept."""
    for r in rows:
        if r["priced"]:
            continue
        price = prices.get(r["contract"])
        if price is not None:
            r["price_usd"] = price
            r["usd_value"] = round(r["balance"] * price, 2)
            r["price_source"] = source
            r["priced"] = True
    return rows


def share_of_priced(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], float]:
    """Portfolio share among priced rows. Unpriced rows keep share None."""
    total = sum(r["usd_value"] for r in rows if r.get("usd_value") is not None)
    for r in rows:
        if r.get("usd_value") is not None and total > 0:
            r["share"] = r["usd_value"] / total
    return rows, round(total, 2)


def clear_price_cache() -> None:
    """Forget cached CoinGecko token prices (test seam)."""
    _token_price_cache.clear()


async def _coingecko_token_prices(client: httpx.AsyncClient, platform: str, contracts: list[str],
                                  notes: list[str] | None) -> dict[str, float]:
    """Keyless CoinGecko token prices, one contract per request.

    A contract CoinGecko does not index, or any failed call, is a gap. Contracts past the per-read
    cap, or left after a rate-limit answer, are not looked up, and ``notes`` says how many and why.
    """
    prices: dict[str, float] = {}
    now = time.monotonic()
    looked_up = 0
    skipped = 0
    limited = 0
    for contract in dict.fromkeys(contracts):
        key = (platform, contract.lower())
        hit = _token_price_cache.get(key)
        if hit is not None and now - hit[0] < COINGECKO_PRICE_TTL_S:
            if hit[1] is not None:
                prices[contract] = hit[1]
            continue
        if limited:
            limited += 1
            continue
        if looked_up >= COINGECKO_TOKEN_LOOKUPS:
            skipped += 1
            continue
        looked_up += 1
        try:
            r = await client.get(f"{COINGECKO}/simple/token_price/{platform}",
                                 params={"contract_addresses": contract, "vs_currencies": "usd"})
        except Exception:  # noqa: BLE001 - a failed lookup is a gap for this token
            continue
        if r.status_code == 429:
            limited = 1
            continue
        if r.status_code != 200:
            continue
        try:
            body = r.json()
        except ValueError:
            continue
        price: float | None = None
        if isinstance(body, dict):
            for echoed, entry in body.items():
                if str(echoed).lower() == contract.lower() and isinstance(entry, dict):
                    price = _price(entry.get("usd"))
        _token_price_cache[key] = (now, price)
        if price is not None:
            prices[contract] = price
    if notes is not None:
        if skipped:
            notes.append(f"{skipped} token{'s' if skipped != 1 else ''} not looked up: the keyless CoinGecko API "
                         f"prices one token per request, so each read looks up at most {COINGECKO_TOKEN_LOOKUPS}; "
                         "they stay unpriced until a later read reaches them.")
        if limited:
            notes.append(f"CoinGecko's keyless rate limit was reached; {limited} token{'s' if limited != 1 else ''} "
                         "were not priced on this read.")
    return prices


async def solana_prices(client: httpx.AsyncClient, contracts: list[str],
                        notes: list[str] | None = None) -> tuple[dict[str, float], float | None]:
    """Keyless CoinGecko prices: SOL, and SPL mints it indexes. Failures give gaps."""
    sol: float | None = None
    prices: dict[str, float] = {}
    try:
        r = await client.get(f"{COINGECKO}/simple/price", params={"ids": "solana", "vs_currencies": "usd"})
        if r.status_code == 200:
            body = r.json()
            sol_body = body.get("solana") if isinstance(body, dict) else None
            sol = _price(sol_body.get("usd")) if isinstance(sol_body, dict) else None
    except Exception:  # noqa: BLE001 - a price feed failure is a gap, never a failed wallet read
        sol = None
    mints = [c for c in contracts if c and c != "native"]
    prices = await _coingecko_token_prices(client, "solana", mints, notes) if mints else {}
    return prices, sol


async def evm_prices_coingecko(client: httpx.AsyncClient, chain: str, contracts: list[str],
                               notes: list[str] | None = None) -> tuple[dict[str, float], float | None]:
    """Keyless CoinGecko fallback for EVM holdings Blockscout left unpriced.

    Returns (contract -> USD, native coin USD). Token keys are the contracts as requested;
    CoinGecko's lowercase echo is matched back to them. Any failure is a gap, never a failed read.
    """
    platform = EVM_CHAINS[chain]["coingecko_platform"]
    native: float | None = None
    prices: dict[str, float] = {}
    try:
        r = await client.get(f"{COINGECKO}/simple/price", params={"ids": "ethereum", "vs_currencies": "usd"})
        if r.status_code == 200:
            body = r.json()
            eth = body.get("ethereum") if isinstance(body, dict) else None
            native = _price(eth.get("usd")) if isinstance(eth, dict) else None
    except Exception:  # noqa: BLE001 - a price feed failure is a gap
        native = None
    wanted = [c for c in dict.fromkeys(contracts) if c and c != "native" and _EVM_ADDR.match(c)]
    prices = await _coingecko_token_prices(client, platform, wanted, notes) if wanted else {}
    return prices, native


__all__ = [
    "CHAINS", "COINGECKO_TOKEN_LOOKUPS", "EVM_CHAINS", "SOLANA", "SOLANA_TX_SAMPLE", "apply_prices",
    "clear_price_cache", "evm_address",
    "evm_prices_coingecko",
    "evm_token_balances", "evm_token_transfers", "evm_transactions", "parse_evm_activity",
    "parse_evm_holdings", "parse_sol_activity", "parse_sol_holdings", "share_of_priced",
    "sol_balance", "sol_signatures", "sol_token_accounts", "sol_transaction", "solana_prices",
    "valid_address",
]
