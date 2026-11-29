"""DVD — Dividends for one symbol.

Upcoming dividend events come from the Awareness corporate calendar. Dividend
history comes from the live Yahoo event series. The fabricated template default
has been removed: when neither source has rows the result is ``empty``.
"""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import Any

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.calendar._common import (
    aw_get,
    aw_freshness,
    with_dataset_freshness,
    data_meta,
    calendar_freshness,
    row_families,
    relied_calendar_providers,
    calendar_metadata,
    calendar_status,
    iso_day,
    parse_bool,
    row_provider,
    parse_float,
    unavailable_result,
    utc_today,
)
from showme.engine.functions.equity._common import series_rows

_UPCOMING_DAYS = 365
_FREQUENCY = {1: "annual", 2: "semi-annual", 4: "quarterly", 12: "monthly"}
_METHODOLOGY = (
    "DVD lists upcoming cash dividends from the Awareness corporate calendar (ex-date, record, pay and "
    "announcement dates, amount per share, annualised amount, yield, price and market cap as published) and "
    "the dividend history from the live Yahoo event series. US dividends come from Zacks (corp.zacks_actions); "
    "a row Nasdaq also had keeps Nasdaq's record, announcement and annual amount. Borsa Istanbul (.IS) dividends "
    "come from KAP (corp.kap_detail), sparse until a disclosure states a payment date. "
    "summary.annual_amount sums history over the last 12 months; frequency_guess counts those payments; "
    "summary.yield_pct is the next upcoming row's yield as Zacks states it (not computed here). "
    "Nothing is estimated; empty sources stay empty."
)
_FIELD_DICTIONARY = {
    "date": "Ex-dividend date.",
    "amount": "Cash dividend per share.",
    "annual_amount": "Annualised amount as published by the calendar.",
    "yield_pct": "Annual dividend yield in percent, as the provider states it (Zacks).",
    "price": "Share price the provider used for the yield, when stated.",
    "market_cap_musd": "Market capitalisation in millions of USD, when stated.",
    "record_date": "Record date.",
    "pay_date": "Payment date.",
    "provider": "Provider the row came from (Zacks for US, KAP for .IS).",
    "source": "Provider the row came from.",
}


def _history_rows(events: dict[str, Any], symbol: str) -> list[dict[str, Any]]:
    rows = []
    for row in series_rows(events.get("dividends"), value_key="amount", limit=80):
        if row.get("amount"):
            rows.append({"symbol": symbol, "date": row.get("date"), "amount": row.get("amount"), "source": "yfinance"})
    rows.sort(key=lambda r: str(r.get("date") or ""), reverse=True)
    return rows


def _upcoming_row(item: dict[str, Any]) -> dict[str, Any]:
    fields = item.get("fields") or {}
    return {
        "date": item.get("date"),
        "symbol": item.get("symbol"),
        "amount": fields.get("amount"),
        "annual_amount": fields.get("annual_amount"),
        "record_date": fields.get("record_date"),
        "pay_date": fields.get("pay_date"),
        "announcement_date": fields.get("announcement_date"),
        "yield_pct": parse_float(fields.get("yield_pct")),
        "price": parse_float(fields.get("price")),
        "market_cap_musd": parse_float(fields.get("market_cap_musd")),
        "status": item.get("status"),
        "provider": row_provider(item),
        "source": "awareness:corporate",
    }


def _summary(history: list[dict[str, Any]], upcoming: list[dict[str, Any]], today_text: str) -> dict[str, Any]:
    last_year = [r for r in history if str(r.get("date") or "")[:10] > (utc_today() - timedelta(days=365)).isoformat()]
    annual = round(sum(parse_float(r.get("amount")) or 0.0 for r in last_year), 6) if last_year else None
    if annual is None and upcoming:
        annual = parse_float(upcoming[0].get("annual_amount"))
    last = history[0] if history else None
    # The next upcoming row (the one next_ex_date names): its yield, or None when that row states none.
    next_row = next((r for r in upcoming if str(r.get("date") or "")[:10] >= today_text), None)
    frequency = _FREQUENCY.get(len(last_year), "irregular") if last_year else None
    return {
        "annual_amount": annual,
        "last_amount": parse_float(last.get("amount")) if last else None,
        "last_ex_date": str(last.get("date") or "")[:10] if last else None,
        "next_ex_date": next((r["date"] for r in upcoming if str(r.get("date") or "")[:10] >= today_text), None),
        "yield_pct": next_row.get("yield_pct") if next_row else None,
        "frequency_guess": frequency,
        "payments_last_12m": len(last_year),
    }


@FunctionRegistry.register
class DVDFunction(BaseFunction):
    code = "DVD"
    name = "Dividends"
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF)
    category = "equity"
    description = (
        "Upcoming cash dividends with record, pay and annualised amounts from the Awareness calendar, "
        "plus the live dividend history and a summary of payment frequency."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        symbol = str(params.get("symbol") or (instrument.symbol if instrument else "") or "").strip().upper()
        if not symbol:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={"status": "input_required", "reason": "DVD needs a symbol.", "rows": [], "history": []},
                sources=["no_live_source"],
                metadata={"fallback": True, "live": False, "data_mode": "provider_unavailable"},
            )
        if instrument is None:
            instrument = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        # ``live`` / ``live_dividends`` are the pane's legacy toggle for the live history; the
        # template ("model") mode they used to select is gone, so off simply means no history.
        legacy_live = params.get("live_dividends", params.get("live"))
        want_history = parse_bool(params.get("history"), default=parse_bool(legacy_live, default=True))
        today = utc_today()
        window = {"from": iso_day(today), "to": iso_day(today + timedelta(days=_UPCOMING_DAYS))}

        corporate, corporate_error = await aw_get(
            self, "/calendar/corporate", {**window, "types": "dividend", "symbols": symbol}
        )
        warnings: list[str] = []
        history_events: dict[str, Any] = {}
        if want_history and self.deps.yfinance:
            try:
                history_events = await asyncio.wait_for(
                    self.deps.yfinance.fetch(DataRequest(
                        kind=DataKind.EVENTS,
                        instrument=instrument,
                        extra={"timeout": float(params.get("provider_timeout", 8))},
                    )),
                    timeout=float(params.get("timeout", 10)),
                )
            except Exception as exc:  # noqa: BLE001 - history is a supplement; error is surfaced
                warnings.append(f"yfinance: {type(exc).__name__}: {exc}".rstrip(": "))
        history = _history_rows(history_events, symbol) if want_history else []
        if want_history and self.deps.yfinance and not history and not warnings:
            # A silent empty answer (cold Yahoo session) is not "this stock pays no dividend".
            warnings.append("yfinance: the Yahoo event series returned no dividend history.")

        if corporate is None:
            return unavailable_result(
                self.code, instrument, corporate_error or "awareness returned no response",
                extra={"symbol": symbol, "history": history},
            )
        upcoming = [_upcoming_row(item) for item in corporate.data or [] if isinstance(item, dict)]
        upcoming.sort(key=lambda r: str(r.get("date") or ""))
        today_text = today.isoformat()
        has_rows = bool(upcoming or history)
        relied = relied_calendar_providers(symbol, ("dividend",))
        # History rows come from showme's own live yfinance call, not from Awareness's corp.yahoo collector,
        # so only the Awareness items decide which relied providers back this answer.
        families = row_families(corporate.data or [])
        if families is None and history and not upcoming:
            families = frozenset()  # every row is live yfinance history: no Awareness provider backs this answer
        fresh = calendar_freshness([corporate], providers=relied, row_families=families)
        warnings.extend(fresh.warnings)
        status, outage_reason = calendar_status(has_rows, fresh)
        result = FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": status,
                "symbol": symbol,
                "rows": upcoming + history,
                "upcoming": upcoming,
                "history": history,
                "summary": _summary(history, upcoming, today_text),
                "meta": data_meta([corporate]),
                "dataset_freshness": await aw_freshness(self, "corp"),
                "freshness": fresh.freshness,
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
                "reason": outage_reason or (None if has_rows else (
                    f"No upcoming dividend for {symbol} in the Awareness calendar (next "
                    f"{_UPCOMING_DAYS} days)"
                    + (" and no dividend history from Yahoo." if want_history else ".")
                )),
            },
            sources=["awareness:corporate"] + (["yfinance"] if history else []),
            warnings=warnings,
            metadata=calendar_metadata([corporate], fresh, has_rows=has_rows, provider_errors=warnings, extra={
                "symbol": symbol,
                "history_requested": want_history,
            }, providers=relied),
        )
        return with_dataset_freshness(result)
