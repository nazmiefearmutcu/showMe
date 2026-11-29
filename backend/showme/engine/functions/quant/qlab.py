"""QLAB - quant lab: label generators, factor expressions, TopK-Dropout rotation,
CFA-style statistics, order-book slippage and Avellaneda-Stoikov quotes.

Modes (param ``mode``):
  labels  fixed_horizon | triple_barrier | trend_scanning labels on a symbol's closes
  factor  evaluate a factor expression over a universe, latest cross-sectional scores
          (plus processors and, when a forward horizon is given, mean rank IC)
  topk    TopK-Dropout rotation over a universe on an expression score
  cfa     trend (linear, quadratic), bootstrap interval, one-sample t-test, sample size
  book    walk a live Binance L2 ladder for a size (crypto only)
  avs     Avellaneda-Stoikov quotes from user inputs (pure model, no fetch)
  toxicity  VPIN and PIN toxic-flow estimates on the latest Binance aggregate trades (crypto)

Honesty rules: every payload carries status, as_of and sources. Missing prices
or failed providers return a named status and null values, never zeros or
demo numbers. Nothing here places an order.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable

import httpx
import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.screen.micro import parse_agg_trades
from showme.engine.quantlab import cfa, factor_expr, labels, microstructure, topk

MODES = ("labels", "factor", "topk", "cfa", "book", "avs", "toxicity")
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
        elif mode == "toxicity":
            data, sources = await _run_toxicity(symbol, params)
        elif mode == "labels":
            data, sources = await self._run_labels(symbol, params)
        elif mode == "factor":
            data, sources = await self._run_factor(params)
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
            else:
                raise ValueError("label_method must be fixed_horizon, triple_barrier or trend_scanning")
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
            processed = factor_expr.apply_processors(values, [p.strip() for p in processors])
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
            ic=ic_block,
            missing_symbols=missing,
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
