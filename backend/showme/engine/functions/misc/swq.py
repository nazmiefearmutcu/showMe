"""SWQ - read-only swap quote preview on Solana (Jupiter public quote API).

Quote only. Nothing is signed, built into a transaction, or submitted. The
quote is indicative and expires; the pane states the as-of time.

Sources (keyless):
    Quote     https://lite-api.jup.ag/swap/v1/quote
    Decimals  Solana public JSON-RPC getAccountInfo (jsonParsed mint data)

EVM aggregator quotes need an API key on the common providers, so they are not
offered here: showMe does not require keys for this preview.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.crypto import onchain_wallet as ow

JUPITER_QUOTE = "https://lite-api.jup.ag/swap/v1/quote"
SLIPPAGE_BPS = (10, 50, 100, 300)
DEFAULT_IN = "So11111111111111111111111111111111111111112"  # wrapped SOL
DEFAULT_OUT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"  # USDC
_MAX_AMOUNT = 1e12
WSOL_MINT = DEFAULT_IN
# The mid rate is a bonus over the aggregator quote: it gets its own short bound, runs outside the
# quote timeout, and a failed price lookup never fails the quote. Prices are cached for one minute.
MID_PRICE_TIMEOUT = 4.0
_MID_TTL_SECONDS = 60.0
_MID_CACHE_MAX = 256
_mid_cache: dict[tuple[str, str], tuple[float, dict[str, float]]] = {}


def clear_mid_cache() -> None:
    _mid_cache.clear()


@FunctionRegistry.register
class SWQFunction(BaseFunction):
    code = "SWQ"
    name = "Swap Quote"
    asset_classes = (AssetClass.CRYPTO,)
    category = "misc"
    description = "Read-only Solana swap quote preview: estimated receive, minimum receive, price impact and route legs."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        from_mint = str(params.get("from_mint") or DEFAULT_IN).strip()
        to_mint = str(params.get("to_mint") or DEFAULT_OUT).strip()
        amount = _amount(params.get("amount"))
        slippage = _slippage(params.get("slippage_bps"))
        timeout = float(params.get("timeout", 12) or 12)
        as_of = datetime.now(timezone.utc).isoformat()

        problem = _input_problem(from_mint, to_mint, amount)
        if problem:
            return _result(status="invalid_input", as_of=as_of, reason=problem, from_mint=from_mint,
                           to_mint=to_mint, amount=amount, slippage_bps=slippage)
        try:
            quote = await asyncio.wait_for(self._quote(from_mint, to_mint, amount, slippage), timeout=timeout)
        except _NoRoute as e:
            return _result(status="empty", as_of=as_of, reason=str(e), from_mint=from_mint, to_mint=to_mint,
                           amount=amount, slippage_bps=slippage)
        except Exception as e:  # noqa: BLE001 - network or provider failure
            return _result(status="provider_unavailable", as_of=as_of, from_mint=from_mint, to_mint=to_mint,
                           amount=amount, slippage_bps=slippage,
                           reason=f"Swap quote unavailable: {str(e) or type(e).__name__}")
        quote.update(await _mid_fields(from_mint, to_mint, amount, quote))
        return _result(status="ok", as_of=as_of, from_mint=from_mint, to_mint=to_mint, amount=amount,
                       slippage_bps=slippage, quote=quote)

    async def _quote(self, from_mint: str, to_mint: str, amount: float, slippage: int) -> dict[str, Any]:
        from showme.providers._http import get_client

        client = await get_client()
        dec_in, dec_out = await asyncio.gather(_decimals(client, from_mint), _decimals(client, to_mint))
        if dec_in is None or dec_out is None:
            raise RuntimeError("could not read token decimals for one of the mints")
        base_amount = int(round(amount * (10 ** dec_in)))
        if base_amount <= 0:
            raise _NoRoute("The amount is below one base unit of the input token.")
        r = await client.get(JUPITER_QUOTE, params={
            "inputMint": from_mint, "outputMint": to_mint, "amount": str(base_amount),
            "slippageBps": str(slippage),
        })
        if r.status_code in (400, 404):
            raise _NoRoute(_route_message(r))
        r.raise_for_status()
        return parse_quote(r.json(), dec_in=dec_in, dec_out=dec_out, amount=amount)


class _NoRoute(RuntimeError):
    """The aggregator answered but found no route for this pair or size."""


def parse_quote(payload: Any, *, dec_in: int, dec_out: int, amount: float) -> dict[str, Any]:
    """Human-unit quote from the aggregator payload. Missing fields are None."""
    if not isinstance(payload, dict) or not payload.get("outAmount"):
        raise _NoRoute("The aggregator returned no output amount for this pair.")
    out_raw = _num(payload.get("outAmount"))
    min_raw = _num(payload.get("otherAmountThreshold"))
    out_human = out_raw / (10 ** dec_out) if out_raw is not None else None
    min_human = min_raw / (10 ** dec_out) if min_raw is not None else None
    route = []
    for leg in payload.get("routePlan") or []:
        info = leg.get("swapInfo") if isinstance(leg, dict) and isinstance(leg.get("swapInfo"), dict) else {}
        route.append({
            "label": info.get("label") or "unknown venue",
            "percent": _num(leg.get("percent")) if isinstance(leg, dict) else None,
            "in_amount": _num(info.get("inAmount")),
            "out_amount": _num(info.get("outAmount")),
            "fee_amount": _num(info.get("feeAmount")),
        })
    return {
        "out_amount": out_human,
        "min_received": min_human,
        "implied_rate": (out_human / amount) if out_human is not None and amount > 0 else None,
        "price_impact_pct": _num(payload.get("priceImpactPct")),
        "price_impact_basis": "reported by the aggregator (percent)",
        "route": route,
        "context_slot": payload.get("contextSlot"),
        "time_taken": _num(payload.get("timeTaken")),
    }


def mid_price_impact(quote: dict[str, Any], amount: float,
                      price_in: float | None, price_out: float | None) -> dict[str, Any]:
    """Price impact against the mid rate, from independent USD prices (keyless CoinGecko).

    Mid rate = USD price of the input over the USD price of the output (output per input).
    Impact = 1 - executed rate / mid rate. Without a USD price for both tokens no mid is
    claimed: the fields are None and the aggregator's reported figure stays the only one.
    """
    out = quote.get("out_amount")
    if not out or amount <= 0 or not price_in or not price_out or price_in <= 0 or price_out <= 0:
        return {"mid_rate": None, "price_impact_mid_pct": None,
                "mid_basis": "unavailable: needs a USD price for both tokens"}
    mid = price_in / price_out
    executed = out / amount
    return {"mid_rate": mid, "price_impact_mid_pct": round((1 - executed / mid) * 100, 4),
            "mid_basis": "computed: quote output versus mid from keyless CoinGecko USD prices"}


async def _mid_fields(from_mint: str, to_mint: str, amount: float, quote: dict[str, Any]) -> dict[str, Any]:
    """Mid-rate fields for a finished quote. Never raises: a missing price is a gap."""
    prices = await _usd_prices(from_mint, to_mint)
    return mid_price_impact(quote, amount, prices.get(from_mint), prices.get(to_mint))


async def _usd_prices(from_mint: str, to_mint: str) -> dict[str, float]:
    """USD prices for the two mints (keyless CoinGecko). Wrapped SOL falls back to the SOL price.

    Successful lookups are cached for _MID_TTL_SECONDS. A failed or timed-out lookup is not
    cached, so the next request retries it, and it yields no prices (gaps) for this request.
    """
    key = (from_mint, to_mint)
    now = time.monotonic()
    hit = _mid_cache.get(key)
    if hit is not None and now - hit[0] < _MID_TTL_SECONDS:
        return dict(hit[1])
    try:
        from showme.providers._http import get_client

        client = await get_client()
        token_prices, sol = await asyncio.wait_for(
            ow.solana_prices(client, [from_mint, to_mint]), timeout=MID_PRICE_TIMEOUT)
    except Exception:  # noqa: BLE001 - the mid rate is optional; the quote still stands
        return {}
    prices: dict[str, float] = {}
    for mint in (from_mint, to_mint):
        price = token_prices.get(mint)
        if price is None and mint == WSOL_MINT:
            price = sol
        if price is not None:
            prices[mint] = price
    if len(_mid_cache) >= _MID_CACHE_MAX:
        _mid_cache.pop(next(iter(_mid_cache)))
    _mid_cache[key] = (now, dict(prices))
    return prices


async def _decimals(client: httpx.AsyncClient, mint: str) -> int | None:
    result = await ow.sol_rpc(client, "getAccountInfo", [mint, {"encoding": "jsonParsed"}])
    value = (result or {}).get("value") if isinstance(result, dict) else None
    data = value.get("data") if isinstance(value, dict) else None
    parsed = data.get("parsed") if isinstance(data, dict) else None
    info = parsed.get("info") if isinstance(parsed, dict) else None
    dec = _num(info.get("decimals")) if isinstance(info, dict) else None
    return int(dec) if dec is not None and 0 <= dec <= 24 else None


def _route_message(r: httpx.Response) -> str:
    try:
        body = r.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        text = body.get("error") or body.get("message")
        if text:
            return f"No swap route: {text}"
    return "No swap route was found for this pair and amount."


def _input_problem(from_mint: str, to_mint: str, amount: float | None) -> str | None:
    if not ow.valid_address("solana", from_mint) or not ow.valid_address("solana", to_mint):
        return "Enter two Solana token mint addresses (base58)."
    if from_mint == to_mint:
        return "Choose two different tokens."
    if amount is None or amount <= 0:
        return "Enter a positive amount of the input token."
    return None


def _amount(value: Any) -> float | None:
    num = _num(value)
    if num is None or num <= 0 or num > _MAX_AMOUNT or not math.isfinite(num):
        return None
    return num


def _slippage(value: Any) -> int:
    try:
        bps = int(value)
    except (TypeError, ValueError):
        return 50
    return bps if bps in SLIPPAGE_BPS else 50


def _num(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _result(*, status: str, as_of: str, reason: str | None = None, from_mint: str = "", to_mint: str = "",
            amount: float | None = None, slippage_bps: int = 50, quote: dict[str, Any] | None = None) -> FunctionResult:
    # "empty" means the aggregator answered with no route: that is a live answer, not a cached one.
    live = status in ("ok", "empty")
    data_mode = "delayed_reference" if live else ("not_configured" if status == "provider_unavailable" else "cached_snapshot")
    data = {
        "status": status,
        "data_mode": data_mode,
        "reason": reason,
        "as_of": as_of,
        "source": "jupiter_lite_api",
        "read_only": True,
        "mid_source": "coingecko_simple_price" if quote and quote.get("mid_rate") is not None else None,
        "from_mint": from_mint,
        "to_mint": to_mint,
        "amount_in": amount,
        "slippage_bps": slippage_bps,
        "quote": quote,
        "methodology": (
            "SWQ previews a Solana swap quote from Jupiter's public lite quote API. It reports the estimated "
            "output, the minimum received at the chosen slippage, the aggregator's price impact and each route "
            "leg. Decimals come from the mint accounts over public RPC. Nothing is signed or submitted. Quotes "
            "are indicative and expire quickly; re-run the preview for a current quote."
        ),
        "field_dictionary": {
            "out_amount": "Estimated output in whole output tokens.",
            "min_received": "Output after the slippage tolerance (the aggregator's threshold).",
            "implied_rate": "Output per one input token at this size.",
            "price_impact_pct": "Price impact as reported by the aggregator.",
            "price_impact_mid_pct": "Price impact computed against the mid rate from USD prices (null when a price is missing).",
            "mid_rate": "Mid rate, output per input, from USD prices (null when a price is missing).",
            "route": "Venue legs with their share of the input (percent).",
        },
    }
    warnings = [reason] if reason and status != "ok" else []
    return FunctionResult(
        code="SWQ",
        instrument=None,
        data=data,
        sources=(["jupiter_lite_api", "solana_rpc"] + (["coingecko"] if data.get("mid_source") else []))
        if status in ("ok", "empty") else [],
        warnings=warnings,
        metadata={"slippage_bps": slippage_bps},
    )


__all__ = ["SLIPPAGE_BPS", "SWQFunction", "clear_mid_cache", "mid_price_impact", "parse_quote"]
