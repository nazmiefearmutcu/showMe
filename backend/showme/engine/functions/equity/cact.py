"""CACT — Corporate actions for one symbol.

Merges dividends and splits (Awareness corporate calendar, plus the live Yahoo
event series as a supplement) with material 8-K filings (Awareness filings).
Duplicates across providers are removed (dividends and splits on action type, date, value; 8-Ks on accession).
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
    calendar_freshness,
    row_families,
    relied_calendar_providers,
    calendar_metadata,
    calendar_status,
    aw_freshness,
    row_provider,
    split_terms,
    with_dataset_freshness,
    data_meta,
    iso_day,
    parse_float,
    parse_int,
    unavailable_result,
    utc_today,
)
from showme.engine.functions.equity._common import FIELD_DICTIONARIES, series_rows

_FILINGS_MAX_DAYS = 365
_METHODOLOGY = (
    "CACT merges dividends and splits from the Awareness corporate calendar (Yahoo event series as a "
    "supplement) with 8-K filings from the Awareness SEC index (up to the most recent 365 days). US dividends "
    "and splits come from Zacks (corp.zacks_actions; a row Nasdaq also had keeps Nasdaq's record and "
    "announcement dates). Borsa Istanbul dividends and bonus issues come from KAP (corp.kap_detail). Rows carry "
    "their source and provider. Dividends and splits are de-duplicated across providers on (action type, date, "
    "value); 8-K filings are de-duplicated by accession, so distinct filings on one date all stay. Dividend values "
    "are cash per share as published. A split value is new shares per old share (ratio_first / ratio_second, for "
    "every provider); kind is forward or reverse and factor shows it as text (1-for-19, 3-for-2, 1.05-for-1). "
    "events_8k carries one entry per 8-K filing with all of its item codes. "
    "For Borsa Istanbul symbols (.IS) the filings leg reads KAP instead of the SEC: material event disclosures "
    "(ODA) and financial reports (FR), one row per disclosure (action_type KAP) with its subject and KAP link."
)


_FIELD_DICTIONARY = {
    **FIELD_DICTIONARIES["corporate_actions"],
    "provider": "Provider the row came from (Zacks, Nasdaq, KAP or SEC pipelines), as the calendar names it.",
    "ratio": "Split ratio as the provider writes it (Zacks '1.05:1', Nasdaq '1:40'); kept as published.",
    "kind": "Split direction: forward or reverse. Awareness's own kind, else derived from ratio_first and ratio_second.",
    "factor": "Split factor as text: 1-for-N (reverse), A-for-B (forward), or the value when no small pair fits.",
    "pay_date": "Dividend payment date, when the provider states it.",
    "yield_pct": "Annual dividend yield in percent, as the provider states it (Zacks).",
}


def _corporate_row(item: dict[str, Any]) -> dict[str, Any] | None:
    fields = item.get("fields") or {}
    kind = item.get("type")
    provider = row_provider(item)
    if kind == "dividend":
        value = parse_float(fields.get("amount"))
        if value is None:
            return None
        return {
            "action_type": kind,
            "event_date": str(item.get("date") or "")[:10],
            "value": value,
            "unit": "cash/share",
            "ratio": None,
            "pay_date": fields.get("pay_date"),
            "yield_pct": parse_float(fields.get("yield_pct")),
            "provider": provider,
            "source": "awareness:corporate",
        }
    if kind == "split":
        # Value is new shares per old share (ratio_first / ratio_second); see split_terms.
        terms = split_terms(fields)
        value = terms["new_per_old"]
        if value is None:
            return None
        return {
            "action_type": kind,
            "event_date": str(item.get("date") or "")[:10],
            "value": value,
            "unit": terms["factor"],
            "ratio": fields.get("ratio"),
            "kind": terms["kind"],
            "factor": terms["factor"],
            "provider": provider,
            "source": "awareness:corporate",
        }
    return None


def _yahoo_rows(events: dict[str, Any]) -> list[dict[str, Any]]:
    rows = []
    for row in series_rows(events.get("dividends"), value_key="value", limit=40):
        value = parse_float(row.get("value"))
        if value:
            rows.append({"action_type": "dividend", "event_date": row.get("date"), "value": value,
                         "unit": "cash/share", "source": "yfinance"})
    for row in series_rows(events.get("splits"), value_key="value", limit=20):
        value = parse_float(row.get("value"))
        if value:
            rows.append({"action_type": "split", "event_date": row.get("date"), "value": value,
                         "unit": "split ratio", "source": "yfinance"})
    return rows


def _filing_row(item: dict[str, Any]) -> dict[str, Any]:
    fields = item.get("fields") or {}
    return {
        "action_type": "8-K",
        "event_date": str(item.get("date") or "")[:10],
        "value": None,
        "unit": None,
        "form": fields.get("form"),
        "accession": fields.get("accession"),
        "url": fields.get("url"),
        "items": [i for i in (fields.get("items") or []) if isinstance(i, dict)],
        "source": "awareness:filings",
    }


_KAP_SUFFIX = ".IS"  # Borsa Istanbul symbols disclose on KAP
_KAP_MATERIAL_FORMS = "ODA,FR"  # material event disclosures and financial reports


def _kap_row(item: dict[str, Any]) -> dict[str, Any]:
    fields = item.get("fields") or {}
    return {
        "action_type": "KAP",
        "event_date": str(item.get("date") or "")[:10],
        "value": None,
        "unit": None,
        "form": fields.get("form"),
        "subject": fields.get("subject"),
        "summary": fields.get("summary"),
        "kap_index": fields.get("kap_index"),
        "url": fields.get("url"),
        "source": "awareness:kap",
    }


def _events_8k(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One entry per 8-K filing, carrying every decoded item code (consumed by LITM).

    A filing whose first item is 2.02 still exposes its 5.02, so no item is dropped here. ``code`` and
    ``category`` keep the first item for backward compatibility; ``items`` is the comma-joined code list.
    """
    out: list[dict[str, Any]] = []
    for row in rows:
        if row.get("action_type") != "8-K":
            continue
        decoded = [i for i in (row.get("items") or []) if isinstance(i, dict)]
        codes = [str(i["code"]) for i in decoded if i.get("code")]
        labels = [str(i["label"]) for i in decoded if i.get("label")]
        first = decoded[0] if decoded else {}
        out.append({
            "accession": row.get("accession"),
            "filing_date": row.get("event_date"),
            "document": row.get("url"),
            "form": row.get("form"),
            "items": ",".join(codes),
            "item_codes": codes,
            "labels": labels,
            "code": first.get("code"),
            "category": first.get("label"),
            "source": "awareness:filings",
        })
    return out


def _dedupe_key(row: dict[str, Any], index: int) -> tuple[Any, ...]:
    """Dividends and splits collapse across providers on (type, date, value).

    8-K filings never collapse on date alone: two distinct filings on one date carry different
    accessions (and items), so they are keyed by accession (or document URL), falling back to the row
    position when neither is present.
    """
    if row.get("action_type") == "8-K":
        identity = row.get("accession") or row.get("url")
        return ("8-K", identity) if identity else ("8-K", "row", index)
    if row.get("action_type") == "KAP":
        identity = row.get("kap_index") or row.get("url")
        return ("KAP", identity) if identity else ("KAP", "row", index)
    value = row.get("value")
    return (row.get("action_type"), row.get("event_date"),
            round(value, 4) if isinstance(value, float) else value)


def _dedupe(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    seen: set[tuple[Any, ...]] = set()
    out: list[dict[str, Any]] = []
    dropped = 0
    for index, row in enumerate(rows):
        key = _dedupe_key(row, index)
        if key in seen:
            dropped += 1
            continue
        seen.add(key)
        out.append(row)
    return out, dropped


@FunctionRegistry.register
class CACTFunction(BaseFunction):
    code = "CACT"
    name = "Corporate Actions"
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF)
    category = "equity"
    description = (
        "Dividends, splits and material 8-K filings for one equity, merged from the Awareness calendar and "
        "SEC index with cross-provider duplicates removed."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        symbol = str(params.get("symbol") or (instrument.symbol if instrument else "") or "").strip().upper()
        if not symbol:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={"status": "input_required", "reason": "CACT needs a symbol.", "rows": []},
                sources=["no_live_source"],
                metadata={"fallback": True, "live": False, "data_mode": "provider_unavailable"},
            )
        if instrument is None:
            instrument = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        days_back = parse_int(params.get("days_back"), default=365, floor=0, ceiling=3650)
        days_ahead = parse_int(params.get("days_ahead"), default=90, floor=0, ceiling=365)
        today = utc_today()
        window = {"from": iso_day(today - timedelta(days=days_back)), "to": iso_day(today + timedelta(days=days_ahead))}

        corporate_call = aw_get(self, "/calendar/corporate", {**window, "types": "dividend,split", "symbols": symbol})
        filings_call = aw_get(self, "/filings", {
            "symbols": symbol,
            # Amendments carry items too (an 8-K/A often reports the 5.02 officer change). Borsa Istanbul
            # symbols have no SEC filings: their material disclosures come from KAP.
            "forms": _KAP_MATERIAL_FORMS if symbol.endswith(_KAP_SUFFIX) else "8-K,8-K/A",
            "days": min(max(days_back, 1), _FILINGS_MAX_DAYS),
            "limit": 200,
        })
        (corporate, corporate_error), (filings, filings_error) = await asyncio.gather(corporate_call, filings_call)
        if corporate is None and filings is None:
            return unavailable_result(self.code, instrument, corporate_error or filings_error or "awareness returned no response",
                                      extra={"symbol": symbol})

        warnings: list[str] = []
        if days_back > _FILINGS_MAX_DAYS:
            warnings.append(f"8-K filings cover the most recent {_FILINGS_MAX_DAYS} days only.")
        if corporate_error:
            warnings.append(f"corporate: {corporate_error}")
        if filings_error:
            warnings.append(f"filings: {filings_error}")

        rows: list[dict[str, Any]] = []
        responses = []
        if corporate is not None:
            responses.append(corporate)
            rows.extend(r for r in (_corporate_row(i) for i in corporate.data or [] if isinstance(i, dict)) if r)
        if filings is not None:
            responses.append(filings)
            for item in filings.data or []:
                if not isinstance(item, dict):
                    continue
                provider = str(((item.get("sources") or [{}])[0] or {}).get("provider") or "")
                if provider == "corp.kap":
                    rows.append(_kap_row(item))
                elif str(((item.get("fields") or {}).get("form")) or "").startswith("8-K"):
                    rows.append(_filing_row(item))

        yahoo_error: str | None = None
        if self.deps.yfinance:
            try:
                events = await asyncio.wait_for(
                    self.deps.yfinance.fetch(DataRequest(kind=DataKind.EVENTS, instrument=instrument)),
                    timeout=max(1.0, min(float(params.get("yfinance_timeout", 3)), 5.0)),
                )
                rows.extend(_yahoo_rows(events or {}))
            except Exception as exc:  # noqa: BLE001 - supplement only; surfaced as a warning
                yahoo_error = str(exc) or type(exc).__name__
                warnings.append(f"yfinance: {yahoo_error}")

        in_window = [r for r in rows if r.get("event_date") and window["from"] <= str(r["event_date"])[:10] <= window["to"]]
        unique, dropped = _dedupe(in_window)
        unique.sort(key=lambda r: str(r.get("event_date") or ""), reverse=True)
        unique = unique[:200]
        relied = relied_calendar_providers(symbol, ("dividend", "split", "filing"))
        # The yfinance supplement is showme's own live call, not Awareness's corp.yahoo collector, so only the
        # Awareness items decide which relied providers back this answer.
        aw_items = [*(corporate.data or [] if corporate is not None else []),
                    *(filings.data or [] if filings is not None else [])]
        families = row_families(aw_items)
        if families is None and not aw_items and unique:
            families = frozenset()  # every row is the live yfinance supplement: no Awareness provider backs it
        fresh = calendar_freshness(responses, providers=relied, row_families=families)
        warnings.extend(fresh.warnings)
        status, outage_reason = calendar_status(bool(unique), fresh)
        sources = []
        if corporate is not None:
            sources.append("awareness:corporate")
        if filings is not None:
            sources.append("awareness:filings")
        if yahoo_error is None and self.deps.yfinance and any(r.get("source") == "yfinance" for r in unique):
            sources.append("yfinance")
        result = FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": status,
                "symbol": symbol,
                "rows": unique,
                "timeline": unique,
                "events_8k": _events_8k(unique),
                "filings_error": filings_error,
                "freshness": fresh.freshness,
                "counts": {
                    "dividend": sum(1 for r in unique if r["action_type"] == "dividend"),
                    "split": sum(1 for r in unique if r["action_type"] == "split"),
                    "8-K": sum(1 for r in unique if r["action_type"] == "8-K"),
                    "KAP": sum(1 for r in unique if r["action_type"] == "KAP"),
                },
                "duplicates_dropped": dropped,
                "meta": data_meta(responses),
                "dataset_freshness": await aw_freshness(self, "corp"),
                "window": window,
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
                "reason": outage_reason or (None if unique else (
                    f"No dividend, split or KAP material disclosure rows for {symbol} in this window."
                    if symbol.endswith(_KAP_SUFFIX)
                    else f"No dividend, split or 8-K rows for {symbol} in this window."
                )),
            },
            sources=sources or ["no_live_source"],
            warnings=warnings,
            metadata=calendar_metadata(responses, fresh, has_rows=bool(unique), provider_errors=warnings,
                                       extra={"symbol": symbol}, providers=relied),
        )
        return with_dataset_freshness(result)
