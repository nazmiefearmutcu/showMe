"""FCST — Forecast Lab.

Four views over one real price or macro series (symbol close, FRED id, or the
held portfolio for risk):

  forecast  ARIMA (AIC order search) and Holt-Winters against naive baselines,
            a rolling-origin scorecard, and a seeded residual-bootstrap fan.
  decompose Classical additive decomposition plus robust anomaly flags.
  tests     ADF + KPSS verdict, recommended differencing, ACF/PACF with a
            suggested order, Ljung-Box, Jarque-Bera, Granger and distribution fits.
  risk      Parametric, historical, Monte Carlo VaR and CVaR side by side, and
            realised returns over nine dated stress windows.

DATA PIPELINE:
  Source:  yfinance daily closes (keyless), FRED series through the existing
           adapter, or the held positions' closes for portfolio risk.
  Gaps:    missing values are dropped before modelling and never zero-filled.
           A series shorter than the model needs returns status
           insufficient_history with the reason.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd

from showme.analytical import forecast as fx
from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

VIEWS: tuple[str, ...] = ("forecast", "decompose", "tests", "risk")
_RETURN_SAMPLE_MAX = 2000  # cap on the returns sent for the histogram
DECOMPOSE_METHODS: tuple[str, ...] = ("stl", "classical")
MODELS: tuple[str, ...] = ("auto", "arima", "holt_winters", "naive", "seasonal_naive", "drift",
                           "linear", "ridge", "lasso", "elastic_net", "knn")
HISTORY_START = datetime(1999, 1, 1, tzinfo=timezone.utc)
MIN_OBS = 60
MAX_PORTFOLIO_POSITIONS = 12
SOURCE_YF = "yfinance daily close"


def _truthy_int(raw: Any, default: int, lo: int, hi: int) -> int:
    try:
        value = int(float(raw))
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, value))


def _close_series(df: Any) -> pd.Series:
    """Date-indexed closes: one value per calendar date, last bar wins, gaps dropped."""
    if not isinstance(df, pd.DataFrame) or df.empty or "close" not in df.columns:
        return pd.Series(dtype=float)
    close = pd.to_numeric(df["close"], errors="coerce").dropna()
    if close.empty:
        return pd.Series(dtype=float)
    idx = pd.DatetimeIndex(pd.to_datetime(close.index, errors="coerce", utc=True)).tz_convert(None).normalize()
    series = pd.Series(close.to_numpy(dtype=float), index=idx)
    series = series[~series.index.isna()]
    series = series[~series.index.duplicated(keep="last")].sort_index()
    return series[np.isfinite(series) & (series > 0)]


def _fred_series(df: Any) -> pd.Series:
    if not isinstance(df, pd.DataFrame) or df.empty:
        return pd.Series(dtype=float)
    frame = df.copy()
    if "date" in frame.columns:
        frame = frame.set_index("date")
    numeric = [c for c in frame.columns if pd.api.types.is_numeric_dtype(frame[c])]
    if "value" in frame.columns and "value" in numeric:
        col = "value"
    elif numeric:
        col = numeric[0]
    else:
        return pd.Series(dtype=float)
    idx = pd.DatetimeIndex(pd.to_datetime(frame.index, errors="coerce", utc=True)).tz_convert(None).normalize()
    s = pd.Series(pd.to_numeric(frame[col], errors="coerce").to_numpy(dtype=float), index=idx)
    s = s[~s.index.isna()].dropna()
    return s[~s.index.duplicated(keep="last")].sort_index()


def _to_records(dates: pd.DatetimeIndex, values: np.ndarray) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for d, v in zip(dates, values):
        out.append({"date": pd.Timestamp(d).date().isoformat(), "value": None if v is None or not np.isfinite(v) else float(v)})
    return out


def _nan_list(arr: Any) -> list[float | None]:
    return [None if (v is None or not np.isfinite(v)) else float(v) for v in np.asarray(arr, dtype=float)]


def _business_dates(last: pd.Timestamp, h: int) -> pd.DatetimeIndex:
    return pd.bdate_range(start=last + pd.offsets.BDay(1), periods=h)


@FunctionRegistry.register
class FCSTFunction(BaseFunction):
    code = "FCST"
    name = "Forecast Lab"
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF, AssetClass.INDEX, AssetClass.CRYPTO,
                     AssetClass.FX, AssetClass.COMMODITY)
    category = "analytics"
    description = (
        "Forecast Lab: ARIMA and Holt-Winters with a rolling-origin scorecard, fan chart, "
        "decomposition with anomaly flags, stationarity and serial tests, and four-way VaR."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        view = str(params.get("view", "forecast") or "forecast").strip().lower()
        if view not in VIEWS:
            return self._envelope(instrument, {"status": "input_error", "reason": f"view must be one of {', '.join(VIEWS)}."}, [], [])
        fred_id = str(params.get("fred_id") or "").strip()
        scope = str(params.get("scope", "symbol") or "symbol").strip().lower()
        if scope not in ("symbol", "portfolio"):
            return self._envelope(instrument, {"status": "input_error", "reason": "scope must be symbol or portfolio."}, [], [])
        if view == "risk" and scope == "portfolio":
            return await self._risk_portfolio(instrument, params)
        if instrument is None and not fred_id:
            return self._envelope(None, {
                "status": "input_required",
                "reason": "FCST needs a symbol (instrument) or a FRED series id.",
                "view": view,
                "next_actions": ["Enter a symbol, or pass fred_id, e.g. CPIAUCSL."],
            }, [], [])
        loaded, warnings, sources = await self._load_level(instrument, fred_id, params)
        if loaded is None:
            return self._envelope(instrument, {"status": "provider_unavailable", "view": view,
                                               "reason": warnings[-1] if warnings else "series unavailable"},
                                  sources, warnings)
        level, label = loaded
        window = _truthy_int(params.get("window", 756), 756, 120, 4000)
        if view == "risk":
            return self._risk_payload(instrument, label, level, params, sources, warnings, scope="symbol")
        target = str(params.get("target", "level") or "level").strip().lower()
        if target not in ("level", "return"):
            return self._envelope(instrument, {"status": "input_error", "reason": "target must be level or return."}, sources, warnings)
        series = level.tail(window)
        if target == "return":
            series = series.pct_change().dropna()
        if len(series) < MIN_OBS:
            return self._envelope(instrument, {
                "status": "insufficient_history", "view": view,
                "reason": f"{len(series)} observations; at least {MIN_OBS} are needed.",
            }, sources, warnings)
        meta = {"label": label, "target": target, "window": int(window), "n": int(len(series)),
                "first_date": series.index[0].date().isoformat(), "last_date": series.index[-1].date().isoformat(),
                "as_of": series.index[-1].date().isoformat(), "source": SOURCE_YF if not fred_id else "FRED"}
        if view == "forecast":
            data = self._forecast_view(series, params, meta, warnings)
        elif view == "decompose":
            data = self._decompose_view(level.tail(window), series, params, meta, warnings)
        else:
            other = None
            granger_with = str(params.get("granger_with") or "").strip().upper()
            if granger_with and instrument is not None and not fred_id:
                other_inst = Instrument(symbol=granger_with, asset_class=AssetClass.EQUITY)
                other_loaded, other_warn, other_src = await self._load_level(other_inst, "", params)
                warnings.extend(other_warn)
                sources.extend(s for s in other_src if s not in sources)
                if other_loaded is not None:
                    other = other_loaded[0].tail(window)
            data = self._tests_view(series, params, meta, warnings, instrument, other=other)
        return self._envelope(instrument, data, sources, warnings)

    # ------------------------------------------------------------------ loading
    async def _load_level(self, instrument: Instrument | None, fred_id: str, params: dict[str, Any]) -> tuple[tuple[pd.Series, str] | None, list[str], list[str]]:
        warnings: list[str] = []
        sources: list[str] = []
        timeout = max(1.0, min(float(params.get("yfinance_timeout", 8)), 15.0))
        try:
            if fred_id:
                if not self.deps.fred:
                    return None, warnings + ["FRED adapter not configured; no FRED series can be loaded."], sources
                df = await asyncio.wait_for(
                    self.deps.fred.series(fred_id, start=HISTORY_START.strftime("%Y-%m-%d")), timeout=timeout + 2)
                series = _fred_series(df)
                sources.append("FRED")
                label = fred_id
            else:
                if not self.deps.yfinance:
                    return None, warnings + ["yfinance adapter not configured; no price history can be loaded."], sources
                df = await asyncio.wait_for(self.deps.yfinance.fetch(DataRequest(
                    kind=DataKind.OHLCV, instrument=instrument, start=HISTORY_START, interval="1d",
                    extra={"timeout": timeout})), timeout=timeout + 1)
                series = _close_series(df)
                sources.append("yfinance")
                label = instrument.symbol if instrument else ""
        except Exception as exc:  # provider failure is reported, never estimated around
            return None, warnings + [f"history fetch failed: {exc}"], sources
        if series.empty:
            return None, warnings + ["the provider returned no usable closes."], sources
        return (series, label), warnings, sources

    # ------------------------------------------------------------------ views
    def _forecast_view(self, series: pd.Series, params: dict[str, Any], meta: dict[str, Any], warnings: list[str]) -> dict[str, Any]:
        horizon = _truthy_int(params.get("horizon", 30), 30, 1, 120)
        season = _truthy_int(params.get("season", 5), 5, 2, 60)
        d_raw = str(params.get("d", "auto") or "auto").strip().lower()
        model_req = str(params.get("model", "auto") or "auto").strip().lower()
        if model_req not in MODELS:
            return {"status": "input_error", "reason": f"model must be one of {', '.join(MODELS)}.", "view": "forecast"}
        y = series.to_numpy(dtype=float)
        notes: list[str] = []
        if meta["target"] == "return":
            d = 0
        elif d_raw == "auto":
            rec = fx.recommended_differencing(y, max_d=2)
            d = rec["d"] if rec["d"] is not None else 1
            if rec["d"] is None:
                notes.append("No d <= 2 passed the ADF+KPSS verdict; d=1 was used.")
            else:
                notes.append(f"d={d} chosen by ADF+KPSS on the level series.")
        else:
            try:
                d = int(d_raw)
            except ValueError:
                return {"status": "input_error", "reason": "d must be auto, 0, 1 or 2.", "view": "forecast"}
            if d not in (0, 1, 2):
                return {"status": "input_error", "reason": "d must be auto, 0, 1 or 2.", "view": "forecast"}
        bt_horizon = min(horizon, 10)
        try:
            card = fx.backtest_scorecard(y, horizon=bt_horizon, n_origins=8, season=season, d=d)
        except ValueError as exc:
            return {"status": "insufficient_history", "view": "forecast", "reason": str(exc)}
        chosen = card["best_model"] if model_req == "auto" else model_req
        if chosen is None:
            reason = ("no origin where every model could be fitted, so no model can be named automatically; "
                      "choose a model explicitly." if not card["comparable"] else "no model could be fitted")
            return {"status": "insufficient_history", "view": "forecast", "reason": reason, "scorecard": card}
        if chosen == "holt_winters" and len(y) < 2 * season + 5:
            # Explicit refusal: a silent drop to non-seasonal smoothing would be presented as seasonal.
            return {"status": "insufficient_history", "view": "forecast", "scorecard": card,
                    "reason": f"Holt-Winters with season {season} needs at least {2 * season + 5} observations; "
                              f"the series has {len(y)}. Use a shorter season or another model."}
        if model_req == "auto":
            notes.append(f"Model chosen as the lowest backtest MAE over {card['origins']} origins at {bt_horizon} steps.")
        future = _business_dates(series.index[-1], horizon)
        history_n = min(len(series), 250)
        hist_dates = series.index[-history_n:]
        out: dict[str, Any] = {
            "status": "ok", "view": "forecast", "series": meta,
            "history": _to_records(hist_dates, y[-history_n:]),
            "model": {"requested": model_req, "chosen": chosen, "d": d, "season": season},
            "scorecard": card,
            "notes": notes,
        }
        fc_block: dict[str, Any] = {"dates": [dt.date().isoformat() for dt in future]}
        fit_info: dict[str, Any] = {}
        try:
            if chosen == "arima":
                fit, table = fx.select_arima(y, d=d, max_p=fx.ARIMA_MAX_ORDER, max_q=fx.ARIMA_MAX_ORDER)
                f = fx.forecast_arima(fit, horizon)
                fc_block.update({k: _nan_list(v) for k, v in f.items()})
                fan = fx.fan_chart(fit, horizon, n_paths=2000, seed=42)
                fc_block["fan"] = {k: _nan_list(v) for k, v in fan["quantiles"].items()}
                fc_block["fan_seed"] = fan["seed"]
                fc_block["fan_paths"] = fan["n_paths"]
                fitted = fit.fitted()
                out["fitted"] = _to_records(series.index, fitted)
                fit_info = {"order": list(fit.order), "aic": fit.aic, "bic": fit.bic, "sigma": float(np.sqrt(fit.sigma2)),
                            "n_used": fit.n_used, "const": fit.const, "phi": _nan_list(fit.phi), "theta": _nan_list(fit.theta),
                            "notes": fit.notes, "calibration": fx.interval_calibration(fit, last_n=min(120, fit.n_used))}
                out["aic_table"] = table[:16]
                out["model_note"] = "Model output: ARIMA fitted by conditional least squares; intervals are Gaussian from the fitted innovations."
            elif chosen == "holt_winters":
                hw = fx.fit_holt_winters(y, season=season)
                pred = fx.forecast_holt_winters(hw, len(y), horizon)
                fc_block["mean"] = _nan_list(pred)
                fit_info = {"seasonal": hw.seasonal, "season": hw.season, "alpha": hw.alpha, "beta": hw.beta, "gamma": hw.gamma}
                out["model_note"] = "Model output: Holt-Winters smoothing; no interval is produced."
            elif chosen in fx.ML_MODEL_NAMES:
                pred = fx.forecast_with(chosen, y, horizon, season=season, d=d)["mean"]
                fc_block["mean"] = _nan_list(pred)
                out["model_note"] = (
                    f"Model output: {chosen.replace('_', ' ')} regression on {fx.ml_lag_count(season)} lagged values, "
                    "forecast recursively; no interval is produced."
                )
            else:
                pred = fx.forecast_with(chosen, y, horizon, season=season, d=d)["mean"]
                fc_block["mean"] = _nan_list(pred)
                out["model_note"] = "Baseline forecast, not a fitted model."
        except ValueError as exc:
            return {"status": "insufficient_history", "view": "forecast", "reason": str(exc), "scorecard": card}
        out["forecast"] = fc_block
        out["fit"] = fit_info
        out["assumptions"] = {
            "horizon": horizon, "season": season, "d": d, "backtest_horizon": bt_horizon, "origins": card["origins"],
            "intervals": "Gaussian 80% and 95% bands (ARIMA only).", "fan": "Residual bootstrap, seeded, 2000 paths.",
        }
        return out

    def _decompose_view(self, level: pd.Series, series: pd.Series, params: dict[str, Any], meta: dict[str, Any], warnings: list[str]) -> dict[str, Any]:
        period = _truthy_int(params.get("period", params.get("season", 5)), 5, 2, 60)
        method = str(params.get("anomaly_method", "residual_mad") or "residual_mad").strip().lower()
        thr_raw = params.get("anomaly_threshold")
        threshold = None
        if thr_raw not in (None, ""):
            try:
                threshold = float(thr_raw)
            except (TypeError, ValueError):
                return {"status": "input_error", "view": "decompose", "reason": "anomaly_threshold must be a number."}
        decomp = str(params.get("decompose_method", "stl") or "stl").strip().lower()
        if decomp not in DECOMPOSE_METHODS:
            return {"status": "input_error", "view": "decompose",
                    "reason": f"decompose_method must be one of {', '.join(DECOMPOSE_METHODS)}."}
        y = series.to_numpy(dtype=float)
        if meta["target"] == "return":
            return {"status": "input_error", "view": "decompose", "reason": "decomposition needs target=level."}
        try:
            if decomp == "stl":
                dec = fx.stl_decompose(y, period)
                method_label = (
                    "STL seasonal-trend decomposition by LOESS (numpy): seasonal window "
                    f"{dec['windows']['seasonal']}, robust bisquare iterations; the seasonal "
                    "component is centred to sum to zero over one period."
                )
            else:
                dec = fx.classical_decompose(y, period)
                method_label = "Classical additive decomposition: centred moving average trend and mean seasonal index. Not STL."
        except ValueError as exc:
            return {"status": "insufficient_history", "view": "decompose", "reason": str(exc)}
        idx = series.index
        resid = dec["resid"]
        if method == "residual_mad":
            basis = resid
            basis_name = "residual"
        else:
            rets = pd.Series(y).pct_change().to_numpy()
            basis = rets
            basis_name = "simple_return"
        try:
            an = fx.detect_anomalies(basis, method=method, threshold=threshold)
        except ValueError as exc:
            return {"status": "insufficient_history", "view": "decompose", "reason": str(exc)}
        flagged = []
        for i in np.where(an["flags"])[0]:
            flagged.append({"date": idx[i].date().isoformat(), "value": float(y[i]),
                            "score": None if not np.isfinite(an["scores"][i]) else float(an["scores"][i])})
        return {
            "status": "ok", "view": "decompose", "series": meta,
            "period": period,
            "decomposition": decomp,
            "dates": [d.date().isoformat() for d in idx],
            "observed": _nan_list(y),
            "trend": _nan_list(dec["trend"]),
            "seasonal": _nan_list(dec["seasonal"]),
            "resid": _nan_list(resid),
            "seasonal_index": _nan_list(dec["seasonal_index"]),
            "anomalies": {"method": method, "basis": basis_name, "threshold": an["threshold"], "count": an["count"],
                          "flags": flagged[-200:]},
            "method": method_label,
            "caption": "Anomaly flags are statistical outliers, not trading signals.",
            "assumptions": {"period": period, "anomaly_method": method, "decompose_method": decomp},
        }

    def _tests_view(self, series: pd.Series, params: dict[str, Any], meta: dict[str, Any], warnings: list[str],
                    instrument: Instrument | None, other: pd.Series | None = None) -> dict[str, Any]:
        y = series.to_numpy(dtype=float)
        out: dict[str, Any] = {"status": "ok", "view": "tests", "series": meta, "tests": {}}
        try:
            out["tests"]["stationarity"] = fx.stationarity_verdict(y)
        except ValueError as exc:
            out["tests"]["stationarity"] = {"error": str(exc)}
        rec = fx.recommended_differencing(y, max_d=2)
        out["tests"]["recommended_d"] = rec
        d_use = rec["d"] if rec["d"] is not None else 0
        stat = y.copy()
        for _ in range(d_use):
            stat = np.diff(stat)
        try:
            cor = fx.acf_pacf(stat, nlags=20)
            order = fx.suggested_order(cor["acf"], cor["pacf"], cor["acf_band"], pacf_band=cor["band"])
            out["tests"]["correlogram"] = {"acf": _nan_list(cor["acf"]), "pacf": _nan_list(cor["pacf"]),
                                           "band": cor["band"], "acf_band": _nan_list(cor["acf_band"]),
                                           "band_note": "ACF: Bartlett standard error per lag; PACF: white-noise bound 1.96/sqrt(n).",
                                           "n": cor["n"], "on_differenced_order": d_use,
                                           "suggested_order": order, "order_note": "Heuristic (p, q) from the significance band; not a model selection."}
        except ValueError as exc:
            out["tests"]["correlogram"] = {"error": str(exc)}
        try:
            out["tests"]["ljung_box"] = fx.ljung_box(stat, lags=10)
        except ValueError as exc:
            out["tests"]["ljung_box"] = {"error": str(exc)}
        rets = pd.Series(y).pct_change().dropna().to_numpy()
        try:
            out["tests"]["jarque_bera"] = fx.jarque_bera(rets)
        except ValueError as exc:
            out["tests"]["jarque_bera"] = {"error": str(exc)}
        # Sample for the return histogram. Its percentile markers are computed on this same
        # capped sample (the moments above use the full history), so the markers match the bars.
        sample = np.asarray(rets[-_RETURN_SAMPLE_MAX:], dtype=float)
        out["tests"]["return_sample"] = _nan_list(sample)
        out["tests"]["return_sample_n"] = int(sample.size)
        out["tests"]["return_sample_percentiles"] = (
            {f"p{k}": float(np.percentile(sample, k)) for k in (5, 25, 75, 95)} if sample.size >= 8 else None
        )
        try:
            out["tests"]["moments"] = fx.return_moments(rets)
            out["tests"]["distribution"] = fx.distribution_fits(rets)
        except ValueError as exc:
            out["tests"]["distribution"] = {"error": str(exc)}
        out["tests"]["granger"] = self._granger(series, other, meta, params)
        out["assumptions"] = {"tests_on": "returns for moments and fits; stationarity on the level or returns as selected",
                              "returns": "simple daily close-to-close returns"}
        return out

    @staticmethod
    def _granger(series: pd.Series, other: pd.Series | None, meta: dict[str, Any], params: dict[str, Any]) -> dict[str, Any]:
        if other is None:
            return {"status": "not_requested",
                    "reason": "Set granger_with to a second symbol to test whether its returns help predict this series."}
        lag = _truthy_int(params.get("granger_lag", 2), 2, 1, 10)
        rets_self = series.pct_change() if meta["target"] == "level" else series
        rets_other = other.pct_change()
        joined = pd.concat([rets_self.rename("y"), rets_other.rename("x")], axis=1, join="inner").dropna()
        if len(joined) < 30:
            return {"status": "insufficient_history", "reason": f"only {len(joined)} overlapping return dates."}
        try:
            res = fx.granger_causality(joined["y"].to_numpy(), joined["x"].to_numpy(), lag=lag)
        except ValueError as exc:
            return {"status": "insufficient_history", "reason": str(exc)}
        cause = str(params.get("granger_with") or "").strip().upper()
        return {"status": "ok", "cause": cause, "effect": meta["label"], **res}

    # ------------------------------------------------------------------ risk
    def _risk_payload(self, instrument: Instrument | None, label: str, level: pd.Series, params: dict[str, Any],
                      sources: list[str], warnings: list[str], *, scope: str, extra: dict[str, Any] | None = None) -> FunctionResult:
        confidence = self._confidence(params)
        if confidence is None:
            return self._envelope(instrument, {"status": "input_error", "view": "risk", "reason": "confidence must be 0.95 or 0.99."}, sources, warnings)
        # Risk horizon only: the forecast-steps "horizon" param is never read here.
        horizon = _truthy_int(params.get("horizon_days", 1), 1, 1, 20)
        n_sims = _truthy_int(params.get("n_sims", 20000), 20000, 1000, 100000)
        seed = _truthy_int(params.get("seed", 42), 42, 0, 2**31 - 1)
        rets = level.pct_change().dropna()
        meta = {"label": label, "scope": scope, "n": int(len(rets)), "window": int(len(level)),
                "first_date": level.index[0].date().isoformat(), "last_date": level.index[-1].date().isoformat(),
                "as_of": level.index[-1].date().isoformat(), "source": SOURCE_YF}
        try:
            var = fx.var_four_ways(rets.to_numpy(), confidence=confidence, horizon=horizon, n_sims=n_sims, seed=seed)
        except ValueError as exc:
            return self._envelope(instrument, {"status": "insufficient_history", "view": "risk", "series": meta, "reason": str(exc)}, sources, warnings)
        windows = fx.window_returns(level.to_numpy(), level.index)
        data: dict[str, Any] = {
            "status": "ok", "view": "risk", "series": meta, "var": var,
            "windows": windows,
            "moments": fx.return_moments(rets.to_numpy()) if len(rets) >= 8 else None,
            "assumptions": {"confidence": confidence, "horizon_days": horizon, "monte_carlo": "Seeded Student-t innovations matched to sample moments.",
                            "windows": "Realised returns over dated windows; a window with no close near its edges is reported as no_history."},
        }
        if extra:
            data.update(extra)
        return self._envelope(instrument, data, sources, warnings)

    async def _risk_portfolio(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        warnings: list[str] = []
        sources: list[str] = []
        try:
            from showme.engine.portfolio.state import PortfolioState
            pf = PortfolioState()
            pf.import_legacy_crypto()
            eligible = [p for p in pf.positions if p.instrument.asset_class.value not in ("MACRO", "BOND")]
        except Exception as exc:
            return self._envelope(None, {"status": "provider_unavailable", "view": "risk", "reason": f"portfolio unavailable: {exc}"}, sources, warnings)
        if not eligible:
            return self._envelope(None, {"status": "empty", "view": "risk", "reason": "no eligible portfolio positions"}, sources, warnings)
        eligible = sorted(eligible, key=lambda p: abs(float(p.quantity or 0) * float(p.avg_cost or 0)), reverse=True)
        book = eligible[:MAX_PORTFOLIO_POSITIONS]
        if len(eligible) > len(book):
            warnings.append(f"Portfolio VaR covers the {len(book)} largest of {len(eligible)} positions.")
        if not self.deps.yfinance:
            return self._envelope(None, {"status": "provider_unavailable", "view": "risk",
                                         "reason": "yfinance adapter not configured; portfolio history cannot be loaded."}, sources, warnings)
        timeout = max(1.0, min(float(params.get("yfinance_timeout", 6)), 10.0))

        async def _fetch(p: Any) -> tuple[str, pd.Series, float]:
            try:
                df = await asyncio.wait_for(self.deps.yfinance.fetch(DataRequest(
                    kind=DataKind.OHLCV, instrument=p.instrument, start=HISTORY_START, interval="1d",
                    extra={"timeout": timeout})), timeout=timeout + 1)
                return p.instrument.symbol, _close_series(df), float(p.quantity or 0)
            except Exception:
                return p.instrument.symbol, pd.Series(dtype=float), float(p.quantity or 0)

        results = await asyncio.gather(*(_fetch(p) for p in book))
        sources.append("yfinance")
        closes = {sym: s for sym, s, _ in results if not s.empty}
        qty = {sym: q for sym, _, q in results}
        missing = [sym for sym, s, _ in results if s.empty]
        if missing:
            warnings.append("No price history for " + ", ".join(missing) + "; they are excluded from VaR, not zero-filled.")
        if not closes:
            return self._envelope(None, {"status": "provider_unavailable", "view": "risk",
                                         "reason": "no position has price history"}, sources, warnings)
        frame = pd.DataFrame(closes).sort_index()
        last_close = frame.ffill().iloc[-1]
        values = {sym: float(qty[sym] * last_close[sym]) for sym in closes if np.isfinite(last_close[sym])}
        total_abs = sum(abs(v) for v in values.values())
        if total_abs <= 0:
            return self._envelope(None, {"status": "empty", "view": "risk", "reason": "position market values are zero"}, sources, warnings)
        weights = pd.Series({sym: v / total_abs for sym, v in values.items()})
        rets = frame[list(weights.index)].pct_change().dropna(how="any")
        if rets.empty:
            return self._envelope(None, {"status": "insufficient_history", "view": "risk",
                                         "reason": "no overlapping return dates across positions"}, sources, warnings)
        port = pd.Series(rets.to_numpy() @ weights.to_numpy(), index=rets.index)
        level = (1.0 + port).cumprod() * 100.0
        level = pd.concat([pd.Series([100.0], index=[rets.index[0] - pd.Timedelta(days=1)]), level])
        positions = [{"symbol": sym, "value": values[sym], "weight": float(weights[sym])} for sym in weights.index]
        return self._risk_payload(None, "portfolio", level, params, sources, warnings, scope="portfolio",
                                  extra={"positions": positions, "series_basis": "portfolio index rebuilt from current holdings (100 at start); returns are shares of gross market value"})

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def _confidence(params: dict[str, Any]) -> float | None:
        raw = params.get("confidence", params.get("confidence_level", 0.99))
        try:
            value = float(raw)
        except (TypeError, ValueError):
            return None
        if value > 1.0:
            value = value / 100.0
        return value if value in (0.95, 0.99) else None

    def _envelope(self, instrument: Instrument | None, data: dict[str, Any], sources: list[str], warnings: list[str]) -> FunctionResult:
        status = data.get("status", "ok")
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources,
            warnings=list(warnings),
            metadata={"live": status == "ok", "data_mode": "live_yfinance" if status == "ok" else status},
        )
