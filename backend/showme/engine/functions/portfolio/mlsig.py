"""MLSIG — ML-based next-day direction classifier."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.quantlab.labels import LabelError
from showme.engine.services.ml_signals import LABEL_TYPES, fit_predict, make_features

# Labels the handler builds. regression_return and ternary_signal are still declared but not built.
IMPLEMENTED_LABELS: tuple[str, ...] = LABEL_TYPES


MIN_LOOKBACK_DAYS = 365 * 3


@FunctionRegistry.register
class MLSIGFunction(BaseFunction):
    code = "MLSIG"
    name = "ML Signal Classifier"
    asset_classes = (
        AssetClass.EQUITY,
        AssetClass.CRYPTO,
        AssetClass.ETF,
        AssetClass.FX,
        AssetClass.COMMODITY,
        AssetClass.INDEX,
    )
    category = "portfolio"
    description = "Train a classifier on technical features → predict next N-day direction."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            instrument = Instrument(
                symbol=str(params.get("symbol") or "BTCUSDT"),
                asset_class=AssetClass(str(params.get("asset_class") or "CRYPTO").upper()),
            )
        requested_days = int(params.get("days", 365 * 5))
        # Walk-forward folds need roughly a thousand labelled rows. The routed defaults send
        # a one-year lookback, which yields about 230 rows and an input error, so the lookback is
        # raised to the minimum and the change is reported in the warnings.
        days = max(requested_days, MIN_LOOKBACK_DAYS)
        horizon = _label_horizon(params)
        live = _requested_live(params)
        if not live:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_no_measured_result(
                    instrument.symbol,
                    instrument.asset_class.value,
                    days,
                    horizon,
                    status="needs_input",
                    reason="No live model run was requested, so no measured accuracy, Sharpe or signal exists yet.",
                    next_actions=["Pass live_ml=true to train the classifier on live OHLCV."],
                ),
                sources=[],
                metadata={"days": days, "horizon": horizon, "rows": 0, "live": False, "fallback": False},
            )
        interval = params.get("interval", "1d")
        try:
            if not self.deps.yfinance:
                raise RuntimeError("no yfinance")
            df = await asyncio.wait_for(
                self.deps.yfinance.fetch(DataRequest(
                    kind=DataKind.OHLCV, instrument=instrument,
                    start=datetime.now(timezone.utc) - timedelta(days=days),
                    interval=interval,
                )),
                timeout=float(params.get("quote_timeout", 8)),
            )
            sources = ["yfinance"]
        except Exception:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_no_measured_result(
                    instrument.symbol,
                    instrument.asset_class.value,
                    days,
                    horizon,
                    status="provider_unavailable",
                    reason="Live OHLCV provider unavailable; no model was trained, so no metrics are reported.",
                    next_actions=["Retry when the OHLCV provider is reachable, or choose a symbol it covers."],
                ),
                sources=[],
                metadata={"days": days, "horizon": horizon, "rows": 0, "live": False, "fallback": True},
            )
        if df.empty or len(df) < 200:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_no_measured_result(
                    instrument.symbol,
                    instrument.asset_class.value,
                    days,
                    horizon,
                    status="empty",
                    reason=f"Need at least 200 OHLCV rows; provider returned {len(df)}.",
                    next_actions=["Increase Range, choose a liquid symbol, or retry the live provider."],
                ),
                sources=["yfinance"],
                metadata={"days": days, "horizon": horizon, "rows": int(len(df)), "live": False, "fallback": True},
            )
        label_type = _label_type(params)
        label_opts = _label_options(params)
        if label_type not in IMPLEMENTED_LABELS:
            label_type = "binary_updown"
        try:
            features = make_features(
                df, horizon=horizon, label_type=label_type,
                label_threshold=label_opts["label_threshold"], label_k_sigma=label_opts["label_k_sigma"],
            )
        except LabelError as exc:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_no_measured_result(
                    instrument.symbol,
                    instrument.asset_class.value,
                    days,
                    horizon,
                    status="input_error",
                    reason=f"The {label_type} label could not be built: {exc}.",
                    next_actions=["Change the label horizon or threshold, or choose a longer history."],
                ),
                sources=sources,
                metadata={"days": days, "horizon": horizon, "rows": int(len(df)), "live": live, "fallback": False},
            )
        label_info = features.attrs.get("label", {})
        # Purge length comes from the label generator (its horizon), not from the input alone.
        purge = int(label_info.get("purge_bars", horizon))
        labelled_rows = int(features["target"].notna().sum())
        report = fit_predict(features, **_fit_options(params, purge))
        report["label"] = label_info
        report = _enrich_report(
            report,
            symbol=instrument.symbol,
            asset_class=instrument.asset_class.value,
            days=days,
            horizon=horizon,
            source_mode="live_yfinance",
            samples=labelled_rows,
        )
        balance = report.get("class_balance") if isinstance(report.get("class_balance"), dict) else {}
        warnings = list(report.get("warnings") or [])
        if balance.get("warning"):
            warnings.append(balance["warning"])
        if days != requested_days:
            warnings.append(
                f"Lookback raised from {requested_days} to {days} calendar days: the walk-forward "
                "folds need about a thousand labelled rows."
            )
        report["warnings"] = warnings
        report["ignored_options"] = _ignored_options(params, report, interval)
        report["bar_size"] = str(interval)
        return FunctionResult(
            code=self.code, instrument=instrument,
            data=report, sources=sources,
            metadata={"days": days, "horizon": horizon, "rows": labelled_rows, "live": live},
        )


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def _present(value: Any) -> bool:
    return value is not None and value != "" and value != []


def _requested_live(params: dict[str, Any]) -> bool:
    """The first live flag the caller actually sent wins, explicit false included.

    The routed agent defaults inject ``live=True``; an explicit ``live_ml=false``
    from the pane must not be overridden by that default.
    """
    for key in ("live_ml", "live_returns", "live"):
        value = params.get(key)
        if _present(value):
            return _truthy(value)
    return False


def _number(params: dict[str, Any], key: str, default: float) -> float:
    raw = params.get(key)
    if not _present(raw):
        return default
    try:
        return float(raw)
    except (TypeError, ValueError):
        return default


def _fit_options(params: dict[str, Any], horizon: int) -> dict[str, Any]:
    """Seed inputs mapped onto fit_predict. Every declared model input is read here."""
    rule = params.get("selection_rule")
    search_mode = params.get("search_mode")
    return {
        "model_family": str(params.get("model_family") or "auto").strip(),
        "horizon": horizon,
        "train_pct": _number(params, "train_pct", 0.7),
        "folds": int(_number(params, "folds", 4)),
        "selection_rule": str(rule).strip() if _present(rule) else "oos_logloss",
        "ensemble_k": int(_number(params, "ensemble_k", 3)),
        "tune": _truthy(params.get("tune")),
        "search_mode": str(search_mode).strip() if _present(search_mode) else "grid",
        "n_samples": int(_number(params, "n_samples", 8)),
    }


def _label_type(params: dict[str, Any]) -> str:
    """The requested label type; blank means the sign-of-forward-return label."""
    raw = params.get("label_type")
    if not _present(raw):
        return "binary_updown"
    return str(raw).strip().lower()


def _label_options(params: dict[str, Any]) -> dict[str, Any]:
    """Label-generator inputs: fixed-horizon threshold (a fraction of price) and band width in sigma."""
    return {
        "label_threshold": max(0.0, _number(params, "label_threshold", 0.0)),
        "label_k_sigma": max(0.1, _number(params, "label_k_sigma", 2.0)),
    }


def _label_horizon(params: dict[str, Any]) -> int:
    """Label horizon in bars: the seed's ``label_horizon`` input, else legacy ``horizon``.

    Clamped to the declared 1..60 range; an unparseable value falls back to 1.
    """
    raw = params.get("label_horizon")
    if not _present(raw):
        raw = params.get("horizon", 1)
    try:
        value = int(float(raw))
    except (TypeError, ValueError):
        value = 1
    return max(1, min(60, value))


def _ignored_options(params: dict[str, Any], report: dict[str, Any], interval: Any) -> list[dict[str, Any]]:
    """Declared inputs the caller sent that the run did not honour, with what ran instead.

    A specific model_family that could not run falls back to the zoo selection; a
    lightgbm or xgboost request falls through the gradient-boosting chain. Only the
    sign-of-return label and a fixed built-in feature set are implemented.
    """
    rows: list[dict[str, Any]] = []
    backend = report.get("backend")
    family = params.get("model_family")
    family_text = str(family).strip().lower() if _present(family) else ""
    requested = report.get("requested_model") if isinstance(report.get("requested_model"), dict) else None
    if requested is not None and not requested.get("ran"):
        rows.append({
            "option": "model_family",
            "requested": family_text,
            "used": backend,
            "reason": f"{requested.get('reason') or 'The requested model could not run'}; "
                      "the model selection over the built-in zoo ran instead.",
        })
    elif family_text in ("lightgbm", "xgboost") and requested is not None and requested.get("backend") != family_text:
        rows.append({
            "option": "model_family",
            "requested": family_text,
            "used": requested.get("backend"),
            "reason": f"{family_text} is not installed; the next gradient-boosting backend in the chain ran.",
        })
    label_type = params.get("label_type")
    requested_label = _label_type(params)
    if requested_label not in IMPLEMENTED_LABELS:
        rows.append({
            "option": "label_type",
            "requested": requested_label,
            "used": "binary_updown",
            "reason": f"The {requested_label} label is not built; the sign-of-forward-return label ran instead.",
        })
    if _present(params.get("feature_set")):
        rows.append({
            "option": "feature_set",
            "requested": params.get("feature_set"),
            "used": "fixed built-in feature set",
            "reason": "Per-run feature selection is not implemented; the built-in feature set was used.",
        })
    frequency = params.get("frequency")
    if _present(frequency) and str(frequency).strip() != str(interval):
        rows.append({
            "option": "frequency",
            "requested": str(frequency).strip(),
            "used": str(interval),
            "reason": "The bar size used is the interval input.",
        })
    return rows


def _feature_rows(feature_importance: dict[str, Any]) -> list[dict[str, Any]]:
    meanings = {
        "ret_1": "One-day return momentum.",
        "ret_3": "Three-day return momentum.",
        "ret_5": "Five-day return momentum.",
        "ret_10": "Ten-day return momentum.",
        "ret_20": "Twenty-day return momentum.",
        "rsi_14": "14-period relative strength index.",
        "macd_line": "MACD fast minus slow moving average.",
        "macd_signal": "MACD signal line.",
        "macd_hist": "MACD histogram.",
        "atr_14": "14-period average true range.",
        "bb_pct": "Bollinger band percent position.",
        "vol_z": "Volume z-score versus its recent average.",
        "volume_z": "Volume z-score versus its recent average.",
        "asset_class_bias": "Reference-model asset-class prior.",
    }
    rows: list[dict[str, Any]] = []
    for feature, value in sorted(feature_importance.items(), key=lambda item: -float(item[1] or 0)):
        rows.append({
            "feature": feature,
            "importance": float(value or 0),
            "meaning": meanings.get(feature, "Model feature contribution."),
        })
    return rows


def _enrich_report(
    report: dict[str, Any],
    *,
    symbol: str,
    asset_class: str,
    days: int,
    horizon: int,
    source_mode: str,
    samples: int,
    reason: str | None = None,
    status: str | None = None,
) -> dict[str, Any]:
    feature_importance = report.get("feature_importance") if isinstance(report.get("feature_importance"), dict) else {}
    rows = _feature_rows(feature_importance)
    accuracy = report.get("test_accuracy")
    sharpe = report.get("strategy_sharpe")
    # The signal comes only from a live latest-bar prediction (fit_predict);
    # test accuracy is reported separately and never sets the label.
    signal = report.get("signal")
    status = status or ("ok" if source_mode.startswith("live") else "needs_input")
    if report.get("error"):
        status = "input_error"
        signal = None
        reason = reason or str(report["error"])
    enriched = {
        "status": status,
        **report,
        "signal": signal,
        "symbol": symbol,
        "asset_class": asset_class,
        "horizon_days": horizon,
        "lookback_days": days,
        "samples": samples,
        "source_mode": source_mode,
        "rows": rows,
        "summary": {
            "test_accuracy": accuracy,
            "test_baseline_always_long_accuracy": report.get("test_baseline_always_long_accuracy"),
            "test_accuracy_ci95": report.get("test_accuracy_ci95"),
            "scored_samples": report.get("scored_samples", 0),
            "test_samples": report.get("test_samples", 0),
            "strategy_sharpe": sharpe,
            "signal": signal,
            "backend": report.get("backend"),
            "selected_model": report.get("selected_model"),
            "noise_warning": report.get("noise_warning"),
            "source_mode": source_mode,
        },
        "methodology": (
            "Classifier target = sign of the forward N-bar close return. Features include lagged returns, RSI, MACD, ATR, "
            "Bollinger percent, volume z-score, and day-of-week where available. Validation is purged walk-forward: an "
            "initial training block (train_pct), then expanding out-of-sample test blocks; the last label-horizon rows before "
            "each block are purged. Each zoo model (logistic, ridge, lasso, kNN, and random forest or gradient boosting when "
            "installed) is scored on the same blocks. The selection rule picks the winner (or the top-k average for ensemble), "
            "and every candidate is listed with train and OOS numbers."
        ),
        "field_dictionary": {
            "test_accuracy": "Share of non-zero test labels where predicted direction matched realized direction.",
            "strategy_sharpe": (
                "Annualized Sharpe of out-of-sample model positions (test split only) times the realised "
                "next-bar return. In-sample fitted values are never used."
            ),
            "importance": "Relative contribution reported by the selected model backend (|coefficient| for linear models).",
            "candidates": (
                "Every model that was considered. status ok rows carry train_logloss (mean over walk-forward training "
                "blocks) and OOS metrics; not_run rows carry the reason. The selected row and the ensemble row are marked."
            ),
            "noise_warning": (
                "Set when the best single model is within one standard error of another model on the paired OOS "
                "per-row score. Treat the ranking as unreliable in that case."
            ),
            "latest_prediction": (
                "Direction (up / down / flat) the model predicts for the most recent bar. Null when no live "
                "prediction was made."
            ),
            "signal": (
                "long_bias when the latest prediction is up, short_bias when down, neutral when flat. Null "
                "unless a live latest-bar prediction exists; test accuracy never sets it."
            ),
            "horizon_days": "Forward return horizon used to build the target label.",
            "scored_samples": "Test rows with a non-zero label; accuracy is computed over these.",
            "test_baseline_always_long_accuracy": (
                "Accuracy of always predicting up on the same scored test rows (the share of up labels). "
                "Compare test_accuracy against it."
            ),
            "test_accuracy_ci95": (
                "95% Wilson score interval for test_accuracy over scored_samples. With a small test set "
                "the interval is wide."
            ),
        },
    }
    if reason:
        enriched["reason"] = reason
        enriched["next_actions"] = ["Increase Range, choose a liquid symbol, or retry the live provider."]
    return enriched


def _no_measured_result(
    symbol: str,
    asset_class: str,
    days: int,
    horizon: int,
    *,
    status: str,
    reason: str,
    next_actions: list[str],
) -> dict[str, Any]:
    """Explicit missing-data state: every measured field is null and nothing is invented.

    There is deliberately no per-asset-class reference profile. A fabricated
    accuracy, Sharpe, feature importance or signal would read as a measurement.
    """
    report = {
        "backend": None,
        "test_accuracy": None,
        "test_samples": 0,
        "scored_samples": 0,
        "test_baseline_always_long_accuracy": None,
        "test_accuracy_ci95": None,
        "feature_importance": {},
        "strategy_sharpe": None,
        "latest_prediction": None,
        "latest_prediction_value": None,
        "latest_bar": None,
        "signal": None,
        "labelled_samples": 0,
        "coverage": {"symbol": symbol, "asset_class": asset_class, "mode": "unavailable"},
    }
    enriched = _enrich_report(
        report,
        symbol=symbol,
        asset_class=asset_class,
        days=days,
        horizon=horizon,
        source_mode="unavailable",
        samples=0,
        reason=reason,
        status=status,
    )
    enriched["next_actions"] = list(next_actions)
    return enriched
