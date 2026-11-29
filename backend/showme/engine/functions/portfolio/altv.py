"""ALTV — Alternatives Analyser.

``analysis`` selects one of: ``startup`` (VC method, Berkus, scorecard, First
Chicago, risk-factor summation), ``private_funds`` (LP IRR, TVPI, DPI, RVPI),
``hedge_fund`` (gross vs net of management and performance fees with a
high-water mark), ``real_estate`` (NOI, cap rate, DCF value, loan and
cash-on-cash), ``annuity`` (fixed, indexed, variable, inflation-indexed and
stable-value contracts: payout, IRR, break-even and fee drag), ``tips_ibond``
(TIPS real yield against nominal Treasuries from FRED, break-even inflation,
scenarios and the I-bond composite), ``covered_call`` (premium yield, annualised
yield, break-even and called-away return, optionally with a listed call row),
``convertible`` (conversion value and premium, bond floor, upside participation),
``preferred`` (current yield, yield to call, call risk, dividend coverage),
``commodity_basis`` (contango or backwardation across listed futures months) and
``digital_asset`` (supply inflation and volume-to-market-cap from CoinGecko).

User inputs come from ``payload``. The market analysers also fetch keyless live
data, labelled with its source and as-of. A missing input is named, and a value
that cannot be fetched is a gap, never a zero or a neighbouring figure.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any

from showme.analytical import alt as a
from showme.analytical import alt_contracts as contracts
from showme.analytical import alt_markets as markets
from showme.analytical.mna import InputError
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

ANALYSES = (
    "startup",
    "private_funds",
    "hedge_fund",
    "real_estate",
    "annuity",
    "tips_ibond",
    "covered_call",
    "convertible",
    "preferred",
    "commodity_basis",
    "digital_asset",
)

_METHODOLOGY = (
    "ALTV runs alternatives analytics on user-entered inputs: startup valuation (VC method, "
    "Berkus, scorecard, First Chicago, risk-factor summation with a consensus range), private "
    "fund IRR and multiples from dated LP cash flows and NAV, hedge-fund gross versus net returns "
    "after fees, direct real-estate NOI, cap rate, DCF and financing, annuity payouts and fee drag, "
    "covered-call and convertible or preferred valuation on your terms. Market-linked analysers "
    "add keyless live data (FRED, Yahoo Finance, CoinGecko, listed option chains), each labelled "
    "with its source and as-of. Missing inputs are reported by name; no market value is substituted."
)

_RUNNERS = {
    "private_funds": a.private_capital,
    "hedge_fund": a.hedge_fund_fees,
    "real_estate": a.real_estate,
    "annuity": contracts.annuity,
    "convertible": contracts.convertible,
    "preferred": contracts.preferred,
}

_LIVE_SOURCES = {
    "tips_ibond": "FRED fredgraph.csv (keyless)",
    "commodity_basis": "Yahoo Finance (yfinance, keyless)",
    "digital_asset": "CoinGecko public API (keyless)",
    "covered_call": "listed option chain (yfinance, keyless)",
}


def _payload(params: dict[str, Any]) -> dict[str, Any]:
    raw = params.get("payload")
    if raw in (None, ""):
        return {}
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(str(raw))
    except json.JSONDecodeError as exc:
        raise InputError(f"'payload' is not valid JSON: {exc.msg}.") from None
    if not isinstance(parsed, dict):
        raise InputError("'payload' must be a JSON object.")
    return parsed


def _now() -> datetime:
    return datetime.now(UTC)


async def _run_tips(payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    from showme.engine.functions.portfolio.altv_live import fetch_tips_live

    live = await fetch_tips_live()
    result = markets.tips_ibond(payload, live)
    return result, {"errors": live.get("errors", []), "source": live.get("source"),
                    "provider_empty": not any(
                        entry.get("value") is not None
                        for entry in list((live.get("real") or {}).values())
                        + list((live.get("nominal") or {}).values())
                    )}


async def _run_commodity(payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    from showme.engine.functions.portfolio.altv_live import fetch_commodity_quotes

    root = str(payload.get("root") or "").strip().upper()
    if root not in markets.SUPPORTED_ROOTS:
        raise InputError(f"'root' must be one of {', '.join(markets.SUPPORTED_ROOTS)}.")
    count_raw = payload.get("contracts")
    count = int(float(count_raw)) if count_raw not in (None, "") else 4
    as_of = _now().date()
    live = await fetch_commodity_quotes(root, as_of, count)
    result = markets.commodity_basis(payload, live.get("quotes", {}), as_of=as_of)
    prices = [c["price"] for c in result["contracts"]] + [result["spot"]["price"]]
    return result, {"errors": live.get("errors", []), "source": live.get("source"),
                    "provider_empty": all(price is None for price in prices)}


async def _run_digital(payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    from showme.engine.functions.portfolio.altv_live import fetch_coin_supply

    coin_id = str(payload.get("coin_id") or "").strip()
    if not markets.valid_coin_id(coin_id):
        raise InputError("'coin_id' must be an exact lowercase CoinGecko id, for example bitcoin.")
    live = await fetch_coin_supply(coin_id)
    if live.get("not_found"):
        raise InputError(f"CoinGecko has no coin with id '{coin_id}'; use its exact id, for example bitcoin.")
    result = markets.digital_asset(payload, live.get("snapshot"), live.get("chart"), now=_now())
    return result, {"errors": live.get("errors", []), "source": live.get("source"),
                    "provider_empty": live.get("snapshot") is None}


async def _run_covered_call(payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    from showme.engine.functions.portfolio.altv_live import fetch_call_row

    underlier = str(payload.get("underlier") or "").strip().upper()
    if not underlier or payload.get("premium") not in (None, ""):
        return contracts.covered_call(payload), {"errors": [], "source": None, "provider_empty": False}
    strike = float(payload.get("strike") or 0)
    if strike <= 0:
        return contracts.covered_call(payload), {"errors": [], "source": None, "provider_empty": False}
    expiry = str(payload.get("expiry") or "").strip() or None
    row = await fetch_call_row(underlier, expiry, strike)
    effective = dict(payload)
    if effective.get("stock_price") in (None, "") and row.get("spot") is not None:
        effective["stock_price"] = row["spot"]
    if row.get("provider_down") and effective.get("stock_price") in (None, ""):
        # No spot and no user price, and the chain could not be read: an outage, not a missing input.
        gap = {
            "stock_price": None, "strike": strike, "premium": None, "premium_source": None,
            "days_to_expiry": payload.get("days_to_expiry"), "as_of": None,
            "missing_inputs": ["stock_price", "premium"], "live_note": row.get("error"),
            "rule": "Enter the stock price and premium, or retry when the option chain is available.",
        }
        return gap, {"errors": [row["error"]], "source": _LIVE_SOURCES["covered_call"],
                     "provider_empty": True, "provider_down": True}
    live = {"premium": row.get("premium"), "as_of": row.get("as_of"),
            "days_to_expiry": row.get("days_to_expiry")}
    result = contracts.covered_call(effective, live=live if row.get("premium") is not None else None)
    result["live_note"] = row.get("error")
    result["underlier"] = underlier
    result["expiry"] = row.get("expiry")
    result["stock_source"] = "live" if payload.get("stock_price") in (None, "") and row.get("spot") is not None else "modeled"
    errors = [row["error"]] if row.get("error") else []
    return result, {"errors": errors, "source": _LIVE_SOURCES["covered_call"],
                    "provider_empty": row.get("premium") is None,
                    "provider_down": bool(row.get("provider_down"))}


@FunctionRegistry.register
class ALTVFunction(BaseFunction):
    code = "ALTV"
    name = "Alternatives Analyser"
    asset_classes = (AssetClass.FUND,)
    category = "portfolio"
    description = (
        "Alternatives analyser: startup valuation methods with consensus, private-fund IRR/TVPI/DPI/RVPI, "
        "hedge-fund gross vs net-of-fee statistics, real-estate NOI/cap rate/DCF/cash-on-cash, annuity payout "
        "and fee drag, TIPS and I-bond real yield (FRED), covered calls, convertible and preferred valuation, "
        "futures basis by contract month and digital-asset supply inflation."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        analysis = str(params.get("analysis") or "startup").strip().lower()
        if analysis not in ANALYSES:
            return self._error(analysis, instrument, f"analysis must be one of {', '.join(ANALYSES)}.")
        try:
            payload = _payload(params)
            if analysis == "startup":
                result = a.startup_consensus(payload)
                meta: dict[str, Any] = {"errors": [], "source": "user_input", "provider_empty": False}
            elif analysis == "tips_ibond":
                result, meta = await _run_tips(payload)
            elif analysis == "commodity_basis":
                result, meta = await _run_commodity(payload)
            elif analysis == "digital_asset":
                result, meta = await _run_digital(payload)
            elif analysis == "covered_call":
                result, meta = await _run_covered_call(payload)
            else:
                result = _RUNNERS[analysis](payload)
                meta = {"errors": [], "source": "user_input", "provider_empty": False}
        except InputError as exc:
            return self._error(analysis, instrument, str(exc))
        except (ValueError, TypeError, ZeroDivisionError, KeyError) as exc:
            return self._error(analysis, instrument, f"invalid input: {exc or type(exc).__name__}")

        live_source = _LIVE_SOURCES.get(analysis)
        if analysis == "covered_call":
            # The chain is a live source only when it supplied the premium or the spot; a missing
            # premium is an input gap, not a provider outage.
            live_used = result.get("premium_source") == "live" or result.get("stock_source") == "live"
            # A chain that could not be read is a provider outage; a strike with no listed call is an input gap.
            provider_down = bool(meta.get("provider_down")) and result.get("premium") is None
        else:
            live_used = live_source is not None and not meta.get("provider_empty")
            provider_down = live_source is not None and bool(meta.get("provider_empty"))
        sources = ["user_input"] + ([live_source] if live_used else [])
        status = "provider_unavailable" if provider_down else "ok"
        reason = None
        if provider_down:
            missing = ", ".join(meta.get("errors") or []) or live_source
            reason = f"Live data unavailable from {live_source}; missing: {missing}."
        data: dict[str, Any] = {
            "status": status,
            "analysis": analysis,
            "result": result,
            "as_of": _now().isoformat(),
            "methodology": _METHODOLOGY,
            "live_source": live_source,
            "live_missing": meta.get("errors", []),
        }
        if reason:
            data["reason"] = reason
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources,
            warnings=[reason] if reason else [],
            metadata={
                "analysis": analysis,
                "data_mode": "live" if live_used else "modeled",
                "input_source": "user_input",
                "live": bool(live_used),
            },
        )

    def _error(self, analysis: str, instrument: Instrument | None, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"status": "input_error", "analysis": analysis, "reason": reason,
                  "as_of": _now().isoformat(), "methodology": _METHODOLOGY},
            sources=["user_input"],
            warnings=[reason],
            metadata={"analysis": analysis, "data_mode": "modeled", "input_source": "user_input", "live": False},
        )
