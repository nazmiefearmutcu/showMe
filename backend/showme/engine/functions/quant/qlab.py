"""QLAB - quant lab: label generators, factor expressions, TopK-Dropout rotation,
CFA-style statistics, order-book slippage and Avellaneda-Stoikov quotes.

Modes (param ``mode``):
  labels  fixed_horizon | triple_barrier | trend_scanning | mean_reversion | bollinger
          labels on a symbol's closes
  factor  evaluate a factor expression over a universe, latest cross-sectional scores
          (plus processors with per-step before and after stats and, when a forward
          horizon is given, mean rank IC)
  library documented factor formulas (name, expression, description, citation),
          each checked against the expression whitelist
  select  evaluate library factors (or named ones, or a user expression) over a
          universe, rank them by mean rank IC over ic_horizon and pick the top_k
  topk    TopK-Dropout rotation over a universe on an expression score; index=SPX/NDX/DJIA
          rotates over the bundled keyless constituent list instead of the user universe
  cfa     trend (linear, quadratic), bootstrap interval, one-sample t-test, sample size
  book    walk a live Binance L2 ladder for a size (crypto only)
  avs     Avellaneda-Stoikov quotes from user inputs (pure model, no fetch)
  signals ranked universe table: MLSIG model score, OOS hit rate with interval, last
          bar time and a stale flag per symbol (null score when data is missing)
  toxicity  VPIN and PIN toxic-flow estimates on the latest Binance aggregate trades (crypto)

Honesty rules: every payload carries status, as_of and sources. Missing prices
or failed providers return a named status and null values, never zeros or
demo numbers. Nothing here places an order.
"""

from __future__ import annotations

import asyncio
import math
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable

import httpx
import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.screen import icx as _icx
from showme.engine.functions.screen.micro import parse_agg_trades
from showme.engine.quantlab import cfa, factor_expr, factor_library, labels, microstructure, signals, topk

MODES = ("labels", "factor", "topk", "cfa", "book", "avs", "library", "select", "signals", "toxicity")
_SELECT_MIN_NAMES = 3
SIGNAL_LOOKBACK_DAYS = 1825
MAX_UNIVERSE = 15
FETCH_TIMEOUT_S = 10.0
_BINANCE_DEPTH_URL = "https://api.binance.com/api/v3/depth"
_BINANCE_AGG_TRADES_URL = "https://api.binance.com/api/v3/aggTrades"
_TRADE_LIMIT_MAX = 1000
_NEXT_ACTIONS = [
    "Choose a symbol the OHLCV provider covers, or retry when it is reachable.",
]


class _Runtime:
    """Injection points for tests. Production leaves them at None."""

    ohlcv: Callable[[str, int, str], Awaitable[pd.DataFrame | None]] | None = None
    depth: Callable[[str], Awaitable[dict | None]] | None = None
    marketcap: Callable[[list[str]], Awaitable[dict[str, dict[str, Any]]]] | None = None
    trades: Callable[[str, int], Awaitable[list | None]] | None = None


RUNTIME = _Runtime()


def _now_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _finite(value: Any) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _int_param(params: dict[str, Any], key: str, default: int, lo: int, hi: int) -> int:
    raw = params.get(key, default)
    try:
        v = int(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{key} must be an integer") from None
    if v < lo or v > hi:
        raise ValueError(f"{key} must be between {lo} and {hi}")
    return v


def _float_param(params: dict[str, Any], key: str, default: float, lo: float, hi: float) -> float:
    raw = params.get(key, default)
    v = _finite(raw)
    if v is None or v < lo or v > hi:
        raise ValueError(f"{key} must be a number between {lo} and {hi}")
    return v


def _symbols(params: dict[str, Any]) -> list[str]:
    raw = params.get("universe") or params.get("symbols") or []
    if isinstance(raw, str):
        raw = [s for s in raw.replace(",", " ").split() if s]
    out: list[str] = []
    for s in raw:
        sym = str(s).strip().upper()
        if sym and sym not in out:
            out.append(sym)
    if len(out) > MAX_UNIVERSE:
        raise ValueError(f"universe may hold at most {MAX_UNIVERSE} symbols")
    return out


MARKETCAP_TIMEOUT_S = 20.0


async def _default_marketcap(deps: Any, symbols: list[str]) -> dict[str, dict[str, Any]]:
    """Keyless market caps for index members, from the Yahoo batched quote endpoint.

    Returns ``{symbol: {"market_cap": float, "currency": str | None}}`` for members that
    report a positive, finite cap. Anything else is simply absent, never zero-filled.
    """
    if RUNTIME.marketcap is not None:
        return await RUNTIME.marketcap(symbols)
    provider = getattr(deps, "yfinance", None) if deps else None
    batch = getattr(provider, "fetch_refdata_batch", None)
    if not callable(batch):
        return {}
    payload = await asyncio.wait_for(batch(symbols, timeout=FETCH_TIMEOUT_S), timeout=MARKETCAP_TIMEOUT_S)
    out: dict[str, dict[str, Any]] = {}
    for sym, raw in payload.items() if isinstance(payload, dict) else ():
        if not isinstance(raw, dict):
            continue
        cap = _finite(raw.get("marketCap"))
        if cap is None or cap <= 0:
            continue
        currency = str(raw.get("currency") or "").strip().upper() or None
        out[str(sym).strip().upper()] = {"market_cap": cap, "currency": currency}
    return out


async def _index_universe(
    raw: str, universe_size: int, deps: Any = None
) -> tuple[list[str] | None, dict[str, Any]]:
    """Largest members of an index for TopK, ranked by keyless market cap.

    The bundled ICX constituent table supplies the full member list. Market caps come
    from the keyless Yahoo quote batch, and the ``universe_size`` largest members are
    used. Caps are only comparable in one currency, so the ranking uses the dominant
    quote currency of the index and reports how many members it had to leave out.

    Honest states, never an invented universe:
    - no bundled list for the index -> None (not_configured);
    - the market-cap source returns no usable caps -> None (not_configured), so the
      caller can point the user at the manual universe.
    """
    code = _icx._canonical_index(raw)
    if code is None:
        return None, {"reason": f"No bundled constituent list for index '{raw}'."}
    try:
        members = _icx._index_members(code)
    except KeyError:
        return None, {"reason": f"No bundled constituent list for index '{code}'."}
    if not members:
        return None, {"reason": f"The bundled constituent list for {code} is empty."}
    symbols = list(dict.fromkeys(sym.strip().upper() for sym, _name in members))
    total = len(members)
    try:
        caps = await _default_marketcap(deps, symbols)
    except Exception:  # market-cap provider failure is a named state, not a crash
        caps = {}
    priced = {sym: row for sym, row in caps.items() if sym in symbols}
    if not priced:
        return None, {
            "reason": (
                f"Market-cap ranking for {code} is unavailable right now (the keyless quote source "
                "returned no market caps)."
            ),
            "index": code,
        }
    currencies = Counter(row["currency"] for row in priced.values() if row.get("currency"))
    dominant = currencies.most_common(1)[0][0] if currencies else None
    eligible = [
        sym for sym in symbols
        if sym in priced and (dominant is None or priced[sym].get("currency") in (None, dominant))
    ]
    priced_members = len([sym for sym in symbols if sym in priced])
    excluded_currency = priced_members - len(eligible)
    without_cap = len(symbols) - priced_members
    ranked = sorted(eligible, key=lambda sym: (-priced[sym]["market_cap"], symbols.index(sym)))
    chosen = ranked[:universe_size]
    if not chosen:
        return None, {"reason": f"No {code} member has a usable market cap to rank.", "index": code}
    currency_label = dominant or "unlabelled"
    as_of = _now_iso()
    return chosen, {
        "index": code,
        "members_total": total,
        "source": "ICX bundled constituent list + keyless Yahoo market caps",
        "as_of": as_of,
        "currency": dominant,
        "excluded_other_currency": excluded_currency,
        "excluded_without_market_cap": without_cap,
        "ranking": [
            {"symbol": sym, "market_cap": priced[sym]["market_cap"], "currency": priced[sym].get("currency")}
            for sym in chosen
        ],
        "bias_note": (
            "Members are ranked by today's market cap but the rotation runs over the whole history. "
            "That is survivorship and look-ahead bias: the names chosen are the ones that grew, so the "
            "equity curve and turnover are optimistic. Use the Universe input for a point-in-time list."
        ),
        "note": (
            f"Largest {len(chosen)} of {total} {code} members by market cap ({currency_label}, keyless "
            f"Yahoo quotes as of {as_of}). Left out: {excluded_currency} quoted in another currency and "
            f"{without_cap} without a usable market cap."
        ),
    }


def _envelope(mode: str, status: str, **extra: Any) -> dict[str, Any]:
    data: dict[str, Any] = {"mode": mode, "status": status, "as_of": _now_iso()}
    data.update(extra)
    return data


async def _default_ohlcv(deps: Any, symbol: str, days: int, interval: str) -> pd.DataFrame | None:
    if RUNTIME.ohlcv is not None:
        return await RUNTIME.ohlcv(symbol, days, interval)
    if not deps or not getattr(deps, "yfinance", None):
        return None
    instrument = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
    df = await asyncio.wait_for(
        deps.yfinance.fetch(
            DataRequest(
                kind=DataKind.OHLCV,
                instrument=instrument,
                start=datetime.now(timezone.utc) - timedelta(days=days),
                interval=interval,
            )
        ),
        timeout=FETCH_TIMEOUT_S,
    )
    return df


def _normalise_ohlcv(df: Any) -> pd.DataFrame | None:
    if not isinstance(df, pd.DataFrame) or df.empty:
        return None
    out = df.copy()
    out.columns = [str(c).lower() for c in out.columns]
    if "close" not in out.columns:
        return None
    return out


@FunctionRegistry.register
class QLABFunction(BaseFunction):
    code = "QLAB"
    name = "Quant Lab"
    asset_classes = (
        AssetClass.EQUITY,
        AssetClass.ETF,
        AssetClass.CRYPTO,
        AssetClass.INDEX,
    )
    category = "portfolio"
    description = (
        "Quant lab: label generators, factor expressions, TopK-Dropout rotation, CFA statistics, "
        "order-book slippage walk and Avellaneda-Stoikov quotes."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        mode = str(params.get("mode") or "labels").lower()
        if mode not in MODES:
            raise ValueError(f"mode must be one of: {', '.join(MODES)}")
        symbol = str((instrument.symbol if instrument else params.get("symbol")) or "").upper()
        sources: list[str] = []
        if mode == "avs":
            data = _run_avs(params)
        elif mode == "book":
            data, sources = await _run_book(symbol, params)
        elif mode == "cfa":
            data, sources = await self._run_cfa(symbol, params)
        elif mode == "signals":
            data, sources = await self._run_signals(params)
        elif mode == "toxicity":
            data, sources = await _run_toxicity(symbol, params)
        elif mode == "labels":
            data, sources = await self._run_labels(symbol, params)
        elif mode == "factor":
            data, sources = await self._run_factor(params)
        elif mode == "library":
            data, sources = _run_library()
        elif mode == "select":
            data, sources = await self._run_select(params)
        else:
            data, sources = await self._run_topk(params)
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources,
            metadata={"mode": mode, "symbol": symbol or None, "next_actions": _NEXT_ACTIONS},
        )

    async def _load(self, symbol: str, params: dict[str, Any]) -> tuple[pd.DataFrame | None, str | None]:
        days = _int_param(params, "days", 730, 30, 20 * 365)
        interval = str(params.get("interval") or "1d")
        try:
            df = await _default_ohlcv(getattr(self, "deps", None), symbol, days, interval)
        except Exception:  # provider failure is a named state, not a crash
            return None, "provider_unavailable"
        normalised = _normalise_ohlcv(df)
        if normalised is None:
            return None, "no_data"
        return normalised, None

    async def _run_labels(self, symbol: str, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
        if not symbol:
            return _envelope("labels", "needs_input", reason="Enter a symbol.", labels=None), []
        df, err = await self._load(symbol, params)
        if err or df is None:
            return _envelope("labels", err or "no_data", symbol=symbol, reason=_reason(err), labels=None), []
        close_series = df["close"].astype(float).dropna()
        close = close_series.tolist()
        kind = str(params.get("label_method") or "triple_barrier")
        try:
            if kind == "fixed_horizon":
                result = labels.fixed_horizon_labels(
                    close,
                    horizon=_int_param(params, "horizon", 5, 1, 250),
                    threshold=_float_param(params, "threshold", 0.0, 0.0, 1.0),
                )
            elif kind == "triple_barrier":
                result = labels.triple_barrier_labels(
                    close,
                    horizon=_int_param(params, "horizon", 10, 1, 250),
                    profit_mult=_float_param(params, "profit_mult", 1.0, 0.01, 10.0),
                    stop_mult=_float_param(params, "stop_mult", 1.0, 0.01, 10.0),
                    vol_window=_int_param(params, "vol_window", 20, 2, 250),
                )
            elif kind == "trend_scanning":
                result = labels.trend_scanning_labels(
                    close,
                    window_min=_int_param(params, "window_min", 5, 3, 250),
                    window_max=_int_param(params, "window_max", 20, 3, 250),
                    t_threshold=_float_param(params, "t_threshold", 2.0, 0.0, 10.0),
                )
            elif kind == "mean_reversion":
                # The horizon input doubles as the reversion window (and the purge length).
                result = labels.mean_reversion_labels(
                    close,
                    window=_int_param(params, "horizon", 10, 1, 250),
                    k_sigma=_float_param(params, "k_sigma", 2.0, 0.1, 10.0),
                )
            elif kind == "bollinger":
                # The horizon input doubles as the band window (and the purge length).
                result = labels.bollinger_labels(
                    close,
                    window=_int_param(params, "horizon", 10, 1, 250),
                    k_sigma=_float_param(params, "k_sigma", 2.0, 0.1, 10.0),
                )
            else:
                raise labels.LabelError(
                    "label_method must be fixed_horizon, triple_barrier, trend_scanning, "
                    "mean_reversion or bollinger"
                )
        except labels.LabelError as exc:
            return _envelope("labels", "invalid_input", symbol=symbol, reason=str(exc), labels=None), ["yfinance"]
        payload = result.as_dict()
        payload["dates"] = [_date_label(d) for d in close_series.index]
        status = "ok" if result.class_counts else "empty"
        return _envelope(
            "labels",
            status,
            symbol=symbol,
            source="yfinance",
            bars=len(close),
            **payload,
        ), ["yfinance"]

    async def _run_factor(self, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
        symbols = _symbols(params)
        expr = str(params.get("expression") or "")
        if not symbols:
            return _envelope("factor", "needs_input", reason="Enter a universe of symbols.", scores=None), []
        try:
            factor_expr.validate_expression(expr)
        except factor_expr.FactorExprError as exc:
            return _envelope("factor", "invalid_input", reason=str(exc), scores=None), []
        frames, missing, sources = await self._panel(symbols, params)
        if len(frames) < 2:
            return _envelope(
                "factor",
                "insufficient_universe",
                reason=f"Need at least two priced symbols; got {len(frames)}.",
                missing_symbols=missing,
                scores=None,
            ), sources
        panel = _build_panel(frames)
        try:
            values = factor_expr.evaluate(expr, panel)
        except factor_expr.FactorExprError as exc:
            return _envelope("factor", "invalid_input", reason=str(exc), scores=None), sources
        processors = [p for p in str(params.get("processors") or "").split(",") if p.strip()]
        try:
            processed, processor_stats = factor_expr.apply_processors_traced(values, [p.strip() for p in processors])
        except factor_expr.FactorExprError as exc:
            return _envelope("factor", "invalid_input", reason=str(exc), scores=None), sources
        last = processed.dropna(how="all")
        if last.empty:
            return _envelope("factor", "empty", reason="Expression produced no finite scores.", scores=None), sources
        latest = last.iloc[-1].dropna().sort_values(ascending=False)
        table = [{"symbol": str(s), "score": float(v), "rank": i + 1} for i, (s, v) in enumerate(latest.items())]
        ic_block = None
        horizon = _int_param(params, "ic_horizon", 0, 0, 250)
        if horizon > 0:
            fwd = panel["close"].shift(-horizon) / panel["close"] - 1.0
            ic_block = factor_expr.cross_sectional_ic(values, fwd)
        return _envelope(
            "factor",
            "ok",
            source="yfinance",
            expression=expr,
            processors=processors,
            as_of_bar=str(last.index[-1].date()) if hasattr(last.index[-1], "date") else str(last.index[-1]),
            scores=table,
            before=factor_expr.describe_frame(values),
            after=factor_expr.describe_frame(processed),
            processor_stats=processor_stats,
            ic=ic_block,
            missing_symbols=missing,
        ), sources

    async def _run_select(self, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
        symbols = _symbols(params)
        if len(symbols) < 2:
            return _envelope("select", "needs_input", reason="Enter at least two symbols.", ranking=None), []
        try:
            horizon = _int_param(params, "ic_horizon", 5, 1, 250)
            top_k = _int_param(params, "top_k", 5, 1, 50)
        except ValueError as exc:
            return _envelope("select", "invalid_input", reason=str(exc), ranking=None), []
        processors = [p.strip() for p in str(params.get("processors") or "").split(",") if p.strip()]
        candidates, unknown = _select_candidates(params)
        if not candidates:
            return _envelope("select", "invalid_input", reason="No factor to evaluate.", ranking=None,
                             unknown_factors=unknown), []
        frames, missing, sources = await self._panel(symbols, params)
        if len(frames) < 2:
            return _envelope(
                "select", "insufficient_universe",
                reason=f"Need at least two priced symbols; got {len(frames)}.",
                missing_symbols=missing, ranking=None,
            ), sources
        panel = _build_panel(frames)
        fwd = panel["close"].shift(-horizon) / panel["close"] - 1.0
        rows: list[dict[str, Any]] = []
        for name, expr, description in candidates:
            row: dict[str, Any] = {"name": name, "expression": expr, "description": description,
                                   "status": "ok", "reason": None, "mean_ic": None, "ic_ir": None,
                                   "dates": 0, "direction": None, "rank": None, "selected": False}
            try:
                values = factor_expr.evaluate(expr, panel)
                processed, _stats = factor_expr.apply_processors_traced(values, processors)
            except factor_expr.FactorExprError as exc:
                row["status"] = "invalid"
                row["reason"] = str(exc)
                rows.append(row)
                continue
            ic = factor_expr.cross_sectional_ic(processed, fwd, min_names=_SELECT_MIN_NAMES)
            row["dates"] = ic["dates"]
            if ic["mean_ic"] is None:
                row["status"] = "no_ic"
                row["reason"] = "Too few paired names or dates to measure an information coefficient."
            else:
                row["mean_ic"] = ic["mean_ic"]
                row["ic_ir"] = ic["ic_ir"]
                row["direction"] = "positive" if ic["mean_ic"] >= 0 else "negative"
            rows.append(row)
        # Rank by the strength of the mean rank IC. The sign is kept in "direction":
        # a negative IC is a usable factor read the other way round. Factors without
        # an IC are listed after the ranked ones, unranked.
        measured = sorted(
            (r for r in rows if r["status"] == "ok"),
            key=lambda r: (-abs(float(r["mean_ic"])), r["name"]),
        )
        for position, row in enumerate(measured, start=1):
            row["rank"] = position
            row["selected"] = position <= top_k
        ranking = measured + [r for r in rows if r["status"] != "ok"]
        selected = [r["name"] for r in measured if r["selected"]]
        return _envelope(
            "select",
            "ok" if measured else "empty",
            reason=None if measured else (
                "No factor produced a measurable rank IC: check the universe size (at least "
                f"{_SELECT_MIN_NAMES} names with data) and the IC horizon."
            ),
            source="yfinance",
            ic_horizon=horizon,
            top_k=top_k,
            processors=processors,
            min_names=_SELECT_MIN_NAMES,
            universe_size=len(frames),
            missing_symbols=missing,
            ranking=ranking,
            selected=selected,
            unknown_factors=unknown,
        ), sources

    async def _run_signals(self, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
        index_code = str(params.get("index") or "").strip()
        if index_code.lower() in ("", "none", "user"):
            index_code = ""
        index_meta: dict[str, Any] = {}
        try:
            horizon = _int_param(params, "signal_horizon", 1, 1, 60)
            if index_code:
                # Index universe: the largest members by keyless market cap (see _index_universe).
                universe_size = _int_param(params, "universe_size", 15, 5, MAX_UNIVERSE)
                members, index_meta = await _index_universe(
                    index_code, universe_size, getattr(self, "deps", None)
                )
                if members is None:
                    return _envelope(
                        "signals",
                        "not_configured",
                        index=index_code.upper(),
                        universe_source="index",
                        reason=index_meta.get("reason"),
                        alternative="Enter symbols in Universe (up to 15) to score your own list.",
                        rows=None,
                    ), []
                symbols = members
            else:
                symbols = _symbols(params)
        except ValueError as exc:
            return _envelope("signals", "invalid_input", reason=str(exc), rows=None), []
        if not symbols:
            return _envelope("signals", "needs_input", reason="Enter a universe of symbols.", rows=None), []
        interval = str(params.get("interval") or "1d")
        load_params = dict(params)
        load_params.setdefault("days", SIGNAL_LOOKBACK_DAYS)
        loads = await asyncio.gather(*(self._load(s, load_params) for s in symbols))
        now = datetime.now(tz=timezone.utc)

        async def _score(symbol: str, df: pd.DataFrame | None, err: str | None) -> dict[str, Any]:
            if err is not None or df is None:
                return signals.build_row(symbol, None, horizon=horizon, interval=interval, now=now, load_state=err or "no_data")
            try:
                return await asyncio.to_thread(
                    signals.build_row, symbol, df, horizon=horizon, interval=interval, now=now
                )
            except Exception:  # a model failure is a named row state, never a zero score
                return signals.build_row(symbol, None, horizon=horizon, interval=interval, now=now, load_state="model_error")

        rows = await asyncio.gather(*(_score(sym, df, err) for sym, (df, err) in zip(symbols, loads)))
        ranked = signals.rank_rows(list(rows))
        scored = sum(1 for r in ranked if r.get("score") is not None)
        sources = ["yfinance"] if any(df is not None for df, _ in loads) else []
        return _envelope(
            "signals",
            "ok" if scored else "empty",
            source="yfinance" if sources else None,
            universe_source="index" if index_code else "user",
            index=index_code.upper() or None,
            index_members_total=index_meta.get("members_total"),
            interval=interval,
            signal_horizon=horizon,
            universe_size=len(symbols),
            scored=scored,
            missing_symbols=[r["symbol"] for r in ranked if r.get("status") in ("provider_unavailable", "no_data")],
            backends=sorted({str(r["backend"]) for r in ranked if r.get("backend")}),
            score_note=(
                "Scores are signed and bounded to [-1, 1]. Each row names its model backend; scores from the "
                "NumPy linear baseline are not strictly comparable with the tree-model backends."
            ),
            reason=None if scored else "No symbol in the universe had enough history to score.",
            rows=ranked,
        ), sources

    async def _panel(self, symbols: list[str], params: dict[str, Any]) -> tuple[dict[str, pd.DataFrame], list[str], list[str]]:
        results = await asyncio.gather(*(self._load(s, params) for s in symbols))
        frames: dict[str, pd.DataFrame] = {}
        missing: list[str] = []
        for sym, (df, err) in zip(symbols, results):
            if df is None:
                missing.append(sym)
            else:
                frames[sym] = df
        return frames, missing, ["yfinance"] if frames else []

    async def _run_topk(self, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
        index_code = str(params.get("index") or "").strip()
        if index_code.lower() in ("", "none", "user"):
            index_code = ""
        index_meta: dict[str, Any] = {}
        if index_code:
            try:
                universe_size = _int_param(params, "universe_size", 15, 5, 30)
            except ValueError as exc:
                return _envelope("topk", "invalid_input", reason=str(exc), equity=None), []
            members, index_meta = await _index_universe(index_code, universe_size, getattr(self, "deps", None))
            if members is None:
                return _envelope(
                    "topk",
                    "not_configured",
                    index=index_code.upper(),
                    universe_source="index",
                    reason=index_meta["reason"],
                    alternative="Enter symbols in Universe (up to 15) to run the rotation on your own list.",
                    equity=None,
                ), []
            symbols = members
        else:
            symbols = _symbols(params)
        expr = str(params.get("expression") or "ts_mean(close, 20) / close")
        if len(symbols) < 2:
            return _envelope("topk", "needs_input", reason="Enter at least two symbols.", equity=None), []
        try:
            factor_expr.validate_expression(expr)
        except factor_expr.FactorExprError as exc:
            return _envelope("topk", "invalid_input", reason=str(exc), equity=None), []
        try:
            k = _int_param(params, "k", 5, 1, MAX_UNIVERSE)
            n_drop = _int_param(params, "n_drop", 1, 0, k)
            every = _int_param(params, "rebalance_every", 5, 1, 250)
            cost = _float_param(params, "cost_bps", 10.0, 0.0, 500.0)
            wf_windows = _int_param(params, "wf_windows", 4, 1, 12)
        except ValueError as exc:
            return _envelope("topk", "invalid_input", reason=str(exc), equity=None), []
        frames, missing, sources = await self._panel(symbols, params)
        if len(frames) < k:
            return _envelope(
                "topk",
                "insufficient_universe",
                reason=f"Need at least K={k} priced symbols; got {len(frames)}.",
                missing_symbols=missing,
                equity=None,
            ), sources
        panel = _build_panel(frames)
        try:
            scores = factor_expr.evaluate(expr, panel)
        except factor_expr.FactorExprError as exc:
            return _envelope("topk", "invalid_input", reason=str(exc), equity=None), sources
        result = topk.topk_dropout(scores, panel["close"], k=k, n_drop=n_drop, rebalance_every=every, cost_bps=cost)
        summary = topk.summarise_rotation(result)
        # Daily bars: one rebalance every `every` sessions, so 252 / every periods a year.
        walk_forward = {
            "method": topk.WALK_FORWARD_METHOD,
            "fitted_parameters": [],
            "n_windows": 0,
            "windows": [],
            "note": topk.WALK_FORWARD_NOTE,
        }
        windows = topk.walk_forward_windows(
            result, n_windows=wf_windows, periods_per_year=252.0 / every
        )
        walk_forward.update({"n_windows": len(windows), "windows": windows})
        universe_fields: dict[str, Any] = {"universe_source": "user"}
        if index_meta:
            universe_fields = {
                "universe_source": f"index:{index_meta['index']}",
                "index": index_meta["index"],
                "index_ranking_cap": universe_size,
                "index_ranking_cap_reason": (
                    "Each ranked name costs one price fetch, so the rotation uses at most "
                    f"{universe_size} names (universe_size, max 30)."
                ),
                "index_members_total": index_meta["members_total"],
                "index_members_used": len(symbols),
                "index_source": index_meta["source"],
                "index_ranking_as_of": index_meta["as_of"],
                "index_ranking_currency": index_meta["currency"],
                "index_ranking": index_meta["ranking"],
                "index_excluded_other_currency": index_meta["excluded_other_currency"],
                "index_excluded_without_market_cap": index_meta["excluded_without_market_cap"],
                "index_selection_bias_note": index_meta["bias_note"],
                "universe_note": index_meta["note"],
            }
        return _envelope(
            "topk",
            "ok" if result.dates else "empty",
            source="yfinance",
            expression=expr,
            k=k,
            n_drop=n_drop,
            rebalance_every=every,
            cost_bps=cost,
            universe_size=len(frames),
            missing_symbols=missing,
            summary=summary,
            walk_forward=walk_forward,
            **universe_fields,
            **result.as_dict(),
        ), sources

    async def _run_cfa(self, symbol: str, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
        analysis = str(params.get("analysis") or "trend")
        if analysis == "sample_size":
            try:
                res = cfa.required_sample_size(
                    sigma=_float_param(params, "sigma", 1.0, 1e-9, 1e9),
                    margin=_float_param(params, "margin", 0.01, 1e-9, 1e9),
                    confidence=_float_param(params, "confidence", 0.95, 0.5, 0.999),
                )
            except (cfa.CFAError, ValueError) as exc:
                return _envelope("cfa", "invalid_input", analysis=analysis, reason=str(exc), result=None), []
            return _envelope("cfa", "ok", analysis=analysis, result=res, source="user_inputs"), []
        if not symbol:
            return _envelope("cfa", "needs_input", analysis=analysis, reason="Enter a symbol.", result=None), []
        df, err = await self._load(symbol, params)
        if err or df is None:
            return _envelope("cfa", err or "no_data", analysis=analysis, symbol=symbol, reason=_reason(err), result=None), []
        close = df["close"].astype(float).dropna()
        log_close = close.map(lambda v: math.log(v) if v > 0 else float("nan")).dropna()
        returns = close.pct_change().dropna()
        try:
            if analysis == "trend":
                result = {"linear": cfa.linear_trend(log_close.tolist()), "quadratic": cfa.quadratic_trend(log_close.tolist())}
            elif analysis in ("bootstrap", "bootstrap_mean"):
                # bootstrap_mean is kept for saved views; "bootstrap" takes the statistic choice.
                stat_name = "mean" if analysis == "bootstrap_mean" else str(params.get("statistic") or "mean").lower()
                result = cfa.bootstrap_interval(returns.tolist(), stat=cfa.statistic_fn(stat_name))
                result["statistic"] = stat_name
            elif analysis == "t_test":
                result = cfa.one_sample_t_test(returns.tolist())
            elif analysis == "permutation":
                result = cfa.permutation_mean_test(returns.tolist())
            elif analysis == "data_validation":
                # Checks run on the raw closes, before any missing value is dropped.
                raw_close = df["close"].tolist()
                dates = [_date_label(d) for d in df.index]
                result = cfa.data_validation(
                    raw_close,
                    dates=dates,
                    min_n=_int_param(params, "min_n", 30, 3, 100000),
                )
            else:
                raise ValueError(
                    "analysis must be trend, bootstrap, bootstrap_mean, t_test, permutation, data_validation or sample_size"
                )
        except (cfa.CFAError, ValueError) as exc:
            return _envelope("cfa", "invalid_input", analysis=analysis, symbol=symbol, reason=str(exc), result=None), ["yfinance"]
        return _envelope(
            "cfa",
            "ok",
            analysis=analysis,
            symbol=symbol,
            source="yfinance",
            bars=int(len(close)),
            result=result,
        ), ["yfinance"]


def _run_library() -> tuple[dict[str, Any], list[str]]:
    factors: list[dict[str, Any]] = []
    for entry in factor_library.library_entries():
        try:
            factor_expr.validate_expression(entry["expression"])
            valid, reason = True, None
        except factor_expr.FactorExprError as exc:  # pragma: no cover - guarded by the test suite
            valid, reason = False, str(exc)
        factors.append({**entry, "valid": valid, "reason": reason})
    return _envelope(
        "library",
        "ok",
        source="factor_library (documented formulas, evaluated on OHLCV)",
        count=len(factors),
        families=sorted({f["family"] for f in factors}),
        factors=factors,
    ), []


def _select_candidates(params: dict[str, Any]) -> tuple[list[tuple[str, str, str]], list[str]]:
    """(name, expression, description) for each factor to score, plus unknown requested names.

    factors = "library" (default) or a comma list of library names. A user expression
    in ``expression`` is appended as the ``custom`` factor.
    """
    raw = str(params.get("factors") or "library").strip()
    candidates: list[tuple[str, str, str]] = []
    unknown: list[str] = []
    if raw.lower() in ("", "library", "all"):
        candidates = [(e["name"], e["expression"], e["description"]) for e in factor_library.library_entries()]
    else:
        for name in (p.strip() for p in raw.split(",") if p.strip()):
            entry = factor_library.library_entry(name)
            if entry is None:
                unknown.append(name)
            else:
                candidates.append((entry["name"], entry["expression"], entry["description"]))
    user = str(params.get("expression") or "").strip()
    if user:
        candidates.append(("custom", user, "User expression."))
    return candidates, unknown


def _date_label(value: Any) -> str:
    if hasattr(value, "date"):
        return str(value.date())
    return str(value)


def _reason(err: str | None) -> str:
    if err == "provider_unavailable":
        return "OHLCV provider unavailable; nothing was computed."
    if err == "no_data":
        return "The provider returned no closing prices for this symbol and range."
    return "No result."


def _build_panel(frames: dict[str, pd.DataFrame]) -> dict[str, pd.DataFrame]:
    panel: dict[str, pd.DataFrame] = {}
    for field in factor_expr.FIELDS:
        cols = {}
        for sym, df in frames.items():
            if field in df.columns:
                series = df[field].astype(float)
                series.index = pd.to_datetime(series.index)
                cols[sym] = series
        if cols:
            panel[field] = pd.DataFrame(cols).sort_index()
    return panel


async def _run_book(symbol: str, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    if not symbol:
        return _envelope("book", "needs_input", reason="Enter a crypto symbol such as BTCUSDT.", walk=None), []
    side = str(params.get("side") or "buy")
    if side not in ("buy", "sell"):
        return _envelope("book", "invalid_input", reason="side must be 'buy' or 'sell'", walk=None), []
    try:
        size = _float_param(params, "size", 1.0, 1e-12, 1e12)
    except ValueError as exc:
        return _envelope("book", "invalid_input", reason=str(exc), walk=None), []
    try:
        book = await _fetch_depth(symbol)
    except Exception:
        return _envelope("book", "provider_unavailable", symbol=symbol, reason="Binance depth unavailable; no walk was run.", walk=None), []
    if not book:
        return _envelope("book", "no_data", symbol=symbol, reason="Binance returned no depth for this symbol. Crypto symbols only.", walk=None), []
    asks = [(float(p), float(s)) for p, s in book.get("asks", [])]
    bids = [(float(p), float(s)) for p, s in book.get("bids", [])]
    try:
        walk = microstructure.walk_book(asks, bids, side, size)
    except microstructure.BookError as exc:
        return _envelope("book", "invalid_input", symbol=symbol, reason=str(exc), walk=None), ["binance"]
    return _envelope(
        "book",
        "ok" if walk["status"] == "full" else walk["status"],
        symbol=symbol,
        source="binance L2 depth (keyless)",
        walk=walk,
    ), ["binance"]


async def _fetch_depth(symbol: str) -> dict | None:
    """Return the ladder, None when Binance rejects the symbol (400), and raise for any other failure.

    A rate limit or outage must not be reported as "no data for this symbol".
    """
    if RUNTIME.depth is not None:
        return await RUNTIME.depth(symbol)
    async with httpx.AsyncClient(timeout=FETCH_TIMEOUT_S) as client:
        resp = await client.get(_BINANCE_DEPTH_URL, params={"symbol": symbol, "limit": 500})
        if resp.status_code == 400:
            return None
        if resp.status_code != 200:
            raise RuntimeError(f"Binance depth returned HTTP {resp.status_code}")
        return resp.json()


async def _fetch_agg_trades(symbol: str, limit: int) -> list | None:
    """Latest Binance spot aggregate trades (keyless REST, the same endpoint MICRO's tape uses).

    Returns None when Binance rejects the symbol (400); raises for any other failure so
    an outage is never reported as "no trades".
    """
    if RUNTIME.trades is not None:
        return await RUNTIME.trades(symbol, limit)
    async with httpx.AsyncClient(timeout=FETCH_TIMEOUT_S) as client:
        resp = await client.get(_BINANCE_AGG_TRADES_URL, params={"symbol": symbol, "limit": limit})
        if resp.status_code == 400:
            return None
        if resp.status_code != 200:
            raise RuntimeError(f"Binance aggTrades returned HTTP {resp.status_code}")
        body = resp.json()
        if not isinstance(body, list):
            raise RuntimeError("Binance aggTrades returned a non-list body")
        return body


def _ms_iso(ms: float | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat()


async def _run_toxicity(symbol: str, params: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """VPIN (bulk volume classification) and PIN (grid-search likelihood) on the latest trades."""
    if not symbol:
        return _envelope("toxicity", "needs_input", reason="Enter a crypto symbol such as BTCUSDT.", vpin=None, pin=None), []
    try:
        limit = _int_param(params, "trade_limit", _TRADE_LIMIT_MAX, microstructure.TOXICITY_MIN_TRADES, _TRADE_LIMIT_MAX)
        periods = _int_param(params, "periods", 12, microstructure.TOXICITY_MIN_PERIODS, 100)
        buckets = _int_param(params, "buckets", 20, 2, 200)
    except ValueError as exc:
        return _envelope("toxicity", "invalid_input", symbol=symbol, reason=str(exc), vpin=None, pin=None), []
    try:
        rows = await _fetch_agg_trades(symbol, limit)
    except Exception:
        return _envelope(
            "toxicity", "provider_unavailable", symbol=symbol,
            reason="Binance aggregate trades unavailable; no estimate was run.", vpin=None, pin=None,
        ), []
    if rows is None:
        return _envelope(
            "toxicity", "no_data", symbol=symbol,
            reason="Binance returned no trades for this symbol. Crypto symbols only.", vpin=None, pin=None,
        ), []
    trades = parse_agg_trades(rows)
    times = [float(t["t"]) for t in trades]
    sample = {
        "trades": len(trades),
        "trade_limit": limit,
        "window_start": _ms_iso(times[0]) if times else None,
        "window_end": _ms_iso(times[-1]) if times else None,
        "window_seconds": (times[-1] - times[0]) / 1000.0 if len(times) > 1 else None,
        "periods_requested": periods,
        "buckets_requested": buckets,
    }
    if len(trades) < microstructure.TOXICITY_MIN_TRADES:
        return _envelope(
            "toxicity", "insufficient_sample", symbol=symbol, source="binance", sample=sample,
            reason=f"Only {len(trades)} trades in the latest window; at least "
                   f"{microstructure.TOXICITY_MIN_TRADES} are needed.",
            vpin=None, pin=None,
        ), ["binance"]
    notes: list[str] = []
    vpin_res = None
    pin_res = None
    try:
        vpin_res = microstructure.vpin(
            [t["price"] for t in trades], [t["size"] for t in trades], buckets=buckets,
        )
    except microstructure.ToxicityError as exc:
        notes.append(f"VPIN not estimated: {exc}")
    try:
        buys, sells = microstructure.period_counts(times, [t["side"] == "buy" for t in trades], periods)
        pin_res = microstructure.pin(buys, sells)
    except microstructure.ToxicityError as exc:
        notes.append(f"PIN not estimated: {exc}")
    status = "ok" if (vpin_res is not None or pin_res is not None) else "insufficient_sample"
    return _envelope(
        "toxicity",
        status,
        symbol=symbol,
        source="binance",
        sample=sample,
        vpin=vpin_res,
        pin=pin_res,
        notes=notes,
        reason=None if status == "ok" else "; ".join(notes),
        disclaimer="Model estimates from public trades. Not trading advice.",
    ), ["binance"]


def _run_avs(params: dict[str, Any]) -> dict[str, Any]:
    try:
        res = microstructure.avellaneda_stoikov(
            mid=_float_param(params, "mid", 100.0, 1e-9, 1e12),
            inventory=_float_param(params, "inventory", 0.0, -1e12, 1e12),
            gamma=_float_param(params, "gamma", 0.1, 1e-6, 1e3),
            sigma=_float_param(params, "sigma", 0.02, 0.0, 1e3),
            time_left=_float_param(params, "time_left", 1.0, 0.0, 1e3),
            k=_float_param(params, "k", 1.5, 1e-6, 1e6),
        )
    except (microstructure.BookError, ValueError) as exc:
        return _envelope("avs", "invalid_input", reason=str(exc), quotes=None)
    return _envelope("avs", "ok", source="user_inputs", quotes=res)


__all__ = ["QLABFunction", "MODES", "RUNTIME"]
