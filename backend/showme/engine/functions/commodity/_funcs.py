"""BOIL, BGAS, NGAS, CPF, GLCO, WETR — emtia fonksiyonları (kompakt)."""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument


# H-7 honesty (2026-09-08): the model_* fallback prices baked into
# COMMODITY_CONTRACTS are 2024-era reference levels. Outage rows stamp this
# vintage (reference_vintage / as_of) so the UI can show "reference
# (2024-06)" instead of implying a current market print.
_MODEL_PRICES_VINTAGE = "2024-06"

COMMODITY_CONTRACTS: dict[str, dict[str, Any]] = {
    "CL=F": {
        "name": "WTI Crude Oil",
        "sector": "energy",
        "contract": "NYMEX Light Sweet Crude Oil front month",
        "unit": "USD/bbl",
        "exchange": "NYMEX",
        "model_last": 78.0,
        "model_change_pct": 0.7,
    },
    "BZ=F": {
        "name": "Brent Crude Oil",
        "sector": "energy",
        "contract": "ICE Brent Crude front month",
        "unit": "USD/bbl",
        "exchange": "ICE",
        "model_last": 82.0,
        "model_change_pct": 0.5,
    },
    "NG=F": {
        "name": "Henry Hub Natural Gas",
        "sector": "energy",
        "contract": "NYMEX Henry Hub Natural Gas front month",
        "unit": "USD/MMBtu",
        "exchange": "NYMEX",
        "model_last": 3.25,
        "model_change_pct": -0.8,
    },
    "RB=F": {
        "name": "RBOB Gasoline",
        "sector": "energy",
        "contract": "NYMEX RBOB Gasoline front month",
        "unit": "USD/gal",
        "exchange": "NYMEX",
        "model_last": 2.35,
        "model_change_pct": 0.4,
    },
    "HO=F": {
        "name": "Heating Oil",
        "sector": "energy",
        "contract": "NYMEX Heating Oil front month",
        "unit": "USD/gal",
        "exchange": "NYMEX",
        "model_last": 2.48,
        "model_change_pct": -0.2,
    },
    "GC=F": {
        "name": "Gold",
        "sector": "metals",
        "contract": "COMEX Gold front month",
        "unit": "USD/oz",
        "exchange": "COMEX",
        "model_last": 2450.0,
        "model_change_pct": 0.3,
    },
    "SI=F": {
        "name": "Silver",
        "sector": "metals",
        "contract": "COMEX Silver front month",
        "unit": "USD/oz",
        "exchange": "COMEX",
        "model_last": 29.4,
        "model_change_pct": 0.8,
    },
    "HG=F": {
        "name": "Copper",
        "sector": "metals",
        "contract": "COMEX Copper front month",
        "unit": "USD/lb",
        "exchange": "COMEX",
        "model_last": 4.45,
        "model_change_pct": -0.1,
    },
    "ZC=F": {
        "name": "Corn",
        "sector": "agriculture",
        "contract": "CBOT Corn front month",
        "unit": "US cents/bu",
        "exchange": "CBOT",
        "model_last": 455.0,
        "model_change_pct": 0.2,
    },
    "ZW=F": {
        "name": "Wheat",
        "sector": "agriculture",
        "contract": "CBOT Wheat front month",
        "unit": "US cents/bu",
        "exchange": "CBOT",
        "model_last": 610.0,
        "model_change_pct": -0.4,
    },
    "ZS=F": {
        "name": "Soybeans",
        "sector": "agriculture",
        "contract": "CBOT Soybean front month",
        "unit": "US cents/bu",
        "exchange": "CBOT",
        "model_last": 1180.0,
        "model_change_pct": 0.1,
    },
    "KC=F": {
        "name": "Coffee",
        "sector": "softs",
        "contract": "ICE Coffee C front month",
        "unit": "US cents/lb",
        "exchange": "ICE",
        "model_last": 225.0,
        "model_change_pct": 1.2,
    },
    "SB=F": {
        "name": "Sugar No. 11",
        "sector": "softs",
        "contract": "ICE Sugar No. 11 front month",
        "unit": "US cents/lb",
        "exchange": "ICE",
        "model_last": 20.6,
        "model_change_pct": -0.5,
    },
    "CT=F": {
        "name": "Cotton",
        "sector": "softs",
        "contract": "ICE Cotton No. 2 front month",
        "unit": "US cents/lb",
        "exchange": "ICE",
        "model_last": 76.0,
        "model_change_pct": 0.6,
    },
}


LOCATION_PRESETS: dict[str, dict[str, Any]] = {
    "US_NORTHEAST": {
        "label": "US Northeast",
        "lat": 41.01,
        "lon": -74.0,
        "commodity_context": "natural gas and power demand",
    },
    "US_GULF": {
        "label": "US Gulf Coast",
        "lat": 29.76,
        "lon": -95.37,
        "commodity_context": "oil refining, LNG, and hurricane risk",
    },
    "US_MIDWEST": {
        "label": "US Midwest",
        "lat": 41.88,
        "lon": -87.63,
        "commodity_context": "corn, soybeans, and crop weather",
    },
    # EUROPE_GAS was removed: its "Northwest Europe" label carried Berlin
    # coordinates (52.52, 13.4). EU_NW below is the Rotterdam preset.
    # WETR#1: the pane and manifest offer these regions; each needs its own
    # coordinates (they previously fell back to New York weather).
    "EU_NW": {
        "label": "Northwest Europe (Rotterdam)",
        "lat": 51.92,
        "lon": 4.48,
        "commodity_context": "European gas, power and heating demand",
    },
    "ASIA_EAST": {
        "label": "East Asia (Shanghai)",
        "lat": 31.23,
        "lon": 121.47,
        "commodity_context": "East Asian power and cooling demand",
    },
    "BRAZIL_SE": {
        "label": "Southeast Brazil (Sao Paulo)",
        "lat": -23.55,
        "lon": -46.63,
        "commodity_context": "coffee and sugar crop weather",
    },
}


FORECAST_REFERENCE_ROWS: list[dict[str, Any]] = [
    {"commodity": "WTI crude oil", "year": 2025, "forecast_value": 76.0, "unit": "USD/bbl"},
    {"commodity": "WTI crude oil", "year": 2026, "forecast_value": 82.0, "unit": "USD/bbl"},
    {"commodity": "WTI crude oil", "year": 2027, "forecast_value": 79.0, "unit": "USD/bbl"},
    {"commodity": "WTI crude oil", "year": 2028, "forecast_value": 77.0, "unit": "USD/bbl"},
    {"commodity": "Natural gas", "year": 2025, "forecast_value": 3.25, "unit": "USD/MMBtu"},
    {"commodity": "Natural gas", "year": 2026, "forecast_value": 3.60, "unit": "USD/MMBtu"},
    {"commodity": "Natural gas", "year": 2027, "forecast_value": 3.45, "unit": "USD/MMBtu"},
    {"commodity": "Natural gas", "year": 2028, "forecast_value": 3.35, "unit": "USD/MMBtu"},
    {"commodity": "Gold", "year": 2025, "forecast_value": 2350.0, "unit": "USD/oz"},
    {"commodity": "Gold", "year": 2026, "forecast_value": 2450.0, "unit": "USD/oz"},
    {"commodity": "Gold", "year": 2027, "forecast_value": 2380.0, "unit": "USD/oz"},
    {"commodity": "Gold", "year": 2028, "forecast_value": 2300.0, "unit": "USD/oz"},
    {"commodity": "Copper", "year": 2025, "forecast_value": 9300.0, "unit": "USD/mt"},
    {"commodity": "Copper", "year": 2026, "forecast_value": 9700.0, "unit": "USD/mt"},
    {"commodity": "Copper", "year": 2027, "forecast_value": 9900.0, "unit": "USD/mt"},
    {"commodity": "Copper", "year": 2028, "forecast_value": 10100.0, "unit": "USD/mt"},
]


def _truthy(value: Any) -> bool:
    return str(value or "").strip().lower() in {"1", "true", "yes", "y", "on"}


def _finite(value: Any) -> float | None:
    try:
        out = float(value)
    except Exception:
        return None
    return out if math.isfinite(out) else None


def _int_param(params: dict[str, Any], key: str, default: int, low: int, high: int) -> int:
    try:
        value = int(float(params.get(key, default)))
    except Exception:
        value = default
    return max(low, min(value, high))


def _period_for_days(days: int) -> str:
    if days <= 31:
        return "1mo"
    if days <= 93:
        return "3mo"
    if days <= 186:
        return "6mo"
    if days <= 370:
        return "1y"
    return "3y"


def _date_label(value: Any) -> str:
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, datetime):
        return value.date().isoformat()
    return str(value)[:10]


def _history_rows(df: Any, symbol: str, limit: int = 260) -> list[dict[str, Any]]:
    if df is None or getattr(df, "empty", True):
        return []
    rows: list[dict[str, Any]] = []
    for idx, row in df.tail(limit).iterrows():
        close = _finite(row.get("close"))
        if close is None:
            continue
        rows.append({
            "date": _date_label(idx),
            "symbol": symbol,
            "open": _finite(row.get("open")),
            "high": _finite(row.get("high")),
            "low": _finite(row.get("low")),
            "close": close,
            "volume": _finite(row.get("volume")),
        })
    return rows


async def _symbol_history(
    yfinance: Any,
    symbol: str,
    *,
    days: int,
    timeout: float,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Daily OHLCV history for one commodity symbol via the wired provider.

    Reuses the exact ``_contract_snapshot`` history leg (period bucket, bar
    cap, adapter request shape) so BOIL/BGAS/CPF history carries the same
    point schema as before: ``{date, symbol, open, high, low, close,
    volume}``. Any failure returns ``([], [error])`` — callers must leave
    the row without history rather than fabricate a series.
    """
    inst = Instrument(symbol=symbol, asset_class=AssetClass.COMMODITY)
    limit = min(max(days, 2), 500)
    try:
        df = await asyncio.wait_for(
            yfinance.fetch(DataRequest(
                kind=DataKind.OHLCV,
                instrument=inst,
                limit=limit,
                extra={"period": _period_for_days(days), "timeout": timeout},
            )),
            timeout=max(timeout + 1.0, 3.0),
        )
    except Exception as exc:  # noqa: BLE001 — history is best-effort
        return [], [f"{symbol} history: {str(exc) or type(exc).__name__}"]
    return _history_rows(df, symbol, limit=limit), []


async def _yahoo_chart_ohlcv(
    symbol: str,
    timeout: float,
    *,
    range_: str = "3mo",
) -> list[dict[str, Any]]:
    """Keyless Yahoo chart API daily OHLCV points for one symbol.

    Parses the same endpoint CPF already uses (``_yahoo_history``) into the
    BOIL/BGAS history point schema: ``{date, symbol, open, high, low, close,
    volume}`` in ascending date order. Raises on any fetch/parse failure so
    callers can degrade to "no history" explicitly (never a fabricated
    point). No API key required.
    """
    from showme.providers._http import get_client  # keyless shared client (async)

    client = await get_client()
    url = (
        "https://query1.finance.yahoo.com/v8/finance/chart/"
        f"{symbol}?range={range_}&interval=1d"
    )
    resp = await client.get(
        url,
        timeout=timeout,
        headers={"User-Agent": "showMe research contact@example.com"},
    )
    payload = resp.json()
    result = (payload or {}).get("chart", {}).get("result")
    if not result:
        return []
    node = result[0]
    timestamps = node.get("timestamp") or []
    quote = (node.get("indicators", {}).get("quote") or [{}])[0]
    opens = quote.get("open") or []
    highs = quote.get("high") or []
    lows = quote.get("low") or []
    closes = quote.get("close") or []
    volumes = quote.get("volume") or []

    def _at(values: list[Any], index: int) -> float | None:
        return _finite(values[index]) if index < len(values) else None

    rows: list[dict[str, Any]] = []
    for index, ts in enumerate(timestamps):
        close = _at(closes, index)
        if close is None:
            continue
        date = datetime.fromtimestamp(int(ts), tz=timezone.utc).date().isoformat()
        rows.append({
            "date": date,
            "symbol": symbol,
            "open": _at(opens, index),
            "high": _at(highs, index),
            "low": _at(lows, index),
            "close": close,
            "volume": _at(volumes, index),
        })
    return rows


def _model_row(symbol: str) -> dict[str, Any]:
    meta = COMMODITY_CONTRACTS[symbol]
    last = float(meta["model_last"])
    change_pct = float(meta["model_change_pct"])
    prev = last / (1 + change_pct / 100) if change_pct != -100 else None
    return {
        "symbol": symbol,
        "name": meta["name"],
        "sector": meta["sector"],
        "contract": meta["contract"],
        "unit": meta["unit"],
        "exchange": meta["exchange"],
        "last": round(last, 6),
        "prev": round(prev, 6) if prev is not None else None,
        "change": round(last - prev, 6) if prev is not None else None,
        "change_pct": round(change_pct, 4),
        "high": None,
        "low": None,
        "volume": None,
        "source": "commodity_reference_model",
        "source_mode": "model",
        # H-7: as_of is the REFERENCE VINTAGE of the hardcoded price, not
        # the render date — stamping today's date on a 2024-era constant
        # disguised stale data as fresh.
        "as_of": _MODEL_PRICES_VINTAGE,
        "reference_vintage": _MODEL_PRICES_VINTAGE,
    }


_EIA_SERIES_META: dict[str, dict[str, Any]] = {
    "HENRYHUB": {
        "name": "Henry Hub Natural Gas",
        "sector": "energy",
        "contract": "EIA Henry Hub Natural Gas spot price (daily)",
        "unit": "USD/MMBtu",
        "exchange": "EIA",
    },
}


def _eia_spot_rows(
    df: Any, symbol: str = "HENRYHUB",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Normalize an EIA price series into the shared commodity SpotRow shape.

    ``eia_adapter.series_data`` returns a frame indexed by ``period`` with
    ``value``/``series``/``units`` columns. The shared commodity pane
    (BGAS/NGAS/BOIL) reads ``last``/``as_of``/``change_pct``, so serving the
    raw records made every EIA row invisible in the grid while the pill still
    claimed a live quote (audit A3-H). Returns the row set plus the ascending
    close history for the pane chart. Never fabricates a point: periods
    without a finite value are skipped, and an empty result stays empty.
    """
    meta = _EIA_SERIES_META.get(symbol, _EIA_SERIES_META["HENRYHUB"])
    rows: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []
    if df is None or getattr(df, "empty", True) or not hasattr(df, "iterrows"):
        return rows, history
    try:
        frame = df.sort_index()  # oldest → newest, whatever order the API sent
    except Exception:  # noqa: BLE001 — defensive: keep the caller's order
        frame = df
    for idx, record in frame.iterrows():
        value = _finite(record.get("value")) if hasattr(record, "get") else None
        if value is None:
            continue
        history.append({"date": _date_label(idx), "symbol": symbol, "close": value})
    if not history:
        return rows, history
    last = history[-1]["close"]
    prev = history[-2]["close"] if len(history) >= 2 else None
    unit = None
    try:
        unit = str(frame.iloc[-1].get("units") or "").strip() or None
    except Exception:  # noqa: BLE001 — units is metadata, never fatal
        unit = None
    rows.append({
        "symbol": symbol,
        "name": meta["name"],
        "sector": meta["sector"],
        "contract": meta["contract"],
        "unit": unit or meta["unit"],
        "exchange": meta["exchange"],
        "last": last,
        "prev": prev,
        "change": last - prev if prev not in (None, 0) else None,
        "change_pct": (last / prev - 1) * 100 if prev not in (None, 0) else None,
        "open": None,
        "high": None,
        "low": None,
        "volume": None,
        "source": "eia",
        "source_mode": "live_eia",
        "as_of": history[-1]["date"],
    })
    return rows, history


async def _contract_snapshot(
    yfinance: Any,
    symbol: str,
    *,
    days: int,
    timeout: float,
    include_history: bool,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]], list[str]]:
    meta = COMMODITY_CONTRACTS[symbol]
    errors: list[str] = []
    quote: Any = None
    history: list[dict[str, Any]] = []
    if yfinance:
        inst = Instrument(symbol=symbol, asset_class=AssetClass.COMMODITY)
        try:
            quote = await asyncio.wait_for(
                yfinance.fetch(DataRequest(
                    kind=DataKind.QUOTE,
                    instrument=inst,
                    extra={"timeout": timeout},
                )),
                timeout=timeout + 0.5,
            )
        except Exception as exc:
            # GLCO#1-RQ: a timeout has an empty message; name the exception type.
            errors.append(f"{symbol} quote: {str(exc) or type(exc).__name__}")
        if include_history:
            history, history_errors = await _symbol_history(
                yfinance, symbol, days=days, timeout=timeout,
            )
            errors.extend(history_errors)

    last = _finite(getattr(quote, "last", None))
    prev = _finite(getattr(quote, "close_prev", None))
    high = _finite(getattr(quote, "high_24h", None))
    low = _finite(getattr(quote, "low_24h", None))
    open_ = _finite(getattr(quote, "open_24h", None))
    volume = _finite(getattr(quote, "volume_24h", None))
    source = getattr(quote, "source", None) or "yfinance"
    as_of = getattr(getattr(quote, "timestamp", None), "isoformat", lambda: None)()

    if last is None and history:
        last = _finite(history[-1].get("close"))
        prev = _finite(history[-2].get("close")) if len(history) >= 2 else None
        high = _finite(history[-1].get("high"))
        low = _finite(history[-1].get("low"))
        open_ = _finite(history[-1].get("open"))
        volume = _finite(history[-1].get("volume"))
        source = "yfinance_chart"
        as_of = history[-1].get("date")

    if last is None:
        return None, history, errors

    change = last - prev if prev not in (None, 0) else None
    change_pct = (last / prev - 1) * 100 if prev not in (None, 0) else None
    return {
        "symbol": symbol,
        "name": meta["name"],
        "sector": meta["sector"],
        "contract": meta["contract"],
        "unit": meta["unit"],
        "exchange": meta["exchange"],
        "last": last,
        "prev": prev,
        "change": change,
        "change_pct": change_pct,
        "open": open_,
        "high": high,
        "low": low,
        "volume": volume,
        "source": source,
        "source_mode": "live_yfinance",
        "as_of": as_of or datetime.now(timezone.utc).isoformat(),
    }, history, errors


class _QuoteStampProbe:
    """GLCO#2: passes a yfinance-shaped provider through and records, per symbol,
    whether the quote carried an exchange time. The shared snapshot helper falls
    back to the fetch time when it does not; GLCO uses this record to refuse
    that row. The helper itself is left unchanged for BOIL/BGAS/CPF."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.stamped: dict[str, bool] = {}

    async def fetch(self, request: Any) -> Any:
        quote = await self._inner.fetch(request)
        symbol = str(getattr(getattr(request, "instrument", None), "symbol", "") or "")
        stamp = getattr(getattr(quote, "timestamp", None), "isoformat", lambda: None)()
        self.stamped[symbol] = bool(stamp)
        return quote


def _filter_sector(rows: list[dict[str, Any]], sector: Any) -> list[dict[str, Any]]:
    key = str(sector or "all").strip().lower()
    if key in {"", "all"}:
        return rows
    if key == "ags":
        key = "ag"
    return [row for row in rows if key in str(row.get("sector", "")).lower()]


def _provider_unavailable_payload(reason: str, next_actions: list[str]) -> dict[str, Any]:
    return {
        "status": "provider_unavailable",
        "reason": reason,
        "rows": [],
        "next_actions": next_actions,
    }


_BOIL_EQUAL_VOLUME_FLAG = "equal_to_adjacent_bar"


def _flag_repeated_volume(points: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """BOIL#6: flag both bars of an equal consecutive volume pair; keep values.

    Upstream daily bars sometimes show the same volume on consecutive sessions
    while the prices differ. The upstream data does not say which bar of the
    pair is the duplicate, so no value is nulled and neither bar is labelled as
    the copy; both carry the flag so the pair is visible as unverified.
    """
    out = [dict(point) for point in points]
    for i in range(1, len(out)):
        volume = out[i].get("volume")
        if volume is not None and volume > 0 and volume == out[i - 1].get("volume"):
            out[i - 1]["volume_flag"] = _BOIL_EQUAL_VOLUME_FLAG
            out[i]["volume_flag"] = _BOIL_EQUAL_VOLUME_FLAG
    return out


@FunctionRegistry.register
class BOILFunction(BaseFunction):
    """BOIL — WTI / Brent / Dubai oil spot + spread."""
    code = "BOIL"
    name = "Oil Spot"
    asset_classes = (AssetClass.COMMODITY,)
    category = "commodity"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        days = _int_param(params, "days", 365, 20, 1095)
        timeout = max(1.0, min(float(params.get("quote_timeout", params.get("yfinance_timeout", 4))), 8.0))
        live = _truthy(params.get("live", True))
        # BOIL#3: show_spread gates the Brent-WTI envelope (manifest default on).
        show_spread = _truthy(params.get("show_spread", True))
        selector = str(params.get("benchmark") or params.get("contract") or "").strip().upper()
        requested = (
            instrument.symbol.strip().upper()
            if instrument and instrument.symbol
            and instrument.symbol.strip().upper() in {"CL=F", "BZ=F"}
            else ""
        )
        # Audit A8-H: the workspace default for BOIL is CL=F (symbols.ts:217)
        # and treating it as the SOLE leg made the advertised Brent−WTI spread
        # card unreachable. The pane's identity is the PAIR: always fetch both
        # legs and use the requested instrument only for ROW ORDER. An explicit
        # benchmark/contract selector (API consumers only) still narrows to a
        # single leg.
        if selector in {"WTI", "CL", "CL=F"}:
            symbols = ["CL=F"]
        elif selector in {"BRENT", "BZ", "BZ=F"}:
            symbols = ["BZ=F"]
        else:
            symbols = ["BZ=F", "CL=F"] if requested == "BZ=F" else ["CL=F", "BZ=F"]

        rows: list[dict[str, Any]] = []
        chart_history: list[dict[str, Any]] = []
        # BOIL#1: each leg keeps its own series. `history` (first leg with
        # data) is kept for existing consumers; the pane must read
        # `history_by_symbol` so a Brent card never shows WTI's closes.
        history_by_symbol: dict[str, list[dict[str, Any]]] = {}
        provider_errors: list[str] = []
        if live and self.deps.yfinance:
            tasks = [
                _contract_snapshot(
                    self.deps.yfinance,
                    sym,
                    days=days,
                    timeout=timeout,
                    include_history=True,
                )
                for sym in symbols
            ]
            results = await asyncio.gather(*tasks)
            for sym, (row, history, errors) in zip(symbols, results):
                provider_errors.extend(errors)
                history = _flag_repeated_volume(history)
                if row:
                    if row.get("source") == "yfinance_chart" and history:
                        # Row built from the last history bar: same volume and flag.
                        last_bar = history[-1]
                        row["volume"] = last_bar.get("volume")
                        if "volume_flag" in last_bar:
                            row["volume_flag"] = last_bar["volume_flag"]
                    rows.append(row)
                history_by_symbol[sym] = history
                if not chart_history and history:
                    chart_history = history

        source_mode = "live_yfinance" if rows else "model"
        if not rows and not live:
            rows = [_model_row(sym) for sym in symbols]
        if not rows:
            data = _provider_unavailable_payload(
                "WTI/Brent futures quote provider returned no usable live oil rows.",
                [
                    "Retry after the public futures quote provider recovers.",
                    "Choose WTI or Brent explicitly, or run with live=false for the labelled reference model.",
                ],
            )
            data.update({
                "contracts": [COMMODITY_CONTRACTS[s] for s in symbols],
                "methodology": "BOIL reads WTI CL=F and Brent BZ=F front-month futures. It only reports OK when a last price or chart-derived close is available.",
                "field_dictionary": _commodity_field_dictionary(),
            })
            return FunctionResult(
                code=self.code,
                instrument=None,
                data=data,
                sources=["yfinance_futures"],
                warnings=provider_errors,
                metadata={"provider_errors": provider_errors or ["oil futures quotes unavailable"]},
            )

        spread = None
        if show_spread and len(rows) >= 2 and rows[0].get("last") is not None and rows[1].get("last") is not None:
            by_symbol = {row["symbol"]: row for row in rows}
            if "BZ=F" in by_symbol and "CL=F" in by_symbol:
                spread = by_symbol["BZ=F"]["last"] - by_symbol["CL=F"]["last"]

        # BOIL#5: describe the data actually served, not a fixed claim.
        if source_mode == "live_yfinance":
            legs_with_history = [sym for sym in symbols if history_by_symbol.get(sym)]
            if legs_with_history:
                history_clause = "history is daily OHLCV from Yahoo chart data per leg (history_by_symbol)"
                if len(legs_with_history) < len(symbols):
                    missing = [sym for sym in symbols if sym not in legs_with_history]
                    history_clause += f"; no history returned for {', '.join(missing)}"
            else:
                history_clause = f"no daily history was returned for {', '.join(symbols)}"
            boil_methodology = (
                "BOIL reports front-month WTI (CL=F) and Brent (BZ=F) futures from live quotes. "
                "Change % is (last / previous close - 1) * 100; " + history_clause + "."
            )
        else:
            boil_methodology = (
                "BOIL reference model: fixed reference levels dated "
                f"{_MODEL_PRICES_VINTAGE} (reference_vintage), NOT live prices. "
                "Change % is the reference change_pct; no daily history is served."
            )
        data = {
            "status": "ok" if source_mode == "live_yfinance" else "reference_model",
            "market": "oil",
            "benchmark": selector or "WTI/BRENT",
            "source_mode": source_mode,
            "rows": rows,
            "history": chart_history,
            "history_by_symbol": {sym: history_by_symbol.get(sym, []) for sym in symbols},
            "spread": spread,
            "show_spread": show_spread,
            "methodology": boil_methodology,
            "field_dictionary": _commodity_field_dictionary(),
        }
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=["yfinance_futures" if source_mode == "live_yfinance" else "commodity_reference_model"],
            warnings=provider_errors,
            metadata={"degraded": source_mode != "live_yfinance"} if source_mode != "live_yfinance" else {},
        )


# BGAS identity: the Henry Hub natural-gas spot monitor. The only contract it
# serves is NG=F; any other contract is refused with an explicit input_error
# instead of being served (or swapped for NG=F) under the natural-gas title.
BGAS_CONTRACT = "NG=F"
_BGAS_UNIT = "USD/MMBtu"
_BGAS_RANGE_DAYS: dict[str, int] = {"1M": 30, "3M": 91, "6M": 182, "1Y": 365}
_BASIS_VIEW = "basis"
_BASIS_METHOD = (
    "Basis = NG=F front-month daily close minus EIA Henry Hub spot (USD/MMBtu), on dates "
    "both series observe. A date missing from either series is dropped; no value is "
    "zero-filled or carried forward. Positive basis: futures above spot."
)
_EIA_KEY_REASON = (
    "EIA_API_KEY is not set. The basis needs the EIA Henry Hub spot series, which takes a "
    "free EIA key. The Spot tab still shows the NG=F quote."
)
_EIA_KEY_NEXT_ACTION = "Set EIA_API_KEY (free key at eia.gov/opendata), then reopen the basis tab."


def _eia_key_present(eia: Any) -> bool:
    """True only when an EIA adapter is wired and carries a non-empty key."""
    if eia is None:
        return False
    try:
        return bool(str(getattr(eia, "api_key", "") or "").strip())
    except Exception:  # noqa: BLE001 - a key lookup that fails is an absent key
        return False


def _basis_points(futures: list[dict[str, Any]], spot: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Futures minus spot on each date both series observe, ascending by date."""
    futures_by_day: dict[str, float] = {}
    for item in futures:
        close = _finite(item.get("close"))
        if close is not None:
            futures_by_day[str(item.get("date", ""))[:10]] = close
    points: list[dict[str, Any]] = []
    for item in sorted(spot, key=lambda p: str(p.get("date", ""))[:10]):
        day = str(item.get("date", ""))[:10]
        spot_close = _finite(item.get("close"))
        futures_close = futures_by_day.get(day)
        if spot_close is None or futures_close is None:
            continue
        points.append({
            "date": day,
            "futures": round(futures_close, 4),
            "spot": round(spot_close, 4),
            "basis": round(futures_close - spot_close, 4),
        })
    return points
_BGAS_INTERVALS: tuple[str, ...] = ("1d",)
# Sanctioned data_mode values (tests/test_data_mode_vocabulary.py): EIA is an
# official live publisher, the model row is a computed state.
_BGAS_DATA_MODE: dict[str, str] = {
    "live_yfinance": "live_yfinance",
    "live_eia": "live_official",
    "model": "modeled",
}


def _ng_front_month(today: Any) -> tuple[str, str]:
    """Front NYMEX natural-gas delivery month and its last trade date.

    Computed from the published contract rule: trading ends three business
    days before the first calendar day of the delivery month. Weekends are
    skipped; exchange holidays are not modelled, so the last-trade date can be
    one business day late around a holiday. Returns ("YYYY-MM", "YYYY-MM-DD").
    """
    from datetime import date, timedelta

    if isinstance(today, datetime):
        today = today.date()
    year, month = today.year, today.month
    for _ in range(24):
        first = date(year, month, 1)
        last_trade = first
        business_days = 0
        while business_days < 3:
            last_trade -= timedelta(days=1)
            if last_trade.weekday() < 5:
                business_days += 1
        if last_trade >= today:
            return f"{year:04d}-{month:02d}", last_trade.isoformat()
        month += 1
        if month == 13:
            month, year = 1, year + 1
    raise RuntimeError("no NG delivery month found within 24 months")


def _bgas_model_vintage_day(as_of: Any) -> Any:
    """Day the reference model price was quoted, from its ``YYYY-MM`` vintage.

    Returns None when the vintage cannot be parsed, so no expiry is invented.
    """
    from datetime import date

    text = str(as_of or "").strip()
    try:
        year_text, month_text = text[:7].split("-")
        return date(int(year_text), int(month_text), 1)
    except (ValueError, TypeError):
        return None


def _bgas_decorate_rows(rows: list[dict[str, Any]], *, as_of_day: Any) -> list[dict[str, Any]]:
    """Add contract_unit, expiry and data_mode to every BGAS row.

    Futures rows get the front-month delivery as of the day the price was
    quoted: today for live rows, the reference vintage for the model row (so a
    2024 price is never paired with a 2026 contract). The EIA spot series has no
    delivery month, so its expiry is explicitly null.
    """
    out: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["contract_unit"] = _BGAS_UNIT
        item["data_mode"] = _BGAS_DATA_MODE.get(str(item.get("source_mode")), "explicit_unavailable")
        if item.get("source") == "eia":
            item["expiry_month"] = None
            item["expiry_last_trade"] = None
            item["expiry_basis"] = "spot_no_delivery_month"
        elif item.get("source_mode") == "model":
            vintage_day = _bgas_model_vintage_day(item.get("reference_vintage") or item.get("as_of"))
            if vintage_day is None:
                item["expiry_month"] = None
                item["expiry_last_trade"] = None
                item["expiry_basis"] = "unknown_price_vintage"
            else:
                expiry_month, last_trade = _ng_front_month(vintage_day)
                item["expiry_month"] = expiry_month
                item["expiry_last_trade"] = last_trade
                item["expiry_basis"] = "nymex_ng_rule_weekends_only_at_price_vintage"
        else:
            expiry_month, last_trade = _ng_front_month(as_of_day)
            item["expiry_month"] = expiry_month
            item["expiry_last_trade"] = last_trade
            item["expiry_basis"] = "nymex_ng_rule_weekends_only"
        out.append(item)
    return out


_BGAS_PREV_TOLERANCE = 1e-4  # relative; a quote prev within 0.01% of the bar is the same print


def _bgas_unreconciled(
    row: dict[str, Any],
    warnings: list[str],
    reason: str,
) -> dict[str, Any]:
    """BGAS#1: label a quote previousClose that no daily bar could verify.

    The quote's own previousClose is kept (no value is invented), but the row
    says so and the warning names the reason, so the change is never silently
    trusted.
    """
    row = dict(row)
    row["prev_source"] = "quote_unreconciled"
    quote_prev = _finite(row.get("prev"))
    if quote_prev is not None:
        warnings.append(
            f"NG=F quote previousClose {quote_prev} is not reconciled with the daily bars "
            f"({reason}); the change uses the unverified quote previousClose."
        )
    return row


def _bgas_reconcile_prev(
    row: dict[str, Any] | None,
    history: list[dict[str, Any]],
    warnings: list[str],
) -> dict[str, Any] | None:
    """Cross-check the quote's previous close against the daily bars.

    BGAS#1: the chart meta ``previousClose`` is not verified against the bars
    fetched in the same call, so a stale prior close produced a false change.
    The prior session's close is the bar before the quote's session; when the
    quote disagrees with it, the change is taken from the bars and a warning
    names both values. When the bars cannot place the quote's session, the
    quote's own previous close is kept and no reconciliation is claimed.
    """
    if row is None:
        return row
    if len(history) < 2:
        return _bgas_unreconciled(row, warnings, "fewer than two daily bars")
    # NGAS#2: the session day is the US Eastern trade day, not the UTC date.
    quote_day = _exchange_trade_day(row.get("as_of"))
    dates = [str(h.get("date") or "")[:10] for h in history]
    bar_prev: float | None = None
    bar_day: str | None = None
    if quote_day in dates:
        idx = dates.index(quote_day)
        if idx >= 1:
            bar_prev = _finite(history[idx - 1].get("close"))
            bar_day = dates[idx - 1]
    elif quote_day and dates[-1] < quote_day:
        # The quote's session has no bar yet: the last bar is the prior close.
        bar_prev = _finite(history[-1].get("close"))
        bar_day = dates[-1]
    if bar_prev is None or bar_prev <= 0:
        return _bgas_unreconciled(row, warnings, "the daily bars cannot place the quote session")
    quote_prev = _finite(row.get("prev"))
    row = dict(row)
    if quote_prev is not None and abs(quote_prev - bar_prev) <= _BGAS_PREV_TOLERANCE * abs(bar_prev):
        row["prev_source"] = "quote"
        return row
    if quote_prev is not None:
        warnings.append(
            f"NG=F quote previousClose {quote_prev} disagrees with the daily bar close "
            f"{bar_prev} for {bar_day}; the change is computed from the daily bars."
        )
    last = _finite(row.get("last"))
    # Keep the quote's own value so a later check (NGAS) labels the replacement.
    row["quote_previous_close"] = quote_prev
    row["prev"] = bar_prev
    row["prev_source"] = "daily_bars"
    row["prev_as_of"] = bar_day
    row["change"] = last - bar_prev if last is not None else None
    row["change_pct"] = (last / bar_prev - 1) * 100 if last is not None else None
    return row


@FunctionRegistry.register
class BGASFunction(BaseFunction):
    """BGAS — Henry Hub natural gas spot (NG=F front month, or EIA HENRYHUB)."""
    code = "BGAS"
    name = "Natural Gas Spot"
    description = (
        "Henry Hub natural gas spot: live NG=F front-month quote with daily OHLCV "
        "history, or the EIA Henry Hub spot series when configured. Serves NG=F "
        "only; other contracts are refused with an explicit input_error."
    )
    asset_classes = (AssetClass.COMMODITY,)
    category = "commodity"

    def _input_error(self, contract: str, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "input_error",
                "reason": reason,
                "symbol": contract,
                "contract": BGAS_CONTRACT,
                "contract_unit": _BGAS_UNIT,
                "data_mode": "explicit_unavailable",
                "rows": [],
                "history": [],
                "candles": [],
                "next_actions": [f"Request contract={BGAS_CONTRACT} (Henry Hub natural gas)."],
                "methodology": "BGAS serves the Henry Hub natural gas contract only; no other instrument is substituted.",
                "field_dictionary": _commodity_field_dictionary(),
            },
            sources=[],
            warnings=[reason],
        )

    async def _basis(self, days: int, timeout: float) -> FunctionResult:
        """NG=F front-month minus EIA Henry Hub spot, on the dates both series observe.

        Without an EIA key nothing is fetched and the state says so. With a key the EIA
        spot series and the NG=F daily closes are read; a date missing from either side
        is dropped, never filled with a zero or a carried value.
        """
        timeout = max(1.0, min(float(timeout), 12.0))
        if not _eia_key_present(self.deps.eia):
            return self._basis_result(
                status="needs_eia_key",
                reason=_EIA_KEY_REASON,
                points=[],
                sources=[],
                errors=[],
            )
        errors: list[str] = []
        spot_history: list[dict[str, Any]] = []
        try:
            spot_df = await self.deps.eia.fetch(DataRequest(
                kind=DataKind.ECON_SERIES, symbols=["HENRYHUB"]))
            _rows, spot_history = _eia_spot_rows(spot_df, "HENRYHUB")
            if not spot_history:
                errors.append("eia: no usable Henry Hub rows in the series response")
        except Exception as exc:  # noqa: BLE001 - reported as a named state
            errors.append(f"eia: {str(exc) or type(exc).__name__}")
        futures_history: list[dict[str, Any]] = []
        if self.deps.yfinance:
            _row, futures_history, snapshot_errors = await _contract_snapshot(
                self.deps.yfinance,
                BGAS_CONTRACT,
                days=days,
                timeout=timeout,
                include_history=True,
            )
            errors.extend(snapshot_errors)
        else:
            errors.append("yfinance: no futures source is configured")
        cutoff = (datetime.now(timezone.utc).date() - timedelta(days=days)).isoformat()
        spot_history = [p for p in spot_history if str(p.get("date", ""))[:10] >= cutoff]
        futures_history = [p for p in futures_history if str(p.get("date", ""))[:10] >= cutoff]
        points = _basis_points(futures_history, spot_history)
        sources = [name for name, present in (("yfinance", bool(futures_history)), ("eia", bool(spot_history))) if present]
        if points:
            return self._basis_result(status="ok", reason=None, points=points, sources=sources, errors=errors,
                                      spot_as_of=spot_history[-1]["date"],
                                      futures_as_of=futures_history[-1]["date"])
        status = "provider_unavailable" if errors else "empty"
        reason = "; ".join(errors) if errors else "no date is observed by both NG=F and the EIA Henry Hub spot series in this window"
        return self._basis_result(status=status, reason=reason, points=[], sources=sources, errors=errors)

    def _basis_result(
        self,
        *,
        status: str,
        reason: str | None,
        points: list[dict[str, Any]],
        sources: list[str],
        errors: list[str],
        spot_as_of: str | None = None,
        futures_as_of: str | None = None,
    ) -> FunctionResult:
        data = {
            "status": status,
            "view": _BASIS_VIEW,
            "contract": BGAS_CONTRACT,
            "symbol": BGAS_CONTRACT,
            "contract_unit": _BGAS_UNIT,
            "source_mode": "live_basis" if status == "ok" else status,
            "reason": reason,
            "basis_rows": points,
            "basis_as_of": points[-1]["date"] if points else None,
            "spot_as_of": spot_as_of,
            "futures_as_of": futures_as_of,
            "eia_key_required": True,
            "rows": [],
            "history": [],
            "candles": [],
            "methodology": _BASIS_METHOD,
            "field_dictionary": _commodity_field_dictionary(),
            "next_actions": [] if status == "ok" else [_EIA_KEY_NEXT_ACTION if status == "needs_eia_key" else "Retry once the providers recover."],
        }
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=sources,
            warnings=[*errors] if errors else ([reason] if reason and status != "ok" else []),
        )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        live = _truthy(params.get("live", True) or params.get("live_screen"))
        contract = str(params.get("contract") or (instrument.symbol if instrument else "") or BGAS_CONTRACT).strip().upper()
        if contract != BGAS_CONTRACT:
            return self._input_error(
                contract,
                f"BGAS is the Henry Hub natural gas spot monitor and serves {BGAS_CONTRACT} only; "
                f"contract {contract!r} is not a natural gas contract and is not served here.",
            )
        interval = str(params.get("interval") or _BGAS_INTERVALS[0]).strip().lower()
        if interval not in _BGAS_INTERVALS:
            return self._input_error(
                contract,
                f"BGAS serves daily bars only (interval=1d); got interval={interval!r}.",
            )
        # range is the advertised window and wins whenever it is sent. The
        # agent router always injects a days default next to the caller's
        # range, so reading days first silently ignored range. days is honoured
        # only for callers that send no range at all.
        if params.get("range") not in (None, ""):
            range_key = str(params.get("range")).strip().upper()
            if range_key not in _BGAS_RANGE_DAYS:
                return self._input_error(
                    contract,
                    f"BGAS range {range_key!r} is not supported; use one of {', '.join(_BGAS_RANGE_DAYS)}.",
                )
            days = _BGAS_RANGE_DAYS[range_key]
        elif params.get("days") not in (None, ""):
            days = _int_param(params, "days", 365, 20, 1095)
        else:
            days = _BGAS_RANGE_DAYS["1Y"]
        if str(params.get("view") or "spot").strip().lower() == _BASIS_VIEW:
            # The basis view is its own envelope (NG=F minus EIA Henry Hub spot). It reads
            # the EIA key itself and never falls back to the spot rows.
            return await self._basis(days, float(params.get("quote_timeout", 8)))
        quote_timeout = max(1.0, min(float(params.get("quote_timeout", params.get("yfinance_timeout", 4))), 8.0))
        as_of_day = datetime.now(timezone.utc).date()
        symbol = BGAS_CONTRACT
        provider_errors: list[str] = []
        try:
            if self.deps.eia:
                df = await self.deps.eia.fetch(DataRequest(
                    kind=DataKind.ECON_SERIES, symbols=["HENRYHUB"]))
                eia_rows, eia_history = _eia_spot_rows(df, "HENRYHUB")
                if eia_rows:
                    rows = _bgas_decorate_rows(eia_rows, as_of_day=as_of_day)
                    return FunctionResult(
                        code=self.code,
                        instrument=None,
                        data={
                            "status": "ok",
                            "contract": BGAS_CONTRACT,
                            "symbol": "HENRYHUB",
                            "contract_unit": _BGAS_UNIT,
                            "data_mode": _BGAS_DATA_MODE["live_eia"],
                            "source_mode": "live_eia",
                            "as_of": rows[0].get("as_of"),
                            "expiry_month": None,
                            "rows": rows,
                            "history": eia_history,
                            "candles": eia_history,
                            "methodology": (
                                "BGAS reads Henry Hub natural gas spot data from EIA "
                                "when configured. Change % is (last / previous period "
                                "- 1) * 100; history is the daily EIA spot series. "
                                "Spot prints carry no delivery month."
                            ),
                            "field_dictionary": _commodity_field_dictionary(),
                        },
                        sources=["eia"],
                    )
                # Audit A3-H: an empty/unusable EIA series must NOT be served as
                # an "ok" envelope with zero rows — fall through to yfinance and
                # keep the reason visible in provider_errors.
                provider_errors.append(
                    "eia: no usable Henry Hub rows in the series response"
                )
        except Exception as exc:  # noqa: BLE001
            # BUG-HUNT S01: previously `except Exception: pass` hid EIA
            # transport failures so the yfinance fallback ran silently
            # even when EIA was the configured primary. Capture into
            # provider_errors so the source/status panel can show why.
            provider_errors.append(f"eia: {str(exc) or type(exc).__name__}")
        row = None
        history: list[dict[str, Any]] = []
        if live and self.deps.yfinance:
            # BUG-HUNT S01: preserve the EIA errors we already accumulated;
            # don't let _contract_snapshot's own error list overwrite them.
            row, history, snapshot_errors = await _contract_snapshot(
                self.deps.yfinance,
                symbol,
                days=days,
                timeout=quote_timeout,
                include_history=True,
            )
            provider_errors.extend(snapshot_errors)
            row = _bgas_reconcile_prev(row, history, provider_errors)
        if row:
            rows = _bgas_decorate_rows([row], as_of_day=as_of_day)
            data = {
                "status": "ok",
                "contract": BGAS_CONTRACT,
                "symbol": symbol,
                "contract_unit": _BGAS_UNIT,
                "data_mode": _BGAS_DATA_MODE["live_yfinance"],
                "source_mode": "live_yfinance",
                "as_of": rows[0].get("as_of"),
                "expiry_month": rows[0].get("expiry_month"),
                "rows": rows,
                "history": history,
                "candles": history,
                "methodology": "BGAS reports the NG=F front-month natural-gas futures contract. Change % is (last / previous close - 1) * 100; history is daily OHLCV. Expiry is computed from the NYMEX natural-gas last-trade rule (holidays not modelled).",
                "field_dictionary": _commodity_field_dictionary(),
            }
            return FunctionResult(
                code=self.code,
                instrument=None,
                data=data,
                sources=["yfinance_futures"],
                warnings=provider_errors,
            )
        if not live:
            # The model row is the NG=F reference, which is the only contract
            # this function serves, so the requested contract is preserved.
            rows = _bgas_decorate_rows([_model_row(BGAS_CONTRACT)], as_of_day=as_of_day)
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "reference_model",
                    "contract": BGAS_CONTRACT,
                    "symbol": BGAS_CONTRACT,
                    "contract_unit": _BGAS_UNIT,
                    "data_mode": _BGAS_DATA_MODE["model"],
                    "source_mode": "model",
                    "as_of": rows[0].get("as_of"),
                    "expiry_month": rows[0].get("expiry_month"),
                    "rows": rows,
                    "history": [],
                    "candles": [],
                    "methodology": "Deterministic reference row used only when live=false.",
                    "field_dictionary": _commodity_field_dictionary(),
                },
                sources=["commodity_reference_model"],
                metadata={"degraded": True},
            )
        if live:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "provider_unavailable",
                    "reason": "Natural gas quote provider returned no usable live quote.",
                    "contract": BGAS_CONTRACT,
                    "contract_unit": _BGAS_UNIT,
                    "data_mode": "unavailable",
                    "rows": [],
                    "history": [],
                    "candles": [],
                    "next_actions": [
                        "Retry BGAS/NGAS after the public quote provider recovers.",
                        "Run without live=true for the deterministic local market model.",
                    ],
                    "methodology": "BGAS/NGAS only reports OK when NG=F returns a usable last price or chart close.",
                    "field_dictionary": _commodity_field_dictionary(),
                },
                sources=["yfinance_futures"],
                warnings=provider_errors,
                metadata={"provider_errors": provider_errors or ["natural gas futures quote unavailable"]},
            )
        return FunctionResult(code=self.code, instrument=None, data={}, sources=[])


# NGAS#2: relative tolerance between the quote's previousClose and the prior
# daily bar close before the quote value is treated as disagreeing.
_NGAS_PREV_TOLERANCE = 0.005


def _exchange_trade_day(stamp: object) -> str:
    """NYMEX trade day of a quote time: its calendar date in US Eastern time.

    NGAS#2: the UTC date rolls over at 19:00-20:00 ET, so an evening quote's
    UTC date is already tomorrow and the forming daily bar would be taken as
    the prior close. A date-only stamp is used as given.
    """
    text = str(stamp or "").strip()
    if len(text) <= 10:
        return text[:10]
    try:
        from datetime import datetime
        from zoneinfo import ZoneInfo

        moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if moment.tzinfo is None:
            return text[:10]
        return moment.astimezone(ZoneInfo("America/New_York")).date().isoformat()
    except (ValueError, KeyError):
        return text[:10]


def _ngas_verify_previous_close(result: FunctionResult) -> FunctionResult:
    """Check the quote's previous close against the served daily bars.

    The shared quote path takes ``previousClose`` as-is, and that value can be
    stale (BGAS#1: 3.533 against a prior close of 3.00, change -15.14%). The
    prior session's close is the last daily bar dated before the quote's market
    day. A disagreeing previous close is replaced by that bar and labelled; one
    that cannot be checked is labelled unverified. Nothing is invented: with no
    previous close and no bars, change stays null.
    """
    data = result.data
    if not isinstance(data, dict) or data.get("status") != "ok" or data.get("source_mode") != "live_yfinance":
        return result
    rows = data.get("rows") or []
    if len(rows) != 1:
        return result
    row = dict(rows[0])
    as_of_day = _exchange_trade_day(row.get("as_of"))
    prior_bars = [
        bar for bar in (data.get("history") or [])
        if as_of_day and str(bar.get("date") or "") < as_of_day and _finite(bar.get("close")) is not None
    ]
    bar_prev = _finite(prior_bars[-1].get("close")) if prior_bars else None
    # The shared BGAS body may already have replaced a disagreeing quote value
    # with the daily bar; judge the quote's own previousClose, not the replacement.
    quote_prev = _finite(row["quote_previous_close"]) if "quote_previous_close" in row else _finite(row.get("prev"))
    warnings = list(result.warnings or [])
    if bar_prev is None:
        if quote_prev is None:
            prev, source, check = None, None, "no_previous_close"
        else:
            prev, source, check = quote_prev, "quote_previous_close", "unverified_no_daily_bar"
    elif quote_prev is None:
        prev, source, check = bar_prev, "daily_bar_prior_close", "quote_previous_close_missing"
    elif abs(quote_prev / bar_prev - 1) <= _NGAS_PREV_TOLERANCE:
        prev, source, check = quote_prev, "quote_previous_close", "matches_daily_bar"
    else:
        prev, source, check = bar_prev, "daily_bar_prior_close", "quote_previous_close_disagrees"
        if not any("disagrees with the daily bar close" in w for w in warnings):
            warnings.append(
                f"NGAS previousClose {quote_prev} disagrees with the daily bar close {bar_prev} "
                f"for {prior_bars[-1].get('date')}; change uses the daily bar."
            )
    last = _finite(row.get("last"))
    row["prev"] = prev
    row["prev_source"] = source
    row["prev_check"] = check
    row["change"] = last - prev if last is not None and prev not in (None, 0) else None
    row["change_pct"] = (last / prev - 1) * 100 if last is not None and prev not in (None, 0) else None
    data = dict(data)
    data["rows"] = [row]
    result.data = data
    result.warnings = warnings
    return result


@FunctionRegistry.register
class NGASFunction(BGASFunction):
    """NGAS — Natural gas (alias).

    NGAS serves only the Henry Hub contract (NG=F). The shared BGAS body
    substitutes NG=F for unknown contracts and its EIA tier returns Henry Hub
    rows for any symbol, so NGAS rejects every other contract up front
    (NGAS#1) instead of serving Henry Hub data under another label.
    """
    code = "NGAS"
    name = "Natural Gas"
    supported_contracts = ("NG=F",)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        contract = str(
            params.get("contract") or (instrument.symbol if instrument else "") or "NG=F"
        ).strip().upper()
        if contract not in self.supported_contracts:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    # Same contract rule as BGAS: an unserved contract is an input
                    # error (error_kind says which), never a substituted quote.
                    "status": "input_error",
                    "error_kind": "unsupported_contract",
                    "reason": (
                        f"{contract} is not served by NGAS. NGAS only serves the "
                        "Henry Hub contract (NG=F, USD/MMBtu); no other contract's "
                        "rows are substituted."
                    ),
                    "contract": contract,
                    "supported_contracts": list(self.supported_contracts),
                    "rows": [],
                    "history": [],
                    "next_actions": [
                        "Select NG=F (Henry Hub) as the NGAS contract.",
                    ],
                    "methodology": (
                        "NGAS reports only the Henry Hub front-month future (NG=F). "
                        "Other contracts are reported as unsupported rather than "
                        "substituted."
                    ),
                    "field_dictionary": _commodity_field_dictionary(),
                },
                sources=[],
                warnings=[f"contract={contract!r} unsupported by NGAS"],
                metadata={"provider_errors": [f"contract={contract!r} unsupported by NGAS"]},
            )
        result = await super().execute(instrument, **params)
        return _ngas_verify_previous_close(result)


# CPF maps each selectable FRED-style series_id to the keyless Yahoo
# futures ticker that carries the live ACTUAL/spot leg. The FORWARD
# forecast leg is then trend-extrapolated from that same live series
# (see CPFFunction._trend_forecast), so CPF needs no key and no second
# provider — the values move with the live market, never constants.
CPF_SERIES_MAP: dict[str, dict[str, Any]] = {
    # CPF#4/#9: each entry is a futures PROXY served under the series id label.
    # ``contract``/``unit`` describe the proxy actually served; ``fred_unit`` and
    # ``fred_basis`` describe the FRED series the id names, so the response can
    # say where they differ. PGOLD has no FRED series (fredgraph.csv?id=PGOLD
    # returns HTTP 404), so it carries no FRED fields.
    "WTISPLC": {
        "name": "WTI crude oil", "futures": "CL=F", "unit": "USD/bbl",
        "contract": "NYMEX WTI crude front-month futures",
        "fred_unit": "USD/bbl", "fred_basis": "monthly spot average",
    },
    "DCOILWTICO": {
        "name": "WTI crude oil", "futures": "CL=F", "unit": "USD/bbl",
        "contract": "NYMEX WTI crude front-month futures",
        "fred_unit": "USD/bbl", "fred_basis": "daily spot price",
    },
    "DHHNGSP": {
        "name": "Henry Hub natural gas", "futures": "NG=F", "unit": "USD/MMBtu",
        "contract": "NYMEX Henry Hub natural gas front-month futures",
        "fred_unit": "USD/MMBtu", "fred_basis": "daily spot price",
    },
    # PNGASEUUSDM (European gas) is deliberately NOT mapped: NG=F is the Henry
    # Hub contract, so routing it there served US prices under a European label.
    "PCOPPUSDM": {
        "name": "Copper", "futures": "HG=F", "unit": "USD/lb",
        "contract": "COMEX copper front-month futures",
        "fred_unit": "USD/metric ton", "fred_basis": "monthly world price",
    },
    "PGOLD": {"name": "Gold", "futures": "GC=F", "unit": "USD/oz", "contract": "COMEX gold front-month futures"},
}


def _add_calendar_months(anchor: datetime, months: int) -> datetime:
    """``anchor`` shifted by whole calendar months, day clamped to month end.

    CPF#8: the forecast steps are calendar months (2026-01-31 + 1M is
    2026-02-28), not fixed 30-day offsets that drift across the year.
    """
    total = anchor.year * 12 + (anchor.month - 1) + months
    year, month_index = divmod(total, 12)
    month = month_index + 1
    next_year, next_month = (year + 1, 1) if month == 12 else (year, month + 1)
    last_day = (datetime(next_year, next_month, 1) - timedelta(days=1)).day
    return anchor.replace(year=year, month=month, day=min(anchor.day, last_day))


@FunctionRegistry.register
class CPFFunction(BaseFunction):
    """CPF — Commodity Price Forecast (live Yahoo actual + trend forecast)."""
    code = "CPF"
    name = "Commodity Price Forecast"
    asset_classes = (AssetClass.COMMODITY,)
    category = "commodity"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        series_id = str(params.get("series_id") or "WTISPLC").strip().upper()
        horizon = str(params.get("horizon") or "1Y").strip().upper()
        show_actual = _truthy(params.get("show_actual_history", True))
        horizon_months = {"6M": 6, "1Y": 12, "2Y": 24, "5Y": 60}.get(horizon, 12)
        timeout = max(1.0, min(float(params.get("quote_timeout", params.get("yfinance_timeout", 5))), 8.0))
        now = datetime.now(timezone.utc)

        # CPF#1: an unsupported series is an explicit input error. It is never
        # served with another instrument's prices (the old fallback fetched WTI).
        meta = CPF_SERIES_MAP.get(series_id)
        if meta is None:
            supported = sorted(CPF_SERIES_MAP)
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "input_error",
                    "series_id": series_id,
                    "actual": [],
                    "forecast": [],
                    "forecast_vintage": None,
                    "as_of": now.isoformat(),
                    "data_mode": "explicit_unavailable",
                    "rows": [],
                    "series": [],
                    "cards": {},
                    "reason": (
                        f"{series_id} has no live price source in CPF; "
                        "no other instrument's prices are substituted."
                    ),
                    "methodology": _cpf_methodology(),
                    "field_dictionary": _cpf_field_dictionary(),
                    "next_actions": [
                        "Pick a supported series_id: " + ", ".join(supported) + ".",
                    ],
                },
                sources=[],
                warnings=[f"unsupported series_id {series_id}"],
                metadata={"supported_series": supported},
            )

        provider_errors: list[str] = []

        # --- ACTUAL leg: live daily history for the futures proxy ---
        # Fetch directly from the keyless Yahoo chart API (reliable, no key,
        # no dep-wiring required); fall back to the engine's yfinance adapter
        # when it is present. This is the genuine live spot/actual series.
        actual_series: list[dict[str, Any]] = []
        latest_actual: float | None = None
        actual_as_of: str | None = None
        futures = meta["futures"]
        # CPF#5: the actual leg is always fetched because the forecast is built
        # from it. show_actual_history only decides whether it is displayed.
        try:
            actual_series = await self._yahoo_history(futures, timeout)
        except Exception as exc:  # noqa: BLE001
            provider_errors.append(f"{futures} yahoo: {str(exc) or type(exc).__name__}")
        if not actual_series and self.deps.yfinance:
            try:
                _row, hist, snap_errors = await _contract_snapshot(
                    self.deps.yfinance,
                    futures,
                    days=370,
                    timeout=timeout,
                    include_history=True,
                )
                provider_errors.extend(snap_errors)
                for h in hist:
                    close = _finite(h.get("close"))
                    if close is None:
                        continue
                    actual_series.append({"date": h.get("date"), "value": close})
            except Exception as exc:  # noqa: BLE001
                provider_errors.append(f"{futures} adapter: {str(exc) or type(exc).__name__}")
        if actual_series:
            latest_actual = _finite(actual_series[-1].get("value"))
            actual_as_of = actual_series[-1].get("date")

        # --- FORECAST leg: forward projection from the live actual series ---
        # Built by extrapolating the trailing trend (log-linear CAGR over the
        # most recent window, clamped) of the real Yahoo history forward to the
        # requested horizon. forecast_vintage = the last realized actual date,
        # so a stale projection can never masquerade as a live print.
        forecast_series: list[dict[str, Any]] = []
        forecast_vintage: str | None = None
        if actual_series:
            try:
                forecast_series, forecast_vintage = self._trend_forecast(
                    actual_series, horizon_months, now,
                )
            except Exception as exc:  # noqa: BLE001
                provider_errors.append(f"forecast: {str(exc) or type(exc).__name__}")

        # Genuine outage on the live source -> honest provider_unavailable. The
        # reason carries the errors that were really raised, never a guess.
        if not actual_series and not forecast_series:
            outage_reason = (
                f"No live price points were returned for {futures}, "
                "the actual leg the forecast is built from."
            )
            if provider_errors:
                outage_reason += " Errors: " + "; ".join(provider_errors)
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "provider_unavailable",
                    "series_id": series_id,
                    "actual": [],
                    "forecast": [],
                    "forecast_vintage": None,
                    "as_of": now.isoformat(),
                    "data_mode": "no_live_source",
                    "rows": [],
                    "series": [],
                    "cards": {},
                    "reason": outage_reason,
                    "methodology": _cpf_methodology(),
                    "field_dictionary": _cpf_field_dictionary(),
                    "next_actions": [
                        "Retry CPF once the public Yahoo futures API recovers.",
                        "Pick a different series_id (e.g. WTISPLC for WTI, PGOLD for gold).",
                    ],
                },
                sources=["yfinance"],
                warnings=provider_errors,
                metadata={"provider_errors": provider_errors or ["cpf feed unavailable"]},
            )

        # Forecast at ~12-month horizon for the card.
        # HNT-06 fix: the old ``min(1, ...)`` picked the 2ND monthly point;
        # the documented ~12-month target lives at index 11. Shorter
        # horizons clamp to the last available point.
        # CPF#6: forecast_1y is the ~12-month point only. A shorter horizon has
        # no 1Y value, so it is None rather than the horizon endpoint under a
        # 1Y key. forecast_at_horizon carries the endpoint for any horizon.
        forecast_1y: float | None = None
        if forecast_series and horizon_months >= 12:
            forecast_1y = _finite(forecast_series[11].get("value"))
        forecast_at_horizon: float | None = (
            _finite(forecast_series[-1].get("value")) if forecast_series else None
        )

        # Build the flat table rows the manifest table_schema expects:
        # {date, kind, value, vintage}.
        series_note = (
            f"{series_id} is served from the {meta['contract']} ({futures}), not from FRED."
        )
        if meta.get("fred_basis"):
            series_note += f" The FRED {series_id} series is a {meta['fred_basis']}."
        if meta.get("fred_unit") and meta["fred_unit"] != meta["unit"]:
            series_note += (
                f" Units differ: FRED reports {meta['fred_unit']}, "
                f"the served proxy is in {meta['unit']}."
            )
        # The actual series is shown only when show_actual_history is on; it is
        # always returned under ``actual`` because the forecast is built from it.
        displayed_actual = actual_series if show_actual else []
        rows: list[dict[str, Any]] = []
        for pt in displayed_actual:
            rows.append({
                "date": pt.get("date"),
                "kind": "actual",
                "value": pt.get("value"),
                "vintage": None,
            })
        for pt in forecast_series:
            rows.append({
                "date": pt.get("date"),
                "kind": "forecast",
                "value": pt.get("value"),
                "vintage": forecast_vintage,
            })

        # CPF#2: the actual leg is a Yahoo futures proxy and the forecast is a
        # trend extrapolation, so neither is an official series. live_official
        # is reserved for official sources.
        data_mode = "futures_proxy_trend" if (actual_series and forecast_series) else "delayed_reference"
        status = "ok" if rows else "empty"

        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "series_id": series_id,
                "commodity": meta["name"],
                "unit": meta["unit"],
                # CPF#4/#9: the served series is a futures proxy, not the FRED
                # series named by series_id. Say so, and say where they differ.
                "proxy_symbol": futures,
                "proxy_contract": meta["contract"],
                "proxy_unit": meta["unit"],
                "fred_series_id": series_id,
                "fred_unit": meta.get("fred_unit"),
                "fred_series_fetched": False,
                "series_note": series_note,
                "horizon": horizon,
                "actual": actual_series,
                "forecast": forecast_series,
                "forecast_vintage": forecast_vintage,
                "forecast_horizon": horizon,
                "as_of": actual_as_of or now.date().isoformat(),
                "data_mode": data_mode,
                "rows": rows,
                "series": [
                    {"name": "actual", "kind": "line", "points": displayed_actual},
                    {"name": "forecast", "kind": "line", "points": forecast_series},
                ],
                "cards": {
                    "latest_actual": latest_actual,
                    "forecast_1y": forecast_1y,
                    "forecast_at_horizon": forecast_at_horizon,
                    "forecast_vintage": forecast_vintage,
                    "forecast_horizon": horizon,
                    "data_mode": data_mode,
                    "as_of": actual_as_of or now.date().isoformat(),
                },
                "methodology": _cpf_methodology(),
                "field_dictionary": _cpf_field_dictionary(),
                "warnings": provider_errors,
            },
            sources=["yfinance"],
            warnings=provider_errors,
            # CPF#2: a Yahoo futures proxy with a trend extrapolation is never
            # an official series, so the quality flag is set on every path.
            metadata={"degraded": True, "data_mode": data_mode},
        )

    async def _yahoo_history(self, symbol: str, timeout: float) -> list[dict[str, Any]]:
        """Fetch ~1y of daily closes for ``symbol`` from the keyless Yahoo
        chart API. Returns [{date, value}, ...] in ascending date order.

        Delegates to the shared ``_yahoo_chart_ohlcv`` parser (same endpoint)
        and keeps the historical ``{date, value}`` output shape. On any
        network/parse failure the caller treats the raised error as a
        graceful outage (it never fabricates points).
        """
        points = await _yahoo_chart_ohlcv(symbol, timeout, range_="1y")
        return [
            {"date": point["date"], "value": point["close"]}
            for point in points
            if point.get("close") is not None
        ]

    def _trend_forecast(
        self,
        actual: list[dict[str, Any]],
        horizon_months: int,
        now: datetime,
    ) -> tuple[list[dict[str, Any]], str | None]:
        """Project a forward FORECAST curve from the live actual series.

        Fits a log-linear trend (compound growth) over the trailing window of
        the real history and extrapolates it forward, anchored to the latest
        realized close so the forecast leg continues smoothly from the actual.
        The growth rate is clamped to a sane band. forecast_vintage is the
        last realized actual date — surfaced so the projection's basis is
        explicit and a stale forecast cannot masquerade as a live print.
        No synthetic ACTUAL points are produced; every forecast date is
        strictly after the last actual date.
        """
        values = [float(p["value"]) for p in actual if _finite(p.get("value")) is not None]
        if len(values) < 2:
            return [], None
        last_val = values[-1]
        last_date_str = actual[-1].get("date")
        # Trailing window CAGR (~last 6 months of trading days, capped).
        window = min(len(values) - 1, 126)
        base_val = values[-1 - window]
        if base_val and base_val > 0 and last_val > 0:
            # Annualize: window trading days ~ window/252 years.
            years = max(window / 252.0, 1e-6)
            cagr = (last_val / base_val) ** (1.0 / years) - 1.0
        else:
            cagr = 0.0
        cagr = max(-0.30, min(0.30, cagr))
        monthly_growth = (1.0 + cagr) ** (1.0 / 12.0)

        try:
            last_dt = datetime.fromisoformat(str(last_date_str)).replace(tzinfo=timezone.utc)
        except Exception:
            last_dt = now
        months = max(1, horizon_months)
        points: list[dict[str, Any]] = []
        cur = last_val
        for m in range(1, months + 1):
            cur = cur * monthly_growth
            dt = _add_calendar_months(last_dt, m)
            points.append({"date": dt.date().isoformat(), "value": round(cur, 6)})
        forecast_vintage = str(last_date_str)[:10] if last_date_str else None
        return points, forecast_vintage


def _cpf_methodology() -> str:
    return (
        "CPF plots a live ACTUAL leg and a forward FORECAST leg for a "
        "benchmark commodity. The actual leg is ~1 year of daily front-month "
        "futures closes pulled keyless from the Yahoo chart API (CL=F for WTI, "
        "NG=F for gas, GC=F for gold, HG=F for copper). The forecast leg is a "
        "trend extrapolation: a log-linear compound growth rate fit over the "
        "trailing window of that real series (clamped to +/-30% annualized) is "
        "projected forward and anchored to the latest realized close, so the "
        "forecast continues smoothly from today's actual. forecast_vintage is "
        "the last realized actual date, surfaced so the projection's basis is "
        "explicit and a stale forecast can never masquerade as a live print. "
        "No synthetic actual points are appended beyond today."
    )


def _cpf_field_dictionary() -> dict[str, str]:
    return {
        "series_id": "Benchmark commodity series identifier.",
        "actual": "Array of {date, value} live historical futures observations from Yahoo. Always returned, since the forecast is built from it; rows and series show it only when show_actual_history is true.",
        "forecast": "Array of {date, value} forward trend-extrapolated projections.",
        "forecast_vintage": "Last realized actual date the forecast is anchored to (iso8601).",
        "forecast_horizon": "User-selected forward window (6M/1Y/2Y/5Y).",
        "latest_actual": "Most recent realized futures value.",
        "forecast_1y": "Forecast value at the ~12-month point; null when the horizon is shorter than 12 months.",
        "forecast_at_horizon": "Forecast value at the end of the selected horizon.",
        "data_mode": "futures_proxy_trend when the actual futures proxy and the trend forecast are both present; delayed_reference when one leg is missing. live_official is reserved for official sources.",
    }


@FunctionRegistry.register
class GLCOFunction(BaseFunction):
    """GLCO — Global Commodity Movers (yfinance ETFs)."""
    code = "GLCO"
    name = "Global Commodity Movers"
    asset_classes = (AssetClass.COMMODITY,)
    category = "commodity"

    # The keyless Yahoo chart feed GLCO reads publishes neither open interest
    # nor a delivery month for a continuous ``=F`` series. Rows say so
    # explicitly instead of carrying a blank column or the contract description.
    _OI_UNPUBLISHED_REASON = (
        "Open interest is not published by the keyless quote feed (Yahoo chart meta has no OI field)."
    )
    _CONTRACT_MONTH_UNPUBLISHED_REASON = (
        "Yahoo =F symbol is a continuous front-month series; the delivery month is not published by the keyless feed."
    )

    @classmethod
    def _mark_unpublished_fields(cls, row: dict[str, Any]) -> None:
        row["open_interest"] = None
        row["open_interest_reason"] = cls._OI_UNPUBLISHED_REASON
        row["contract_month"] = None
        row["contract_month_reason"] = cls._CONTRACT_MONTH_UNPUBLISHED_REASON

    @staticmethod
    def _bounded_timeout(params: dict[str, Any], key: str, default: float, lo: float, hi: float) -> float:
        """Parse a timeout param; a non-numeric / non-finite value falls back to the default."""
        try:
            value = float(params.get(key, default))
        except (TypeError, ValueError):
            value = default
        if not math.isfinite(value):
            value = default
        return max(lo, min(value, hi))

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        symbols = ["CL=F", "BZ=F", "NG=F", "RB=F", "HO=F", "GC=F", "SI=F", "HG=F", "ZC=F", "ZW=F", "ZS=F", "KC=F", "SB=F", "CT=F"]
        rows: list[dict[str, Any]] = []
        provider_errors: list[str] = []
        # symbol -> why it is absent from a live board (GLCO#1-RQ).
        missing_reasons: dict[str, str] = {}
        live = _truthy(params.get("live", True))
        if self.deps.yfinance:
            quote_timeout = self._bounded_timeout(params, "quote_timeout", 2.0, 1.0, 4.0)
            screen_timeout = self._bounded_timeout(params, "screen_timeout", 5.0, 2.0, 7.0)

            symbol_errors: dict[str, list[str]] = {}

            async def _one(sym: str) -> dict[str, Any] | None:
                probe = _QuoteStampProbe(self.deps.yfinance)
                row, _history, errors = await _contract_snapshot(
                    probe,
                    sym,
                    days=30,
                    timeout=quote_timeout,
                    include_history=False,
                )
                if row and not probe.stamped.get(sym):
                    # GLCO#2: a price with no exchange time is never served as
                    # current (a Friday close read on a Sunday looked live).
                    errors = [*errors, f"{sym} quote: no exchange time on the quote; price not served"]
                    row = None
                if row:
                    row["as_of_source"] = "quote_exchange_time"
                provider_errors.extend(errors)
                symbol_errors[sym] = list(errors)
                return row

            if live:
                # Real 5d history (L9): start the bounded daily-history fetch
                # for every symbol in parallel with the quote pass, then give
                # it a short grace window after quotes resolve. A slow history
                # fetch can never delay the board beyond that grace because
                # pending tasks are cancelled; symbols without history simply
                # keep no ``history`` key (the UI must label its own
                # illustrative fallback, never a fabricated backend series).
                # History uses the keyless shared Yahoo chart client (the CPF
                # path) instead of the adapter: live probing showed routing it
                # through the adapter's token bucket starves the quote pass.
                history_timeout = max(1.0, min(3.0, quote_timeout + 1.0))
                tasks = [asyncio.create_task(_one(s)) for s in symbols]
                history_tasks = [
                    asyncio.create_task(_yahoo_chart_ohlcv(sym, history_timeout, range_="1mo"))
                    for sym in symbols
                ]
                done, pending = await asyncio.wait(tasks, timeout=screen_timeout)
                for task in pending:
                    task.cancel()
                # GLCO#1-RQ: every contract that does not make the board is named
                # with its reason; nothing is dropped silently.
                for sym, task in zip(symbols, tasks):
                    if task not in done or task.cancelled():
                        missing_reasons[sym] = (
                            f"no quote within the {screen_timeout:g}s screen cutoff"
                        )
                        continue
                    row = task.result()
                    if row:
                        rows.append(row)
                    else:
                        errs = symbol_errors.get(sym) or []
                        missing_reasons[sym] = (
                            "; ".join(errs) if errs
                            else "provider returned no usable price"
                        )
                history_grace = max(0.25, min(1.0, screen_timeout * 0.2))
                history_done, history_pending = await asyncio.wait(
                    history_tasks, timeout=history_grace,
                )
                for task in history_pending:
                    task.cancel()
                history_by_symbol: dict[str, list[dict[str, Any]]] = {}
                for sym, task in zip(symbols, history_tasks):
                    if task not in history_done or task.cancelled():
                        continue
                    try:
                        history = task.result()
                    except Exception as exc:  # noqa: BLE001 — best-effort history
                        provider_errors.append(f"{sym} history: {str(exc) or type(exc).__name__}")
                        continue
                    if history:
                        history_by_symbol[sym] = history
                for row in rows:
                    history = history_by_symbol.get(str(row.get("symbol")))
                    if history:
                        # UI convention (GLCO/WCRS panes): per-row ``history``
                        # is the numeric daily CLOSE series, ascending.
                        row["history"] = [
                            point["close"] for point in history
                            if point.get("close") is not None
                        ]
                        row["history_source"] = "yfinance_daily"
        if not rows:
            rows = [_model_row(sym) for sym in symbols]
            for model in rows:
                self._mark_unpublished_fields(model)
            rows = _filter_sector(rows, params.get("sector"))
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "provider_unavailable",
                    "reason": "Commodity futures quote provider returned no usable live rows; table is a labelled reference model.",
                    "source_mode": "model",
                    "reference_vintage": _MODEL_PRICES_VINTAGE,
                    "rows": rows,
                    "methodology": "GLCO ranks a commodity futures universe by percent change. Live mode uses Yahoo futures quotes; if no live rows return, model rows are labelled and not treated as live quotes.",
                    "field_dictionary": _commodity_field_dictionary(),
                    "next_actions": [
                        "Retry GLCO after the public quote provider recovers.",
                        "Use sector tabs to narrow the commodity universe while the provider recovers.",
                    ],
                },
                sources=["yfinance", "commodity_reference_model"],
                warnings=provider_errors,
                metadata={
                    "provider_errors": provider_errors or ["yfinance commodity futures unavailable"],
                    "reference_vintage": _MODEL_PRICES_VINTAGE,
                    "data_mode": "reference",
                },
            )
        for live_row in rows:
            self._mark_unpublished_fields(live_row)
        served_count = len(rows)
        missing = [
            {"symbol": sym, "reason": missing_reasons[sym]}
            for sym in symbols if sym in missing_reasons
        ]
        rows = _filter_sector(rows, params.get("sector"))
        rows.sort(key=lambda row: abs(float(row.get("change_pct") or 0)), reverse=True)
        # GLCO#1-RQ: a board with missing contracts is partial, never ok.
        board_status = "partial" if missing else "ok"
        board_reason = (
            f"{len(missing)} of {len(symbols)} contracts not served by the live quote "
            "feed: " + ", ".join(entry["symbol"] for entry in missing)
            + ". Each is listed under missing with its reason; no other contract's price is substituted."
            if missing else None
        )
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": board_status,
                "reason": board_reason,
                "source_mode": "live_yfinance",
                "rows": rows,
                "missing": missing,
                "served_count": served_count,
                "requested_count": len(symbols),
                "methodology": "GLCO ranks front-month commodity futures by absolute percent move. Change % is (last / previous close - 1) * 100. Each live row carries a real daily close history (last ~30 calendar days, keyless Yahoo chart data) in row.history when available; absence of history where the provider did not answer.",
                "field_dictionary": _commodity_field_dictionary(),
            },
            sources=["yfinance"],
            warnings=provider_errors,
        )


@FunctionRegistry.register
class WETRFunction(BaseFunction):
    """WETR — Weather trends for commodity-relevant regions."""
    code = "WETR"
    name = "Weather Trends"
    asset_classes = (AssetClass.COMMODITY,)
    category = "commodity"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        days = _int_param(params, "days", 7, 3, 16)
        location_key = str(params.get("location") or "US_NORTHEAST").strip().upper()
        preset = LOCATION_PRESETS.get(location_key)
        if preset is None:
            # WETR#1: an unknown region is an explicit input error. It must not
            # fall back to US Northeast weather labelled as the requested region.
            supported = sorted(LOCATION_PRESETS)
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "input_error",
                    "reason": (
                        f"{location_key} is not a supported WETR region; "
                        "no other region's weather is substituted."
                    ),
                    "location": location_key,
                    "lat": None,
                    "lon": None,
                    "commodity_context": None,
                    "source_mode": "unsupported_region",
                    "rows": [],
                    "history": [],
                    "risk_flags": [],
                    "methodology": (
                        "WETR serves only the curated regions listed in its "
                        "preset table; each carries its own coordinates."
                    ),
                    "field_dictionary": {},
                    "next_actions": [
                        "Pick a supported region: " + ", ".join(supported) + ".",
                    ],
                },
                sources=[],
                warnings=[f"unsupported location {location_key}"],
                metadata={"supported_locations": supported},
            )
        # WETR#4-RQ: lat/lon/commodity are not declared inputs (the pane cannot send
        # them). The region preset is authoritative, so an undeclared override can
        # never put another place's coordinates under this region's label.
        lat = float(preset["lat"])
        lon = float(preset["lon"])
        commodity = str(preset["commodity_context"]).strip()
        # Default polarity (2026-09-11, L5): attempt the live weather chain by
        # default. The keyless Open-Meteo adapter is bound by FunctionFactory,
        # so WETR no longer needs an OpenWeatherMap key to serve live rows;
        # ``reference=true`` opts back into the labelled seasonal model.
        # WETR#4-RQ: the manifest's provider_mode input is honoured. "modeled" is
        # the labelled seasonal model (same as reference=true); "live_official" is
        # the live chain. Any other value is an explicit input error, never a
        # silent live or model fallback.
        provider_mode = str(params.get("provider_mode") or "").strip().lower()
        allowed_modes = ("live_official", "modeled")  # modeled is refused below (not offered)
        if provider_mode and provider_mode not in allowed_modes:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "input_error",
                    "field": "provider_mode",
                    "value": provider_mode,
                    "allowed": list(allowed_modes),
                    "reason": (
                        f"provider_mode {provider_mode!r} is not supported; "
                        "use live_official or modeled."
                    ),
                    "location": location_key,
                    "lat": None,
                    "lon": None,
                    "commodity_context": None,
                    "source_mode": "unsupported_provider_mode",
                    "rows": [],
                    "history": [],
                    "risk_flags": [],
                    "methodology": "WETR honours provider_mode=live_official or modeled only.",
                    "field_dictionary": {},
                    "next_actions": ["Pick Live or Modeled in the data mode control."],
                },
                sources=[],
                warnings=[f"unsupported provider_mode {provider_mode}"],
                metadata={"allowed_provider_modes": list(allowed_modes)},
            )
        reference = _truthy(params.get("reference")) or provider_mode == "modeled"
        if reference:
            # Data policy: the old "seasonal model" was a sine curve, not a
            # measured or published normal. It is no longer served.
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "input_error",
                    "field": "provider_mode" if provider_mode == "modeled" else "reference",
                    "reason": ("The synthetic seasonal weather model is not offered: WETR serves live "
                               "forecast rows only (Open-Meteo keyless, or OpenWeather with a key)."),
                    "location": location_key,
                    "lat": lat,
                    "lon": lon,
                    "commodity_context": commodity,
                    "source_mode": "not_offered",
                    "rows": [],
                    "history": [],
                    "risk_flags": [],
                    "methodology": "WETR serves live forecast rows only; no generated weather rows.",
                    "field_dictionary": {},
                    "next_actions": ["Use the Live data mode (the default)."],
                },
                sources=[],
                warnings=["synthetic seasonal weather model is not offered"],
                metadata={"live": False},
            )
        provider, provider_name = self._live_weather_provider()
        if provider is None:
            return self._seasonal_model_result(
                days, lat, lon, location_key, commodity,
                reason="No live weather provider is wired; no weather rows are served.",
            )
        try:
            if provider_name == "open_meteo":
                data = await provider.onecall(lat, lon, days=days)
            else:
                data = await provider.onecall(lat, lon)
        except Exception as e:  # noqa: BLE001 — provider outage degrades honestly
            return self._seasonal_model_result(
                days, lat, lon, location_key, commodity,
                reason=f"Live weather request failed: {str(e) or type(e).__name__}",
                warning=f"{provider_name}: {str(e) or type(e).__name__}",
            )
        live_mode = "live_open_meteo" if provider_name == "open_meteo" else "live_openweathermap"
        rows = _normalise_weather_rows(
            data,
            days,
            lat,
            lon,
            location_key,
            commodity,
            source_mode=live_mode,
            allow_model_fallback=False,
        )
        if not rows:
            return self._seasonal_model_result(
                days, lat, lon, location_key, commodity,
                reason=f"{provider_name} returned no usable daily forecast rows.",
                warning=f"{provider_name}: empty daily forecast",
            )
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ok",
                "location": location_key,
                "lat": lat,
                "lon": lon,
                "commodity_context": commodity,
                "source_mode": live_mode,
                "rows": rows,
                "history": rows,
                "risk_flags": sorted({row["risk_flag"] for row in rows}),
                "methodology": (
                    "WETR normalizes live daily forecast rows from the keyless "
                    "weather chain and adds commodity impact flags."
                ),
                "field_dictionary": {
                    "temp_c": (
                        "Daily mean temperature in Celsius (Open-Meteo temperature_2m_mean; "
                        "OpenWeatherMap rows average its day/min/max values)."
                    ),
                    "precip_mm": "Daily precipitation in millimeters.",
                    "hdd": "Heating degree days versus 18C.",
                    "cdd": "Cooling degree days versus 18C.",
                    "commodity_impact": "Plain-language link between weather and the selected commodity context.",
                },
            },
            sources=[provider_name],
            # WETR#5: the keyless Open-Meteo forecast is labelled by its provider
            # (live_open_meteo, as live_yfinance labels a keyless feed), never as
            # live_official; "live" alone is not a canonical data_mode value.
            metadata={"live": True, "data_mode": live_mode},
        )

    def _live_weather_provider(self) -> tuple[Any, str]:
        """Pick the live weather adapter: keyed OpenWeatherMap, else keyless Open-Meteo."""
        openweather = self.deps.openweather
        if openweather is not None and getattr(openweather, "api_key", ""):
            return openweather, "openweathermap"
        open_meteo = getattr(self.deps, "open_meteo", None)
        if open_meteo is not None:
            return open_meteo, "open_meteo"
        if openweather is not None:
            return openweather, "openweathermap"
        return None, ""

    def _seasonal_model_result(
        self,
        days: int,
        lat: float,
        lon: float,
        location_key: str,
        commodity: str,
        *,
        reason: str,
        warning: str | None = None,
        reference: bool = False,
    ) -> FunctionResult:
        """Honest non-live result: a provider outage or an unwired provider.

        No weather rows are served (the old synthetic seasonal model is gone);
        ``reference`` is kept for call-site compatibility and is always False.
        """
        rows: list[dict[str, Any]] = []
        status = "provider_unavailable"
        source_mode = "provider_unavailable"
        sources: list[str] = []
        data_mode = "provider_unavailable"
        methodology = (
            "WETR serves weather rows only from a configured live provider. "
            "During an outage no weather rows are served."
        )
        next_actions = [
            "Retry WETR after the public weather providers recover.",
            "No weather rows are shown while the provider is unavailable.",
        ]
        if warning:
            provider_errors = [warning]
        else:
            provider_errors = [] if reference else ["No live weather provider configured."]
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "reason": reason,
                "location": location_key,
                "lat": lat,
                "lon": lon,
                "commodity_context": commodity,
                "source_mode": source_mode,
                "rows": rows,
                "history": rows,
                "risk_flags": sorted({row["risk_flag"] for row in rows}),
                "methodology": methodology,
                "field_dictionary": {
                    "temp_c": "Daily mean temperature in Celsius.",
                    "precip_mm": "Daily precipitation in millimeters.",
                    "hdd": "Heating degree days versus 18C.",
                    "cdd": "Cooling degree days versus 18C.",
                    "commodity_impact": "Plain-language link between weather and the selected commodity context.",
                },
                "next_actions": next_actions,
            },
            sources=sources,
            warnings=[warning] if warning else [],
            metadata={
                "fallback": True,
                "degraded": True,
                "data_mode": data_mode,
                "provider_errors": provider_errors,
            },
        )


def _commodity_field_dictionary() -> dict[str, str]:
    return {
        "symbol": "Yahoo futures ticker for the front-month contract.",
        "name": "Plain-language commodity name.",
        "sector": "Energy, metals, agriculture, or softs grouping.",
        "contract": "Contract description used by the quote.",
        "unit": "Price unit such as USD/bbl or USD/MMBtu.",
        "last": "Latest live futures price or chart-derived close.",
        "prev": "Previous close used for change calculations.",
        "change_pct": "(last / prev - 1) * 100.",
        "source_mode": "live_yfinance, live_eia, or labelled model.",
        "as_of": "Provider timestamp or chart date for the row.",
        "history": "Real daily CLOSE series (ascending numbers) for the contract when the keyless daily history was available; absent when history could not be fetched.",
        "history_source": "Provider tier the row history came from (yfinance_daily).",
    }


def _csv_lower(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        items = value
    else:
        items = str(value).split(",")
    return [str(item).strip().lower() for item in items if str(item).strip()]


def _wetr_risk_flag(temp: float, precip: float) -> str:
    """Single WETR risk taxonomy for live and model rows (WETR#3)."""
    hdd = max(18.0 - temp, 0.0)
    cdd = max(temp - 18.0, 0.0)
    if precip < 1 and temp > 22:
        return "dry_heat_watch"
    if hdd > 2:
        return "heating_demand"
    if cdd > 4:
        return "cooling_demand"
    if precip > 3:
        return "wet_weather"
    return "normal"




def _normalise_weather_rows(
    data: Any,
    days: int,
    lat: float,
    lon: float,
    location: str,
    commodity: str,
    *,
    source_mode: str = "live_openweathermap",
    allow_model_fallback: bool = True,
) -> list[dict[str, Any]]:
    daily = data.get("daily") if isinstance(data, dict) else None
    if not isinstance(daily, list):
        return []
    rows: list[dict[str, Any]] = []
    for i, item in enumerate(daily[:days]):
        if not isinstance(item, dict):
            continue
        temp_raw = item.get("temp")
        temp = None
        if isinstance(temp_raw, dict) and source_mode == "live_open_meteo":
            # WETR#2: Open-Meteo's ``day`` is the provider daily mean; it is
            # never averaged with the high/low values.
            temp = _finite(temp_raw.get("day"))
        elif isinstance(temp_raw, dict):
            vals = [_finite(temp_raw.get(key)) for key in ("day", "min", "max")]
            vals = [v for v in vals if v is not None]
            temp = sum(vals) / len(vals) if vals else None
        else:
            temp = _finite(temp_raw)
        if temp is None:
            continue
        precip = _finite(item.get("rain")) or _finite(item.get("precipitation")) or 0.0
        hdd = max(18.0 - temp, 0.0)
        cdd = max(temp - 18.0, 0.0)
        risk = _wetr_risk_flag(temp, precip)
        ts = item.get("dt")
        if isinstance(ts, (int, float)):
            date = datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat()
        else:
            date = (datetime.now(timezone.utc).date() + timedelta(days=i)).isoformat()
        rows.append({
            "date": date,
            "day": i + 1,
            "location": location,
            "lat": lat,
            "lon": lon,
            "temp_c": round(temp, 2),
            "precip_mm": round(precip, 2),
            "hdd": round(hdd, 2),
            "cdd": round(cdd, 2),
            "risk_flag": risk,
            "commodity_impact": _weather_impact(risk, commodity),
            "source_mode": source_mode,
        })
    if not rows:
        return []
    return rows


def _weather_impact(risk: str, commodity: str) -> str:
    context = commodity or "commodities"
    if risk == "heating_demand":
        return f"Colder weather can lift {context} demand, especially gas/power."
    if risk == "cooling_demand":
        return f"Hotter weather can lift {context} cooling load and power burn."
    if risk == "dry_heat_watch":
        return f"Dry heat can pressure {context} supply or crop conditions."
    if risk == "wet_weather":
        return f"Wet weather can affect {context} logistics, field work, or demand."
    return f"No unusual weather pressure flagged for {context}."
