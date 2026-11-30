"""PORT_OPT — Markowitz portfolio optimizer (multiple solver modes)."""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio.return_series import align_return_series, close_to_daily_returns
from showme.engine.functions.portfolio.rpar import estimate_covariance
from showme.engine.services import optimizer_methods as om
from showme.engine.services.optimizer import (
    efficient_frontier, max_sharpe, min_volatility, risk_parity,
)


_DEFAULT_DAYS = 365 * 3
_MODES = frozenset({
    "frontier", "all", "max_sharpe", "min_vol", "risk_parity",
    "hrp", "inverse_vol", "max_diversification", "equal_weight", "cvar",
    "min_tracking_error", "methods",
})
# Methods added on top of the Markowitz family. ``methods`` runs all of them.
_COV_METHOD_SECTIONS = (
    "hrp", "inverse_vol", "max_diversification", "equal_weight", "min_tracking_error",
)
_METHODS_SECTIONS = (*_COV_METHOD_SECTIONS, "cvar")
# The covariance estimator (risk_model) is applied only where a covariance matrix drives the result.
_LEDOIT_MODES = frozenset({*_COV_METHOD_SECTIONS, "methods"})
_SECTION_ORDER = (
    "max_sharpe", "min_volatility", "risk_parity",
    "hrp", "inverse_vol", "max_diversification", "equal_weight", "min_tracking_error", "cvar",
)
_NEW_MODES_SET = frozenset({
    "hrp", "inverse_vol", "max_diversification", "equal_weight", "cvar", "min_tracking_error", "methods",
})
# Shrinkage and weighting estimators the covariance-driven methods apply.
_ESTIMATOR_MODELS = frozenset({"ledoit_wolf", "exp_cov"})
_DEFAULT_BENCHMARK = "SPY"
_BACKTEST_SECTIONS = _SECTION_ORDER
# Manifest objective -> solver mode. Other manifest objectives are not solved here.
_OBJECTIVE_MODES = {"max_sharpe": "max_sharpe", "min_volatility": "min_vol"}
# Manifest window labels -> calendar days.
_WINDOW_DAYS = {"90d": 90, "180d": 180, "1y": 365, "2y": 730, "5y": 1825}
# Declared manifest choices this optimizer really applies. Anything else is
# reported in ``unapplied_inputs`` instead of being silently ignored.
_APPLIED_RISK_MODELS = frozenset({"sample_cov"})
_APPLIED_RETURN_MODELS = frozenset({"mean_historical"})
_APPLIED_FREQUENCIES = frozenset({"1d"})


@FunctionRegistry.register
class PortOptFunction(BaseFunction):
    code = "PORT_OPT"
    name = "Portfolio Optimizer"
    category = "portfolio"
    description = "Markowitz min-vol / max-Sharpe / risk-parity / efficient frontier."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # Fix A7-C3: GET ?symbols=AAPL,MSFT,NVDA arrives as a string and used
        # to iterate character-by-character into ["A","P","S"]. Mirror the
        # guard BLAK/RPAR already implement.
        symbols = params.get("symbols") or params.get("universe") or [
            "SPY", "QQQ", "IWM", "TLT", "GLD", "EFA", "EEM", "VNQ", "DBC",
        ]
        if isinstance(symbols, str):
            symbols = [s.strip() for s in symbols.split(",") if s.strip()]
        allow_short = bool(params.get("allow_short", False))
        live = _truthy(params.get("live_optimization") or params.get("live_returns") or params.get("live"))
        unapplied: list[str] = []

        # --- mode / objective -------------------------------------------------
        objective = params.get("objective")
        if params.get("mode"):
            mode = str(params["mode"]).lower()
            if objective is not None:
                unapplied.append("objective")
        elif objective is not None:
            objective_key = str(objective).lower()
            if objective_key not in _OBJECTIVE_MODES:
                return _input_error(
                    f"objective {objective!r} is not solved by PORT_OPT. "
                    f"Supported: {', '.join(sorted(_OBJECTIVE_MODES))}.",
                    next_actions=["Choose max_sharpe or min_volatility, or omit objective to get the frontier."],
                )
            mode = _OBJECTIVE_MODES[objective_key]
        else:
            mode = "frontier"
        if mode not in _MODES:
            return _input_error(
                f"mode {mode!r} is not supported. Supported: {', '.join(sorted(_MODES))}.",
                next_actions=["Pass mode as frontier, all, max_sharpe, min_vol or risk_parity."],
            )

        # --- lookback / rates / frontier size --------------------------------
        if params.get("days") is not None:
            days = int(params["days"])
            if params.get("window") is not None:
                # days wins over the window label; say so instead of silently
                # choosing one lookback.
                unapplied.append("window")
        elif params.get("window") is not None:
            window_key = str(params["window"]).strip().lower()
            if window_key not in _WINDOW_DAYS:
                return _input_error(
                    f"window {params['window']!r} is not supported. Supported: {', '.join(_WINDOW_DAYS)}.",
                    next_actions=["Pass window as one of 90d, 180d, 1Y, 2Y, 5Y, or pass days."],
                )
            days = _WINDOW_DAYS[window_key]
        else:
            days = _DEFAULT_DAYS
        rate_key = "risk_free" if params.get("risk_free") is not None else "risk_free_rate"
        rf = float(params.get(rate_key, 0.04))
        points = max(10, min(200, int(params.get("frontier_points", 40))))
        if params.get("frontier_points") is not None and mode not in ("frontier", "all"):
            # The frontier size only matters when a frontier is computed.
            unapplied.append("frontier_points")
        if params.get("provider_mode") is not None:
            # Declared in the manifest, but the handler always uses yfinance daily
            # closes and does not switch data modes.
            unapplied.append("provider_mode")

        risk_model = str(params.get("risk_model") or "sample_cov").lower()
        estimator_applies = risk_model in _ESTIMATOR_MODELS and mode in _LEDOIT_MODES
        if risk_model not in _APPLIED_RISK_MODELS and not estimator_applies:
            unapplied.append("risk_model")
        try:
            cvar_alpha = float(params.get("cvar_alpha", 0.05))
        except (TypeError, ValueError):
            return _input_error("cvar_alpha must be a number.",
                                next_actions=["Pass cvar_alpha between 0.01 and 0.25, e.g. 0.05."])
        if not 0.0 < cvar_alpha < 0.5:
            return _input_error(f"cvar_alpha {cvar_alpha} must be in (0, 0.5).",
                                next_actions=["Pass cvar_alpha between 0.01 and 0.25, e.g. 0.05."])
        # Exponential decay of the scenarios, half-life in trading days. 0 or empty = off.
        decay_half_life: float | None = None
        raw_decay = params.get("decay_half_life")
        if raw_decay not in (None, ""):
            try:
                decay_value = float(raw_decay)
            except (TypeError, ValueError):
                return _input_error("decay_half_life must be a number of trading days.",
                                    next_actions=["Pass decay_half_life as a positive number such as 126, or 0 to turn decay off."])
            if decay_value != 0.0:
                if not (math.isfinite(decay_value) and decay_value > 0):
                    return _input_error(f"decay_half_life {decay_value} must be a positive number of trading days.",
                                        next_actions=["Pass decay_half_life as a positive number such as 126, or 0 to turn decay off."])
                decay_half_life = decay_value
        return_model = str(params.get("return_model") or "mean_historical").lower()
        if return_model not in _APPLIED_RETURN_MODELS:
            unapplied.append("return_model")
        frequency = str(params.get("frequency") or "1d").lower()
        if frequency not in _APPLIED_FREQUENCIES:
            unapplied.append("frequency")
        max_weight, constraints_unapplied, constraint_error = _parse_constraints(params.get("constraints"))
        if constraint_error is not None:
            return _input_error(
                constraint_error,
                next_actions=['Pass constraints as {"max_weight": 0.2} with a value in (0, 1].'],
            )
        if max_weight is not None and allow_short:
            # Caps are a long-only feature; the closed-form short solutions ignore them.
            max_weight = None
            constraints_unapplied = True
        if constraints_unapplied:
            unapplied.append("constraints")

        # --- live returns -----------------------------------------------------
        last_prices: dict[str, float] = {}

        async def _ret(s: str) -> tuple[str, pd.Series]:
            try:
                if not self.deps.yfinance:
                    raise RuntimeError("no yfinance")
                inst = await self.deps.symbol_registry.resolve(s) if self.deps.symbol_registry else None
                if not inst:
                    inst = Instrument(symbol=s, asset_class=AssetClass.EQUITY)
                df = await asyncio.wait_for(
                    self.deps.yfinance.fetch(DataRequest(
                        kind=DataKind.OHLCV, instrument=inst,
                        start=datetime.now(timezone.utc) - timedelta(days=days),
                        interval="1d",
                    )),
                    timeout=float(params.get("quote_timeout", 8)),
                )
                if df is not None and not df.empty and "close" in df:
                    latest = pd.to_numeric(df["close"], errors="coerce").dropna()
                    if not latest.empty:
                        last_prices[s] = float(latest.iloc[-1])
                return s, close_to_daily_returns(df)
            except Exception:
                return s, pd.Series(dtype=float)
        dropped: list[str] = []
        if live and self.deps.yfinance:
            results = await asyncio.gather(*(_ret(s) for s in symbols))
            dropped = [s for s, series in results if series.empty]
            # Audit Q3 #7: pairwise for mean-variance optimization too —
            # mixed equity+crypto universes were losing 70% of rows.
            rets = align_return_series(results, policy="pairwise")
        else:
            rets = pd.DataFrame()
        warnings: list[str] = []
        if rets.empty or len(rets.columns) < 2:
            # No usable live returns. Synthetic template returns never stand in for
            # them (data policy), with LIVE off or on: no weights are computed.
            no_weights_meta = {"mode": mode, "days": days, "days_basis": "calendar_days",
                               "risk_free": rf, "allow_short": allow_short,
                               "live": False, "fallback": False}
            if not live:
                return FunctionResult(
                    code=self.code, instrument=None,
                    data={
                        "status": "needs_input",
                        "reason": (
                            "PORT_OPT optimises on live yfinance daily returns, and LIVE is off, "
                            "so no weights were computed."
                        ),
                        # The requested universe (not returns-backed): nothing was optimised.
                        "symbols": list(symbols),
                        "dropped_symbols": [],
                        "unapplied_inputs": unapplied,
                        "next_actions": [
                            "Turn LIVE on to optimise on yfinance daily closes for the universe.",
                        ],
                    },
                    sources=[],
                    warnings=[
                        "LIVE is off: no weights were computed (no template returns are used).",
                        *_unapplied_warning(unapplied),
                    ],
                    metadata=no_weights_meta,
                )
            # Live returns were requested but are not available for enough symbols.
            return FunctionResult(
                code=self.code, instrument=None,
                data={
                    "status": "provider_unavailable",
                    "reason": (
                        "Live yfinance returns are unavailable for at least two of the "
                        "requested symbols, so no weights were computed."
                    ),
                    "dropped_symbols": dropped,
                    "unapplied_inputs": unapplied,
                    "next_actions": [
                        "Retry once the market-data provider is reachable.",
                    ],
                },
                sources=[],
                warnings=[
                    "Live yfinance returns unavailable: no weights were computed.",
                    *_unapplied_warning(unapplied),
                ],
                metadata=no_weights_meta,
            )
        else:
            sources = ["yfinance"]
            fallback = False
            if dropped:
                warnings.append(
                    f"Symbols with no live returns were dropped: {', '.join(dropped)}. "
                    f"The optimum covers only {', '.join(str(c) for c in rets.columns)}."
                )
        if max_weight is not None and mode in ("risk_parity", "all"):
            # The ERC solver has no per-asset cap: its section is unconstrained.
            warnings.append(
                "risk_parity does not apply constraints.max_weight: its weights are unconstrained."
            )
            if "constraints" not in unapplied:
                unapplied.append("constraints")
        if max_weight is not None and max_weight * len(rets.columns) < 1.0 - 1e-9:
            return _input_error(
                f"constraints.max_weight {max_weight} cannot sum to 1 across "
                f"{len(rets.columns)} symbols.",
                next_actions=["Raise max_weight or add symbols to the universe."],
            )
        warnings.extend(_unapplied_warning(unapplied))
        status = "partial" if dropped else "ok"

        # --- solvers ----------------------------------------------------------
        out: dict[str, Any] = {
            "status": status,
            "symbols": list(rets.columns),
            "samples": int(len(rets)),
            "dropped_symbols": dropped,
            "unapplied_inputs": unapplied,
        }
        # Decay-weighted daily mean and covariance for the Markowitz solvers (None = sample estimates).
        markowitz_moments = _decayed_daily_moments(rets, decay_half_life)
        if mode in ("frontier", "all"):
            ef = efficient_frontier(rets, points=points, allow_short=allow_short, risk_free=rf,
                                    max_weight=max_weight, moments=markowitz_moments)
            out["efficient_frontier"] = [
                {"label": f"vol {p.volatility:.2%}", "return": p.expected_return, "vol": p.volatility,
                 "sharpe": p.sharpe, "weights": p.weights} for p in ef
            ]
        if mode in ("max_sharpe", "all"):
            ms = max_sharpe(rets, risk_free=rf, allow_short=allow_short, max_weight=max_weight,
                            moments=markowitz_moments)
            out["max_sharpe"] = {
                "weights": ms.weights, "return": ms.expected_return,
                "vol": ms.volatility, "sharpe": ms.sharpe,
                "converged": ms.converged, "solver_residual": ms.solver_residual,
            }
            if not ms.converged:
                warnings.append(
                    "max_sharpe did not reach a stationary point "
                    f"(last step moved weights by {ms.solver_residual:.2e}); weights may not be optimal."
                )
        if mode in ("min_vol", "all"):
            mv = min_volatility(rets, allow_short=allow_short, risk_free=rf, max_weight=max_weight,
                                moments=markowitz_moments)
            out["min_volatility"] = {
                "weights": mv.weights, "return": mv.expected_return,
                "vol": mv.volatility, "sharpe": mv.sharpe,
                "converged": mv.converged, "solver_residual": mv.solver_residual,
            }
            if not mv.converged:
                warnings.append(
                    "min_volatility did not reach a stationary point "
                    f"(last step moved weights by {mv.solver_residual:.2e}); weights may not be optimal."
                )
        if mode in ("risk_parity", "all"):
            try:
                rp = risk_parity(rets, risk_free=rf, moments=markowitz_moments)
            except ValueError as exc:
                # A zero-variance asset has no defined risk contribution: report
                # that honestly instead of inventing equal-risk weights.
                rp = None
                warnings.append(f"risk_parity unavailable: {str(exc) or type(exc).__name__}")
            if rp is not None:
                out["risk_parity"] = {
                    "weights": rp.weights, "return": rp.expected_return,
                    "vol": rp.volatility, "sharpe": rp.sharpe,
                    "converged": rp.converged,
                    "max_risk_contribution_error": rp.max_rc_error,
                }
                if not rp.converged:
                    warnings.append(
                        "risk_parity did not reach equal risk contribution "
                        f"(max RC deviation {rp.max_rc_error:.2e}); weights are not ERC."
                    )
        markowitz_ran = mode in ("frontier", "all", "max_sharpe", "min_vol", "risk_parity")
        if markowitz_moments is not None:
            for section in ("efficient_frontier", "max_sharpe", "min_volatility", "risk_parity"):
                if isinstance(out.get(section), dict):
                    out[section]["decay_half_life"] = decay_half_life
                    out[section]["covariance_estimator"] = "decay_weighted_sample"
        if markowitz_ran and markowitz_moments is not None:
            # Every Markowitz mode states the decayed covariance its solver used, not only the frontier.
            # Without decay the sample covariance is the default and stays unlabelled (None).
            out["covariance_model"] = "decay_weighted_sample"
        method_cov_for_rc: Any = None
        if mode in _NEW_MODES_SET:
            cov_wanted = mode == "methods" or mode in _COV_METHOD_SECTIONS
            wanted = list(_METHODS_SECTIONS) if mode == "methods" else [mode]
            benchmark_returns: pd.Series | None = None
            benchmark_symbol = _benchmark_symbol(params.get("benchmark"))
            if "min_tracking_error" in wanted:
                benchmark_returns, benchmark_note = await _fetch_benchmark_returns(
                    self.deps.yfinance, benchmark_symbol, days, float(params.get("quote_timeout", 8)),
                )
                if benchmark_note is not None:
                    warnings.append(benchmark_note)
            if cov_wanted:
                cov_model_requested = risk_model if estimator_applies else "sample_cov"
                daily_cov, cov_model, cov_notes = estimate_covariance(rets, cov_model_requested)
                warnings.extend(cov_notes)
                out["covariance_model"] = cov_model
                cov_ann = daily_cov * 252.0
            else:
                cov_ann = None
            # Covariance the methods estimate from: the decayed one when decay is on.
            base_cov = cov_ann if cov_ann is not None else rets.cov().to_numpy() * 252.0
            method_cov_for_rc = om._scenario_inputs(rets, base_cov, decay_half_life)[1]
            if decay_half_life is not None and cov_wanted:
                replaced_model = out.get("covariance_model")
                if replaced_model not in (None, "sample_cov", "decay_weighted_sample"):
                    warnings.append(
                        f"decay_half_life replaces the {replaced_model} covariance with the decay-weighted "
                        "sample covariance for these sections; clear decay to use the selected model."
                    )
                out["covariance_model"] = "decay_weighted_sample"
            for name in wanted:
                if name == "cvar":
                    try:
                        alloc = om.cvar_allocation(
                            rets, base_cov, rf, alpha=cvar_alpha, decay_half_life=decay_half_life,
                        )
                    except ValueError as exc:
                        warnings.append(f"cvar was not computed: {exc}.")
                        continue
                elif name == "hrp":
                    alloc = om.hrp_allocation(rets, base_cov, rf, decay_half_life=decay_half_life)
                elif name == "inverse_vol":
                    alloc = om.inverse_volatility_allocation(rets, base_cov, rf, decay_half_life=decay_half_life)
                elif name == "max_diversification":
                    alloc = om.max_diversification_allocation(rets, base_cov, rf, decay_half_life=decay_half_life)
                elif name == "min_tracking_error":
                    if benchmark_returns is None:
                        continue
                    if decay_half_life is not None:
                        # Active risk mixes the asset covariance with asset-benchmark covariances; both stay
                        # sample estimates here rather than mixing a decayed matrix with undecayed terms.
                        warnings.append(
                            "decay_half_life does not apply to min_tracking_error; it uses sample "
                            "(equal-weight) estimates."
                        )
                    try:
                        alloc = om.min_tracking_error_allocation(
                            rets, benchmark_returns, base_cov, rf, benchmark_symbol=benchmark_symbol,
                        )
                    except ValueError as exc:
                        warnings.append(f"min_tracking_error was not computed: {exc}.")
                        continue
                else:
                    alloc = om.equal_weight_allocation(rets, base_cov, rf, decay_half_life=decay_half_life)
                section_payload: dict[str, Any] = {
                    "weights": alloc.weight_dict(), "return": alloc.expected_return,
                    "vol": alloc.volatility, "sharpe": alloc.sharpe,
                }
                if alloc.converged is not None:
                    section_payload["converged"] = alloc.converged
                if alloc.iterations is not None:
                    section_payload["iterations"] = alloc.iterations
                section_payload.update(alloc.extra)
                out[name] = section_payload
                if alloc.converged is False:
                    warnings.append(f"{name} stopped before its tolerance; weights may be sub-optimal.")
                if name == "min_tracking_error":
                    warnings.append(
                        f"min_tracking_error minimises ex-ante tracking error against {benchmark_symbol} "
                        "daily returns (yfinance closes) over the same lookback; expected return is the sample mean."
                    )
                if name == "cvar":
                    if alloc.extra.get("solver") == "subgradient":
                        warnings.append(
                            "cvar fell back to the projected-subgradient cross-check because the exact LP "
                            "did not reach tolerance; the weights are approximate."
                        )
                    else:
                        warnings.append(
                            "cvar is an exact Rockafellar-Uryasev linear programme solved by an interior-point "
                            "method in numpy on historical daily scenarios; see lp_relative_gap for its certificate."
                        )
        # Sample size: short histories give noisy covariances and expected returns.
        samples_used = int(len(rets))
        sufficient = samples_used >= om.TRADING_DAYS
        sample_size: dict[str, Any] = {
            "samples": samples_used,
            "recommended_minimum": om.TRADING_DAYS,
            "sufficient": sufficient,
        }
        if decay_half_life is not None:
            complete_n = int(len(rets.dropna()))
            sample_size["decay_half_life"] = decay_half_life
            sample_size["effective_scenarios"] = (
                om.effective_scenarios(om.decay_scenario_weights(complete_n, decay_half_life))
                if complete_n >= 1 else None
            )
        out["sample_size"] = sample_size
        if not sufficient:
            warnings.append(
                f"Only {samples_used} trading-day returns were used (fewer than {om.TRADING_DAYS}). "
                "Covariance and expected-return estimates are noisy, so the weights are less reliable; "
                "use a longer lookback."
            )

        # Per-asset risk contribution (w_i (Sigma w)_i / w' Sigma w, sums to 1) for each section.
        # Method sections use the covariance their solver saw (decayed when decay is on);
        # the Markowitz sections use the sample covariance.
        sample_cov = rets.cov().to_numpy(dtype=float) * om.TRADING_DAYS
        cols = list(rets.columns)
        for section in _SECTION_ORDER:
            result = out.get(section)
            if not isinstance(result, dict) or not isinstance(result.get("weights"), dict):
                continue
            weights_map = result["weights"]
            if not all(c in weights_map for c in cols):
                continue
            w_vec = np.array([float(weights_map[c]) for c in cols], dtype=float)
            if section in _METHODS_SECTIONS and method_cov_for_rc is not None:
                cov_rc = method_cov_for_rc
            elif markowitz_moments is not None:
                cov_rc = markowitz_moments[1] * om.TRADING_DAYS
            else:
                cov_rc = sample_cov
            rc = om.risk_contributions(w_vec, cov_rc)
            result["risk_contribution"] = {
                str(c): (float(v) if math.isfinite(float(v)) else None) for c, v in zip(cols, rc)
            }

        if _truthy(params.get("backtest")):
            out["backtest"] = _backtest_section(rets, out, params, rf)
        if params.get("allocation") is not None:
            out["allocation"] = _allocation_section(params["allocation"], out, last_prices)

        weight_rows: list[dict[str, Any]] = []
        for section in _SECTION_ORDER:
            result = out.get(section)
            if not isinstance(result, dict):
                continue
            weights = result.get("weights") or {}
            if not isinstance(weights, dict):
                continue
            for symbol, weight in weights.items():
                weight_rows.append({
                    "label": f"{section}:{symbol}",
                    "mode": section,
                    "symbol": symbol,
                    "weight": float(weight),
                    "weight_pct": float(weight) * 100,
                    "return": result.get("return"),
                    "vol": result.get("vol"),
                    "sharpe": result.get("sharpe"),
                })
        if weight_rows:
            out["rows"] = weight_rows
        try:
            summary_as_of = pd.Timestamp(rets.index[-1]).date().isoformat() if len(rets.index) else None
        except (TypeError, ValueError):
            summary_as_of = None
        out["summary"] = {
            "mode": mode,
            "as_of": summary_as_of,
            "symbols": len(rets.columns),
            "samples": int(len(rets)),
            "risk_free": rf,
            "allow_short": allow_short,
            "lookback_calendar_days": days,
            # Estimator behind the covariance-driven methods (None when no such method ran).
            "covariance_model": out.get("covariance_model"),
        }
        out["methodology"] = (
            "Estimate daily return covariance and annualized expected returns for the selected universe. "
            "The efficient frontier plots volatility on the x-axis and expected return on the y-axis; "
            "optimizer modes compute max-Sharpe, min-volatility, and risk-parity weights."
        )
        out["field_dictionary"] = {
            "vol": "Annualized portfolio volatility.",
            "return": "Annualized expected portfolio return.",
            "sharpe": "(return - risk_free_rate) / volatility.",
            "weight_pct": "Optimizer allocation weight for a symbol.",
            "samples": "Trading-day return observations used; the lookback itself is in calendar days.",
            "converged": "Solver stationarity check for max_sharpe and min_volatility: true when one more "
                         "projected-gradient step moves no weight by more than 1e-4. A stationary point, not a proof of global optimality.",
            "solver_residual": "Largest weight move of one more projected-gradient step (0 at a stationary point).",
            "risk_contribution": "Per-asset share of the section's portfolio variance, w_i (Sigma w)_i / w' Sigma w; sums to 1.",
            "sample_size": "Trading-day returns used (samples), the recommended minimum (252) and whether it is met; "
                           "with decay_half_life also the effective scenario count 1 / sum(p^2).",
            "decay_half_life": "Half-life in trading days of the exponential scenario weights used by every optimiser "
                               "(Markowitz sections, method sections and cvar; 0 or omitted = equal weights).",
            "lp_relative_gap": "cvar only: relative duality gap of the best interior-point iterate. With lp_status "
                               "optimal it is below 1e-7 together with the primal and dual residuals; otherwise the "
                               "subgradient fallback supplied the weights.",
            "lp_status": "cvar only: optimal (certified to 1e-7), stalled or max_iterations (fallback used).",
        }
        return FunctionResult(code=self.code, instrument=None, data=out,
                              sources=sources,
                              warnings=warnings,
                              metadata={"mode": mode, "days": days,
                                         "days_basis": "calendar_days",
                                         "risk_free": rf,
                                         "allow_short": allow_short,
                                         # R2-F11: template rows must never
                                         # carry a live voucher — the source
                                         # string alone used to be the only
                                         # thing keeping the pill honest.
                                         "live": live and not fallback,
                                         "fallback": fallback})


def _benchmark_symbol(raw: Any) -> str:
    text = str(raw or "").strip().upper()
    if text and len(text) <= 16 and all(ch.isalnum() or ch in ".^=-" for ch in text):
        return text
    return _DEFAULT_BENCHMARK


async def _fetch_benchmark_returns(
    provider: Any, symbol: str, days: int, timeout: float,
) -> tuple[pd.Series | None, str | None]:
    """Daily benchmark returns from yfinance closes, or (None, reason) when unavailable."""
    if provider is None:
        return None, f"min_tracking_error not computed: no yfinance adapter to price benchmark {symbol}."
    try:
        df = await asyncio.wait_for(
            provider.fetch(DataRequest(
                kind=DataKind.OHLCV,
                instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY),
                start=datetime.now(timezone.utc) - timedelta(days=days),
                interval="1d",
            )),
            timeout=timeout,
        )
        series = close_to_daily_returns(df)
    except Exception as exc:
        # Name the failure: a dead feed and an unknown ticker are different things to the user.
        detail = str(exc) or type(exc).__name__
        return None, f"min_tracking_error not computed: yfinance could not price benchmark {symbol} ({detail})."
    if series.empty:
        return None, f"min_tracking_error not computed: no yfinance history for benchmark {symbol}."
    return series, None


def _decayed_daily_moments(rets: pd.DataFrame, decay_half_life: float | None) -> tuple[np.ndarray, np.ndarray] | None:
    """Decay-weighted daily (mean, covariance) for the Markowitz solvers, or None when decay is off."""
    if decay_half_life is None:
        return None
    mu_a, cov_a, _ = om._scenario_inputs(rets, rets.cov().to_numpy(dtype=float) * om.TRADING_DAYS,
                                         decay_half_life)
    return mu_a / om.TRADING_DAYS, cov_a / om.TRADING_DAYS


def _backtest_section(rets: pd.DataFrame, out: dict[str, Any], params: dict[str, Any], rf: float) -> dict[str, Any]:
    """Buy-and-hold curves for the current weights and every optimal weight set in ``out``.

    The current weights come from ``current_weights`` ({symbol: weight}); without it the
    current book is taken as equal weight and labelled as that default.
    """
    columns = list(rets.columns)
    raw_current = params.get("current_weights")
    current: dict[str, float] = {}
    if isinstance(raw_current, dict) and raw_current:
        # Match case-insensitively onto the universe's own column names, so a
        # lowercase universe keeps its current book.
        by_key = {str(c).strip().upper(): c for c in columns}
        for k, v in raw_current.items():
            column = by_key.get(str(k).strip().upper())
            if column is not None and v is not None:
                current[column] = float(v)
    if current:
        current_label = "Current weights"
        current_source = "current_weights input"
    else:
        current = {s: 1.0 / len(columns) for s in columns}
        current_label = "Current (equal-weight default)"
        current_source = "equal-weight default; pass current_weights to use your book"
    curves: list[dict[str, Any]] = []
    stats: list[dict[str, Any]] = []
    current_run = om.buy_and_hold_backtest(rets, current, rf=rf)
    if current_run["status"] == "ok":
        curves.append({"id": "current", "label": current_label, "values": current_run["series"]})
        stats.append({"id": "current", "label": current_label, **current_run["stats"]})
    for name in _BACKTEST_SECTIONS:
        section = out.get(name)
        if not isinstance(section, dict) or not isinstance(section.get("weights"), dict):
            continue
        run = om.buy_and_hold_backtest(rets, section["weights"], rf=rf, current_weights=current)
        if run["status"] != "ok":
            continue
        curves.append({"id": name, "label": name, "values": run["series"]})
        stats.append({"id": name, "label": name, **run["stats"]})
    return {
        "status": "ok" if curves else "no_overlap",
        "method": "buy-and-hold from the first common date; no rebalancing; equity starts at 100",
        "current_source": current_source,
        "curves": curves,
        "stats": stats,
    }


def _allocation_section(raw: Any, out: dict[str, Any], last_prices: dict[str, float]) -> dict[str, Any]:
    """Whole-share allocation of one computed weight set with the latest closes."""
    if not isinstance(raw, dict):
        return {"status": "input_error",
                "reason": 'allocation must be a mapping such as {"capital": 10000, "section": "max_sharpe"}.'}
    try:
        capital = float(raw.get("capital"))
    except (TypeError, ValueError):
        return {"status": "input_error", "reason": "allocation.capital must be a number."}
    if not capital > 0:
        return {"status": "input_error", "reason": "allocation.capital must be positive."}
    section = str(raw.get("section") or "max_sharpe")
    chosen = out.get(section)
    if not isinstance(chosen, dict) or not isinstance(chosen.get("weights"), dict):
        return {"status": "input_error",
                "reason": f"allocation.section {section!r} is not computed in this run.",
                "next_actions": ["Pick a section returned by this run, e.g. max_sharpe or hrp."]}
    result = om.discrete_allocation(chosen["weights"], last_prices, capital)
    return {"status": "ok", "section": section, "capital": capital,
            "price_source": "yfinance latest daily close", **result}


def _unapplied_warning(unapplied: list[str]) -> list[str]:
    if not unapplied:
        return []
    return [
        "Inputs not applied by PORT_OPT (results do not reflect them): "
        + ", ".join(unapplied) + "."
    ]


def _input_error(reason: str, *, next_actions: list[str]) -> FunctionResult:
    return FunctionResult(
        code="PORT_OPT",
        instrument=None,
        data={"status": "input_error", "reason": reason, "next_actions": next_actions},
        sources=[],
        warnings=[f"PORT_OPT was not computed: {reason}"],
    )


def _parse_constraints(value: Any) -> tuple[float | None, bool, str | None]:
    """Return (max_weight, has_unapplied_keys, error) for the ``constraints`` input.

    Only the per-asset cap ``max_weight`` is enforced (long-only solvers). Any
    other key or a non-mapping value is reported as unapplied, never dropped.
    """
    if value in (None, "", [], {}):
        return None, False, None
    if not isinstance(value, dict):
        return None, True, None
    max_weight: float | None = None
    raw = value.get("max_weight")
    if raw is not None:
        try:
            max_weight = float(raw)
        except (TypeError, ValueError):
            return None, False, f"constraints.max_weight {raw!r} is not a number."
        if not 0.0 < max_weight <= 1.0:
            return None, False, f"constraints.max_weight {max_weight} must be in (0, 1]."
    unapplied = any(key != "max_weight" and value[key] not in (None, "", [], {}) for key in value)
    return max_weight, unapplied, None


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    return str(value).strip().lower() in {"1", "true", "yes", "on"}
