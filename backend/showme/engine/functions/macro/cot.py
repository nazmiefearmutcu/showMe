"""COT — Commitments of Traders (CFTC public reporting, keyless).

Two modes, selected by the parameters:

* ``query`` (and no ``market``): search CFTC markets whose name contains the text.
* ``market`` (a CFTC contract code, e.g. 088691 for gold): the weekly report table
  for that market in one report type (Legacy, Disaggregated or TFF), positions per
  trader group with week-on-week changes, a three-year percentile of each group's
  net position and of open interest, and the historical series for the chart.

Nothing is estimated. A market a report type does not publish is ``empty`` with
``not_published`` set; an unreachable CFTC API with no cached answer is
``provider_unavailable``. A stale cached answer is served only with a warning
that names its report date.
"""

from __future__ import annotations

from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro.cftc_cot_adapter import (
    REPORT_DATASETS,
    REPORT_LABELS,
    CftcCotAdapter,
    CotProviderError,
    is_contract_code,
    sanitize_search_text,
)
from showme.engine.functions.macro._cot_math import (
    GROUP_IDS,
    MIN_PERCENTILE_WEEKS,
    PERCENTILE_WINDOW_WEEKS,
    build_history,
    commercial_read,
    group_labels,
    rolling_percentile,
    sample_size,
    speculative_read,
)

_DEFAULT_MARKET = "088691"  # CFTC code for COMEX gold
_DEFAULT_REPORT = "disaggregated"
_DEFAULT_LOOKBACK = "3Y"
LOOKBACK_WEEKS: dict[str, int] = {"1Y": 52, "3Y": 156, "5Y": 260, "MAX": 1040}

_METHODOLOGY = (
    "Weekly positions from the CFTC Commitments of Traders report (futures only), published each "
    "Friday for the Tuesday before. Net position = long minus short for each trader group. "
    "Legacy: commercial (hedgers) vs non-commercial (speculators). Disaggregated: producer/merchant "
    "(hedgers) vs managed money (speculators). TFF: dealer/intermediary vs leveraged funds. "
    "Week-on-week change is the difference to the previous report. The percentile is the share of "
    "weeks in the trailing three-year window at or below the current net position (0 = most short, "
    "100 = most long); it is not computed until at least 52 weeks exist. The commercial reading is "
    "contrarian (extreme hedger net long reads bearish); the speculative reading is trend "
    "(crowded speculator net long reads bullish). These are positioning heuristics, not forecasts. "
    "Missing legs stay null, never zero."
)

_FIELD_DICTIONARY: dict[str, str] = {
    "date": "CFTC report date (Tuesday of the position snapshot).",
    "open_interest": "Total open contracts across all traders.",
    "commercial_long": "Commercial (hedger) long contracts, as published.",
    "commercial_short": "Commercial (hedger) short contracts, as published.",
    "commercial_net": "Commercial long minus short; null when either leg is missing.",
    "speculative_long": "Speculator long contracts (non-commercial, managed money or leveraged funds).",
    "speculative_short": "Speculator short contracts.",
    "speculative_net": "Speculator long minus short.",
    "nonreportable_net": "Small traders (non-reportable) long minus short.",
    "spread": "Speculator spread positions, as published.",
    "*_chg": "Change from the previous weekly report; null when either week's value is missing.",
    "*_pctl": "Trailing three-year percentile (0-100) of the field; null until 52 weeks exist.",
}


def _pct_text(value: float | None) -> str:
    return "not computed" if value is None else f"{value:.1f}"


def _source_label(report_type: str) -> str:
    return f"CFTC Public Reporting (Socrata {REPORT_DATASETS[report_type]}), {REPORT_LABELS[report_type]}"


def _envelope(
    *,
    code: str,
    status: str,
    reason: str | None,
    report_type: str,
    lookback: str,
    mode: str,
    data_mode: str,
    extra: dict[str, Any] | None = None,
    warnings: list[str] | None = None,
) -> FunctionResult:
    data: dict[str, Any] = {
        "status": status,
        "reason": reason,
        "mode": mode,
        "report_type": report_type,
        "report_label": REPORT_LABELS[report_type],
        "lookback": lookback,
        "lookback_weeks": LOOKBACK_WEEKS[lookback],
        "market": None,
        "search": [],
        "history": [],
        "latest": None,
        "sentiment": None,
        "as_of": None,
        "not_published": False,
        "cache_state": None,
        "source": _source_label(report_type),
        "percentile_window_weeks": PERCENTILE_WINDOW_WEEKS,
        "min_percentile_weeks": MIN_PERCENTILE_WEEKS,
        "group_labels": group_labels(report_type),
        "cards": [],
        "methodology": _METHODOLOGY,
        "field_dictionary": _FIELD_DICTIONARY,
        "next_actions": [],
    }
    if extra:
        data.update(extra)
    return FunctionResult(
        code=code,
        instrument=None,
        data=data,
        sources=[f"cftc:socrata:{REPORT_DATASETS[report_type]}"],
        warnings=list(warnings or []),
        metadata={
            "fallback": data_mode != "live_official",
            "live": data_mode == "live_official",
            "data_mode": data_mode,
            "report_type": report_type,
        },
    )


def _report_type(value: Any) -> str | None:
    text = str(value or _DEFAULT_REPORT).strip().lower()
    return text if text in REPORT_DATASETS else None


def _lookback(value: Any) -> str | None:
    text = str(value or _DEFAULT_LOOKBACK).strip().upper()
    return text if text in LOOKBACK_WEEKS else None


def _search_matches(rows: list[dict[str, Any]]) -> list[dict[str, str]]:
    seen: set[str] = set()
    matches: list[dict[str, str]] = []
    for row in rows:
        code = str(row.get("cftc_contract_market_code") or "").strip().upper()
        if not is_contract_code(code) or code in seen:
            continue
        seen.add(code)
        matches.append(
            {
                "code": code,
                "market": str(row.get("market_and_exchange_names") or "").strip(),
                "commodity": str(row.get("commodity_name") or "").strip(),
            }
        )
    return matches


def _with_percentiles(history: list[dict[str, Any]]) -> None:
    for field in ("commercial_net", "speculative_net", "open_interest"):
        for record, pctl in zip(history, rolling_percentile(history, field), strict=True):
            record[f"{field}_pctl"] = pctl


def _read(net: Any, reader: Any, percentile: float | None) -> dict[str, str]:
    """Positioning label. A latest week with a missing leg is 'not published', not 'short history'."""
    if net is None:
        return {"bias": "not published", "reading": "not computed"}
    return reader(percentile, net)


def _sentiment(history: list[dict[str, Any]]) -> dict[str, Any]:
    latest = history[-1]
    comm_pctl = latest.get("commercial_net_pctl")
    spec_pctl = latest.get("speculative_net_pctl")
    oi_pctl = latest.get("open_interest_pctl")
    short_history = len(history) < MIN_PERCENTILE_WEEKS
    note = (
        f"Only {len(history)} weeks of history; a percentile needs at least {MIN_PERCENTILE_WEEKS}."
        if short_history
        else None
    )
    return {
        "commercial": {
            "net": latest.get("commercial_net"),
            "net_change": latest.get("commercial_net_chg"),
            "percentile": comm_pctl,
            "sample_weeks": sample_size(history, "commercial_net"),
            "window_weeks": PERCENTILE_WINDOW_WEEKS,
            **_read(latest.get("commercial_net"), commercial_read, comm_pctl),
        },
        "speculative": {
            "net": latest.get("speculative_net"),
            "net_change": latest.get("speculative_net_chg"),
            "percentile": spec_pctl,
            "sample_weeks": sample_size(history, "speculative_net"),
            "window_weeks": PERCENTILE_WINDOW_WEEKS,
            **_read(latest.get("speculative_net"), speculative_read, spec_pctl),
        },
        "open_interest": {
            "value": latest.get("open_interest"),
            "change": latest.get("open_interest_chg"),
            "percentile": oi_pctl,
            "sample_weeks": sample_size(history, "open_interest"),
            "window_weeks": PERCENTILE_WINDOW_WEEKS,
        },
        "history_weeks": len(history),
        "note": note,
    }


def _cards(latest: dict[str, Any], sentiment: dict[str, Any]) -> list[dict[str, Any]]:
    comm = sentiment["commercial"]
    spec = sentiment["speculative"]
    return [
        {"label": "Report date", "value": latest.get("date")},
        {"label": "Open interest", "value": latest.get("open_interest")},
        {"label": "Commercial net", "value": comm.get("net"), "caption": f"{comm['bias']} · {comm['reading']}"},
        {"label": "Speculative net", "value": spec.get("net"), "caption": f"{spec['bias']} · {spec['reading']}"},
        {"label": "Commercial pctl (3Y)", "value": _pct_text(comm.get("percentile"))},
        {"label": "Speculative pctl (3Y)", "value": _pct_text(spec.get("percentile"))},
    ]


@FunctionRegistry.register
class COTFunction(BaseFunction):
    code = "COT"
    name = "Commitments of Traders"
    asset_classes = (AssetClass.COMMODITY, AssetClass.DERIVATIVE)
    category = "macro"
    description = (
        "CFTC Commitments of Traders: market search, weekly report table per trader group "
        "(Legacy, Disaggregated, TFF) with week-on-week changes, three-year percentiles and "
        "net-position and open-interest history, from the keyless CFTC public reporting API."
    )

    def _adapter(self) -> Any:
        injected = getattr(self, "_cot_adapter", None)
        return injected if injected is not None else CftcCotAdapter()

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        report_type = _report_type(params.get("report_type"))
        lookback = _lookback(params.get("lookback"))
        market_param = str(params.get("market") or "").strip().upper()
        query = str(params.get("query") or "").strip()
        search_mode = bool(query) and not market_param
        mode = "search" if search_mode else "report"
        # Invalid selectors are answered before any provider call.
        if report_type is None or lookback is None:
            return _envelope(
                code=self.code,
                status="input_error",
                reason="Choose report type legacy, disaggregated or tff, and lookback 1Y, 3Y, 5Y or MAX.",
                report_type=_DEFAULT_REPORT,
                lookback=_DEFAULT_LOOKBACK,
                mode=mode,
                data_mode="provider_unavailable",
            )
        adapter = self._adapter()

        if search_mode:
            text = sanitize_search_text(query)
            if len(text) < 2:
                return _envelope(
                    code=self.code,
                    status="input_error",
                    reason="Enter at least two characters of a market name, for example GOLD or EURO.",
                    report_type=report_type,
                    lookback=lookback,
                    mode=mode,
                    data_mode="provider_unavailable",
                )
            try:
                rows, cache_state = await adapter.search_markets(report_type, text)
            except CotProviderError as exc:
                return _envelope(
                    code=self.code,
                    status="provider_unavailable",
                    reason=str(exc),
                    report_type=report_type,
                    lookback=lookback,
                    mode=mode,
                    data_mode="provider_unavailable",
                )
            matches = _search_matches(rows)
            status = "ok" if matches else "empty"
            return _envelope(
                code=self.code,
                status=status,
                reason=None if matches else f"No CFTC market name contains {text!r} in the {REPORT_LABELS[report_type]} report.",
                report_type=report_type,
                lookback=lookback,
                mode=mode,
                data_mode="cached_snapshot" if cache_state == "stale" else "live_official",
                extra={"search": matches, "query": text, "cache_state": cache_state},
                warnings=(
                    ["CFTC API unreachable; showing the last cached market search, which may miss new markets."]
                    if cache_state == "stale"
                    else []
                ),
            )

        code = market_param or _DEFAULT_MARKET
        if not is_contract_code(code):
            return _envelope(
                code=self.code,
                status="input_error",
                reason="The market code must be 4 to 8 letters or digits (CFTC contract code, e.g. 088691 for gold).",
                report_type=report_type,
                lookback=lookback,
                mode=mode,
                data_mode="provider_unavailable",
            )

        fetch_weeks = max(LOOKBACK_WEEKS[lookback], PERCENTILE_WINDOW_WEEKS)
        try:
            raw_rows, cache_state = await adapter.market_history(report_type, code, fetch_weeks)
        except CotProviderError as exc:
            return _envelope(
                code=self.code,
                status="provider_unavailable",
                reason=str(exc),
                report_type=report_type,
                lookback=lookback,
                mode=mode,
                data_mode="provider_unavailable",
                extra={"market": {"code": code, "name": None, "commodity": None}},
            )

        history_all = build_history(raw_rows, report_type)
        if not history_all:
            return _envelope(
                code=self.code,
                status="empty",
                reason=f"Contract {code} is not published in the {REPORT_LABELS[report_type]} report.",
                report_type=report_type,
                lookback=lookback,
                mode=mode,
                data_mode="live_official",
                extra={
                    "not_published": True,
                    "market": {"code": code, "name": None, "commodity": None},
                    "cache_state": cache_state,
                    "next_actions": ["Try another report type, for example disaggregated or legacy."],
                },
            )

        _with_percentiles(history_all)
        latest = history_all[-1]
        served = history_all[-LOOKBACK_WEEKS[lookback] :]
        sentiment = _sentiment(history_all)
        stale = cache_state == "stale"
        warnings = (
            [f"CFTC API unreachable; showing the last cached report from {latest['date']}."] if stale else []
        )
        data_mode = "cached_snapshot" if stale else "live_official"
        return _envelope(
            code=self.code,
            status="ok",
            reason=None,
            report_type=report_type,
            lookback=lookback,
            mode=mode,
            data_mode=data_mode,
            warnings=warnings,
            extra={
                "market": {
                    "code": code,
                    "name": latest.get("market"),
                    "commodity": latest.get("commodity"),
                },
                "as_of": latest["date"],
                "history": served,
                "latest": {key: value for key, value in latest.items() if key != "market"},
                "sentiment": sentiment,
                "cards": _cards(latest, sentiment),
                "cache_state": cache_state,
                "group_ids": list(GROUP_IDS),
                "next_actions": (
                    ["Showing the cached report; the CFTC API will be queried again after the next release."]
                    if stale
                    else []
                ),
            },
        )


__all__ = ["COTFunction", "LOOKBACK_WEEKS"]
