"""OVME — Option Valuation (BSM, Black-76, Bachelier, American binomial, Garman-Kohlhagen FX).

Prices a single option under the chosen model, or solves the implied
volatility that reproduces a market price (Newton with a bisection fallback)
and then reports the Greeks at that volatility. Every model reports its own
provenance: the rate used, the forward or spot it was priced from, and any
default that was assumed rather than supplied.
"""

from __future__ import annotations

import math
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.derivative.option_models import (
    bachelier,
    binomial_price,
    black76,
    crr_binomial,
    implied_vol,
)


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


# FRED constant-maturity Treasury series by tenor (years). A live rate is read
# from the series whose maturity matches the option's time to expiry (OVME#2).
_CMT_SERIES: tuple[tuple[float, str], ...] = (
    (1 / 12, "DGS1MO"),
    (0.25, "DGS3MO"),
    (0.5, "DGS6MO"),
    (1.0, "DGS1"),
    (2.0, "DGS2"),
    (3.0, "DGS3"),
    (5.0, "DGS5"),
    (7.0, "DGS7"),
    (10.0, "DGS10"),
    (20.0, "DGS20"),
    (30.0, "DGS30"),
)

# Model names the caller may use, mapped to the canonical model id. Anything else
# is refused with an explicit input_error (never silently priced as BSM).
_MODEL_ALIASES: dict[str, str] = {
    "bs": "bsm",
    "bsm": "bsm",
    "black-scholes": "bsm",
    "black_scholes": "bsm",
    "black-scholes-merton": "bsm",
    "gk": "bsm",
    "garman-kohlhagen": "bsm",
    "black76": "black76",
    "black-76": "black76",
    "black_76": "black76",
    "bachelier": "bachelier",
    "normal": "bachelier",
    "american": "american",
    "binomial": "american",
    "crr": "american",
    "heston": "heston",
}
_MODEL_LABELS: dict[str, str] = {
    "bsm": "Black-Scholes-Merton",
    "black76": "Black-76 (option on a forward or future)",
    "bachelier": "Bachelier (normal volatility, absolute units)",
    "american": "American binomial, Cox-Ross-Rubinstein tree",
    # The headline rows of a Heston request are Black-Scholes at the input vol;
    # the Heston Monte Carlo price is reported separately as heston_price.
    "heston": ("Heston Monte Carlo (headline rows are Black-Scholes at the input vol; "
               "the Heston price is in heston_price; parameters not calibrated)"),
}
_MODE_ALIASES: dict[str, str] = {
    "price": "price",
    "value": "price",
    "implied_vol": "implied_vol",
    "implied": "implied_vol",
    "iv": "implied_vol",
}
_DEFAULT_STEPS = 200
_MAX_STEPS = 1000


def _cmt_series_for(T: float) -> tuple[str, float]:
    """(FRED series id, tenor in years) of the Treasury maturity nearest to T."""
    tenor, series = min(_CMT_SERIES, key=lambda item: abs(item[0] - T))
    return series, tenor


def _bs_price(S: float, K: float, T: float, r: float, sigma: float, q: float, is_call: bool) -> dict[str, float]:
    """Black-Scholes-Merton with continuous dividend yield q.

    C2 fix: previously ``math.log(S / K)`` would raise ``ValueError: math
    domain error`` when ``S <= 0`` or ``K <= 0`` (negative/zero prices). The
    pre-flight guard now covers all four invalid-input cases by emitting a
    NaN-filled result with an ``error`` marker so the caller can surface a
    structured warning instead of crashing the route.
    """
    nan = float("nan")
    if S <= 0 or K <= 0:
        return {
            "price": nan, "delta": nan, "gamma": nan, "theta": nan,
            "vega": nan, "rho": nan, "d1": nan, "d2": nan,
            "error": f"invalid_inputs: S and K must be > 0 (got S={S}, K={K})",
        }
    if T <= 0 or sigma <= 0:
        # D03-2026-05-24: explicit intrinsic delta cases. Old code returned
        # 0 for ITM puts (S<K) because the conditional only matched calls.
        intrinsic = max((S - K), 0.0) if is_call else max((K - S), 0.0)
        if is_call:
            if S > K:
                delta = 1.0
            elif S < K:
                delta = 0.0
            else:
                delta = 0.5
        else:
            if S < K:
                delta = -1.0
            elif S > K:
                delta = 0.0
            else:
                delta = -0.5
        return {"price": intrinsic, "delta": delta,
                "gamma": 0.0, "theta": 0.0, "vega": 0.0, "rho": 0.0}
    d1 = (math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * math.sqrt(T))
    d2 = d1 - sigma * math.sqrt(T)

    def n_cdf(x: float) -> float:
        return 0.5 * (1 + math.erf(x / math.sqrt(2)))

    def n_pdf(x: float) -> float:
        return math.exp(-0.5 * x * x) / math.sqrt(2 * math.pi)

    if is_call:
        price = S * math.exp(-q * T) * n_cdf(d1) - K * math.exp(-r * T) * n_cdf(d2)
        delta = math.exp(-q * T) * n_cdf(d1)
        rho = K * T * math.exp(-r * T) * n_cdf(d2) / 100
    else:
        price = K * math.exp(-r * T) * n_cdf(-d2) - S * math.exp(-q * T) * n_cdf(-d1)
        delta = -math.exp(-q * T) * n_cdf(-d1)
        rho = -K * T * math.exp(-r * T) * n_cdf(-d2) / 100
    gamma = math.exp(-q * T) * n_pdf(d1) / (S * sigma * math.sqrt(T))
    vega = S * math.exp(-q * T) * n_pdf(d1) * math.sqrt(T) / 100
    # D03-2026-05-24: theta call vs put now split into explicit branches.
    # Previous (1 if is_call else -1) multiplier on the q-term gave the
    # correct answer for the q=0 case by accident but the formula structure
    # was fragile. Hull eq 17.4: call theta has +q*S*e^(-qT)*N(d1); put
    # has -q*S*e^(-qT)*N(-d1).
    common = -S * sigma * math.exp(-q * T) * n_pdf(d1) / (2 * math.sqrt(T))
    if is_call:
        theta = (
            common
            - r * K * math.exp(-r * T) * n_cdf(d2)
            + q * S * math.exp(-q * T) * n_cdf(d1)
        ) / 365
    else:
        theta = (
            common
            + r * K * math.exp(-r * T) * n_cdf(-d2)
            - q * S * math.exp(-q * T) * n_cdf(-d1)
        ) / 365
    return {"price": price, "delta": delta, "gamma": gamma,
            "theta": theta, "vega": vega, "rho": rho,
            "d1": d1, "d2": d2}


def _price_model(model: str, under: float, K: float, T: float, r: float, q: float,
                 sigma: float, is_call: bool, steps: int) -> dict[str, Any]:
    """Price and Greeks under one model. ``under`` is the spot, or the forward for Black-76 and Bachelier."""
    if model == "black76":
        return black76(under, K, T, r, sigma, is_call)
    if model == "bachelier":
        return bachelier(under, K, T, r, sigma, is_call)
    if model == "american":
        return crr_binomial(under, K, T, r, sigma, q, is_call, steps=steps, american=True)
    return _bs_price(under, K, T, r, sigma, q, is_call)


def _payoff(x: float, K: float, is_call: bool) -> float:
    return max(x - K, 0.0) if is_call else max(K - x, 0.0)


def _clean(value: Any) -> float | None:
    """A finite float, or None (never a fabricated zero)."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


_REQUIRED_INPUTS: tuple[tuple[str, str], ...] = (
    ("spot", "underlying spot price"),
    ("strike", "strike"),
    ("years_to_expiry", "time to expiry in years"),
    ("vol", "volatility"),
)

_METHOD = (
    "Black-Scholes-Merton: price = S*e^(-qT)*N(d1) - K*e^(-rT)*N(d2) for calls; "
    "puts use put-call parity form. d1 = [ln(S/K) + (r-q+0.5*sigma^2)T] / (sigma*sqrt(T)); d2 = d1 - sigma*sqrt(T)."
)


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _input_result(
    instrument: Instrument | None,
    *,
    status: str,
    reason: list[str],
    missing: list[str],
    warnings: list[str],
) -> FunctionResult:
    """Honest empty envelope: no price, no Greeks, no curve."""
    if status == "needs_input":
        next_actions = [
            "Enter the underlying spot price (or the forward for Black-76), the strike, the time to expiry in years and the volatility or market price.",
        ]
    else:
        next_actions = ["Enter spot, strike, expiry and volatility as plain numbers."]
    return FunctionResult(
        code="OVME",
        instrument=instrument,
        data={
            "status": status,
            "reason": "Option valuation needs: " + "; ".join(reason) + ".",
            "missing_inputs": missing,
            "next_actions": next_actions,
            "rows": [],
            "curve": [],
            "sensitivity": [],
            "vol_curve": [],
            "methodology": _METHOD,
        },
        sources=["black_scholes_formula"],
        warnings=list(warnings),
    )


def _status_result(
    instrument: Instrument | None,
    *,
    status: str,
    reason: str,
    next_action: str,
) -> FunctionResult:
    """Envelope for a refused request (unsupported model or mode, bad option setting)."""
    return FunctionResult(
        code="OVME",
        instrument=instrument,
        data={
            "status": status,
            "reason": reason,
            "missing_inputs": [],
            "next_actions": [next_action],
            "rows": [],
            "curve": [],
            "sensitivity": [],
            "vol_curve": [],
            "methodology": _METHOD,
        },
        sources=["black_scholes_formula"],
        warnings=[reason],
    )


def _json_safe(value: Any) -> Any:
    """Copy of a payload with every non-finite float replaced by None.

    NaN and infinity are not JSON; an unpriced leg must read as an absent value,
    never as NaN in the wire payload or as a fabricated zero.
    """
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


def _observation_date(df: Any) -> str | None:
    """Date (YYYY-MM-DD) of the last FRED observation, or None when not dated."""
    try:
        if "date" in df.columns:
            value = df["date"].iloc[-1]
        elif str(getattr(df.index, "dtype", "")).startswith("datetime"):
            value = df.index[-1]
        else:
            return None
    except (AttributeError, IndexError, KeyError):
        return None
    text = str(value)[:10]
    return text or None


@FunctionRegistry.register
class OVMEFunction(BaseFunction):
    DATA_MODE = "modeled"

    code = "OVME"
    name = "Option Valuation"
    asset_classes = (AssetClass.DERIVATIVE,)
    category = "derivative"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # Spot, strike, expiry and volatility are the option itself: nothing
        # is assumed for them. A missing one is a needs_input state and a
        # non-numeric one is an input_error, so no demo price is ever priced.
        model_raw = str(params.get("model") or "bs").strip().lower()
        model = _MODEL_ALIASES.get(model_raw)
        if model is None:
            known = ", ".join(sorted({"bsm", "black76", "bachelier", "american", "heston"}))
            reason = f"model {model_raw!r} is not supported; use one of {known}."
            return _status_result(instrument, status="input_error", reason=reason,
                                  next_action="Choose a supported pricing model.")
        mode_raw = str(params.get("mode") or "price").strip().lower()
        mode = _MODE_ALIASES.get(mode_raw)
        if mode is None:
            return _status_result(instrument, status="input_error",
                                  reason=f"mode {mode_raw!r} is not supported; use price or implied_vol.",
                                  next_action="Choose price or implied_vol.")
        is_implied = mode == "implied_vol"

        required: list[tuple[str, str]] = [("strike", "strike"), ("years_to_expiry", "time to expiry in years")]
        required.append(("forward", "forward price") if model == "black76" else ("spot", "underlying spot price"))
        if not is_implied:
            required.append(("vol", "volatility"))
        missing: list[str] = []
        bad: list[str] = []
        numbers: dict[str, float] = {}
        for key, _label in required:
            raw = params.get(key)
            if raw in (None, ""):
                missing.append(key)
                continue
            value = _finite(raw)
            if value is None:
                bad.append(f"{key} is not a number ({raw!r})")
            else:
                numbers[key] = value
        # Implied-vol mode prices the option from a market quote: a mid price,
        # or a bid and ask from which the mid is taken.
        quotes: dict[str, float] = {}
        if is_implied:
            for key in ("market_price", "bid", "ask"):
                raw = params.get(key)
                if raw in (None, ""):
                    continue
                value = _finite(raw)
                if value is None:
                    bad.append(f"{key} is not a number ({raw!r})")
                else:
                    quotes[key] = value
            if "market_price" not in quotes and not ("bid" in quotes and "ask" in quotes):
                missing.append("market_price")
            elif "market_price" not in quotes:
                if quotes["ask"] < quotes["bid"]:
                    bad.append(f"ask ({quotes['ask']:g}) is below bid ({quotes['bid']:g})")
                quotes["market_price"] = 0.5 * (quotes["bid"] + quotes["ask"])
        if bad:
            return _input_result(instrument, status="input_error", reason=bad, missing=[], warnings=bad)
        if missing:
            reason = [f"{key} is not supplied" for key in missing]
            return _input_result(instrument, status="needs_input", reason=reason, missing=missing, warnings=[])
        # An unknown option type is refused: it must never be priced as a put by default.
        type_text = str(params.get("type") or "CALL").strip().upper()
        if type_text not in {"CALL", "PUT"}:
            return _status_result(instrument, status="input_error",
                                  reason=f"type {type_text!r} is not supported; use CALL or PUT.",
                                  next_action="Choose CALL or PUT.")
        K = numbers["strike"]
        T = numbers["years_to_expiry"]
        S = numbers.get("spot", 0.0)
        sigma_in = numbers.get("vol")
        if T < 0:
            return _status_result(instrument, status="input_error",
                                  reason=f"years_to_expiry must be zero or positive (got {T:g}).",
                                  next_action="Enter the time to expiry in years, zero or more.")
        if not is_implied and sigma_in is not None and sigma_in <= 0:
            return _status_result(instrument, status="input_error",
                                  reason=f"vol must be positive (got {sigma_in:g}).",
                                  next_action="Enter a volatility above zero.")
        # D03-2026-05-24 (H11): r used to be hardcoded 0.045; optional FRED
        # hook lets callers pass `live_rate=true` to pull the Treasury yield
        # matching the option's maturity (OVME#2). A rate that was not supplied
        # and not read live is the 0.045 default, and is labelled as such.
        for key in ("rate", "div_yield", "r_domestic", "r_foreign", "notional"):
            if params.get(key) not in (None, "") and _finite(params.get(key)) is None:
                message = f"{key} is not a number ({params.get(key)!r})"
                return _input_result(instrument, status="input_error", reason=[message],
                                     missing=[], warnings=[message])
        steps_given = params.get("steps") not in (None, "")
        steps_value = _finite(params.get("steps")) if steps_given else float(_DEFAULT_STEPS)
        if steps_value is None or steps_value != int(steps_value) or not 10 <= steps_value <= _MAX_STEPS:
            return _status_result(instrument, status="input_error",
                                  reason=f"steps must be a whole number from 10 to {_MAX_STEPS}.",
                                  next_action="Enter a whole number of tree steps from 10 to 1000.")
        steps = int(steps_value)
        r = float(params["rate"]) if params.get("rate") not in (None, "") else 0.045
        rate_source = "input" if params.get("rate") not in (None, "") else "default_0.045"
        rate_as_of: str | None = None
        q = float(params["div_yield"]) if params.get("div_yield") not in (None, "") else 0.0
        sources_list = ["black_scholes_formula"] if model in {"bsm", "heston"} else []
        if _truthy(params.get("live_rate")) and getattr(self.deps, "fred", None) is not None:
            series_id, _tenor = _cmt_series_for(T)
            try:
                df = await self.deps.fred.series(series_id, frequency="d")
                # FRED publishes "." on holidays: the rate is the last real observation.
                if df is not None and not getattr(df, "empty", True) and "value" in df.columns:
                    df = df[df["value"].notna()]
                else:
                    df = None
                live_r = float(df["value"].iloc[-1]) / 100 if df is not None and not df.empty else None
                if live_r is not None and math.isfinite(live_r):
                    r = live_r
                    rate_source = f"fred_{series_id}"
                    rate_as_of = _observation_date(df)
                    if "fred" not in sources_list:
                        sources_list.append("fred")
            except Exception:
                pass
        # D03-2026-05-24 (C4): Garman-Kohlhagen FX option mapping. For FX,
        # q = foreign currency rate, r = domestic; the BSM formula then
        # accepts the same shape, and the same mapping feeds every model.
        option_kind = (params.get("option_type") or params.get("opt_type") or "equity").lower()
        kind_raw = str(params.get("kind") or params.get("asset_kind") or "").strip().lower()
        is_fx = option_kind in {"fx", "currency"} or kind_raw in {"fx", "currency"}
        foreign_rate_given = is_fx and params.get("r_foreign") not in (None, "")
        if is_fx:
            # An empty string is "not given", the same as an absent key.
            if params.get("r_domestic") not in (None, ""):
                r = float(params["r_domestic"])
                rate_source = "input_r_domestic"
            if params.get("r_foreign") not in (None, ""):
                q = float(params["r_foreign"])
        # OVME#1: a contract type the caller did not choose (route default or
        # nothing at all) is an assumption, and is reported as one.
        route_filled = set(params.get("__route_defaults") or ())
        type_given = params.get("type") not in (None, "") and "type" not in route_filled
        opt_type = str(params.get("type") or "CALL").upper()
        is_call = opt_type == "CALL"
        under = S
        forward_source: str | None = None
        forward: float | None = None
        if model == "black76":
            under = numbers["forward"]
            forward = under
            forward_source = "input"
        elif model == "bachelier":
            # Normal model prices off the forward, which is the spot carried at r - q.
            under = S * math.exp((r - q) * T)
            forward = under
            forward_source = "spot_carry"
        sources_extra: list[str] = []
        implied: dict[str, Any] | None = None
        quote_vols: dict[str, dict[str, Any]] = {}

        def lower_upper() -> tuple[float, float | None]:
            if model == "american":
                return _payoff(under, K, is_call), (under if is_call else K)
            df_r = math.exp(-r * T)
            if model == "black76" or model == "bachelier":
                lower = df_r * _payoff(under, K, is_call)
                if model == "bachelier":
                    return lower, None
                return lower, (df_r * under if is_call else df_r * K)
            df_q = math.exp(-q * T)
            if is_call:
                return max(S * df_q - K * df_r, 0.0), S * df_q
            return max(K * df_r - S * df_q, 0.0), K * df_r

        def solve(target: float) -> dict[str, Any]:
            lower, upper = lower_upper()
            if model == "american":
                def price_fn(sig: float) -> float:
                    return binomial_price(under, K, T, r, sig, q, is_call, steps=steps, american=True)
                vega_fn = None
            else:
                def price_fn(sig: float) -> float:
                    return float(_price_model(model, under, K, T, r, q, sig, is_call, steps)["price"])

                def vega_fn(sig: float) -> float:
                    return float(_price_model(model, under, K, T, r, q, sig, is_call, steps)["vega"]) * 100.0
            if model == "bachelier":
                guess = target / (0.3989 * math.sqrt(T)) if T > 0 else 0.3
                hi = max(5.0, 10.0 * max(abs(under), abs(K), 1.0))
            else:
                guess = math.sqrt(2 * math.pi / T) * target / under if (T > 0 and under > 0) else 0.3
                hi = 5.0
            return implied_vol(target, price_fn, lower_bound=lower, upper_bound=upper,
                               vega_fn=vega_fn, guess=guess, hi=hi)

        if is_implied:
            market = quotes["market_price"]
            implied = solve(market)
            implied["market_price"] = market
            if "bid" in quotes and "ask" in quotes:
                quote_vols = {
                    "bid": solve(quotes["bid"]),
                    "ask": solve(quotes["ask"]),
                }
            if implied["converged"]:
                sigma = float(implied["vol"])
                vol_source = "implied_from_market_price"
            else:
                sigma = float("nan")
                vol_source = "no_solution"
        else:
            sigma = sigma_in if sigma_in is not None else float("nan")
            vol_source = "input"

        input_error: str | None = None
        result: dict[str, Any] = {}
        if mode == "implied_vol" and not implied["converged"]:
            result = {"price": float("nan"), "delta": float("nan"), "gamma": float("nan"),
                      "theta": float("nan"), "vega": float("nan"), "rho": float("nan"),
                      "d1": float("nan"), "d2": float("nan")}
        elif model == "heston":
            result = _bs_price(S, K, T, r, sigma, q, is_call)
            input_error = result.get("error")
        else:
            result = _price_model(model, under, K, T, r, q, sigma, is_call, steps)
            input_error = result.get("error")
        boundary = result.pop("boundary", None) if isinstance(result, dict) else None
        if model != "american":
            boundary = None
        no_solution = mode == "implied_vol" and not implied["converged"]

        # The curves are only meaningful for a priced option. The Heston path
        # keeps its historical BSM curve so existing consumers do not change.
        curve_steps = min(steps, 100)
        sensitivity: list[dict[str, Any]] = []
        vol_curve: list[dict[str, Any]] = []
        if not input_error and not no_solution:
            for step in range(51):
                x = under * (0.75 + step * 0.01)
                priced = _price_model("bsm" if model == "heston" else model,
                                      x, K, T, r, q, sigma, is_call, curve_steps)
                intrinsic = _payoff(x, K, is_call)
                sensitivity.append({
                    "spot": x,
                    "price": priced["price"],
                    "intrinsic": intrinsic,
                    "time_value": priced["price"] - intrinsic,
                    "delta": priced["delta"],
                })
            if model != "heston":
                for pct in range(5, 101, 5):
                    vol_point = pct / 100.0 * (under if model == "bachelier" else 1.0)
                    priced = _price_model(model, under, K, T, r, q, vol_point, is_call, curve_steps)
                    vol_curve.append({
                        "vol_pct": float(pct),
                        "vol": vol_point,
                        "price": priced["price"],
                    })
        rows = [
            {"metric": "price", "value": result["price"], "unit": "currency/share"},
            {"metric": "delta", "value": result["delta"], "unit": "price delta per 1 underlying unit"},
            {"metric": "gamma", "value": result["gamma"], "unit": "delta change per 1 underlying unit"},
            {"metric": "theta", "value": result["theta"], "unit": "price/day"},
            {"metric": "vega", "value": result["vega"], "unit": "price per 1 vol point"},
            {"metric": "rho", "value": result["rho"], "unit": "price per 1 rate point"},
            {"metric": "d1", "value": result.get("d1"), "unit": "standard deviations"},
            {"metric": "d2", "value": result.get("d2"), "unit": "standard deviations"},
        ]
        if no_solution:
            # Honest empty state: no price or Greeks are shown for an unsolved vol.
            for row in rows:
                row["value"] = None
            sensitivity = []
        if model == "heston" and not input_error and not no_solution:
            # OVME#2: the Heston parameters are echoed with the price. They are
            # not calibrated to market quotes; the source says whether the
            # caller supplied them or the handler's illustrative defaults apply.
            # Provenance is per parameter: a caller who supplies only kappa must
            # not see the other four labelled as caller-supplied.
            heston_inputs = {
                "kappa": ("kappa", 2.0, "fixed_illustrative_default"),
                "theta": ("theta", sigma * sigma, "derived_from_vol"),
                "sigma": ("hsigma", 0.4, "fixed_illustrative_default"),
                "rho": ("rho", -0.6, "fixed_illustrative_default"),
                "v0": ("v0", sigma * sigma, "derived_from_vol"),
            }
            heston_values: dict[str, float] = {}
            parameter_sources: dict[str, str] = {}
            heston_bad: list[str] = []
            for name, (key, _fallback, _default_source) in heston_inputs.items():
                if params.get(key) not in (None, "") and _finite(params.get(key)) is None:
                    heston_bad.append(f"{key} is not a number ({params.get(key)!r})")
            if heston_bad:
                return _input_result(instrument, status="input_error", reason=heston_bad,
                                     missing=[], warnings=heston_bad)
            for name, (key, fallback, default_source) in heston_inputs.items():
                if params.get(key) not in (None, ""):
                    heston_values[name] = float(params[key])
                    parameter_sources[name] = "caller_supplied"
                else:
                    heston_values[name] = float(fallback)
                    parameter_sources[name] = default_source
            supplied = [n for n, s in parameter_sources.items() if s == "caller_supplied"]
            defaulted = [n for n, s in parameter_sources.items() if s != "caller_supplied"]
            summary = []
            if supplied:
                summary.append(f"caller_supplied: {', '.join(supplied)}")
            if defaulted:
                summary.append(f"handler default: {', '.join(defaulted)}")
            result["heston_params"] = {
                "kappa": heston_values["kappa"],
                "theta": heston_values["theta"],
                "sigma": heston_values["sigma"],
                "rho": heston_values["rho"],
                "v0": heston_values["v0"],
                "parameter_sources": parameter_sources,
                "calibrated": False,
                "source": "; ".join(summary) + ", not calibrated to market quotes",
            }
            try:
                from showme.engine.functions.derivative.heston import HestonParams, heston_mc
                hp = HestonParams(
                    kappa=heston_values["kappa"],
                    theta=heston_values["theta"],
                    sigma=heston_values["sigma"],
                    rho=heston_values["rho"],
                    v0=heston_values["v0"],
                )
                hr = heston_mc(S, K, T, r, q, hp, is_call=is_call,
                                paths=int(params.get("paths", 30_000)),
                                steps=int(params.get("steps", 100)))
                result["heston_price"] = hr["price"]
                result["heston_stderr"] = hr["stderr"]
                result["heston_paths"] = hr["paths"]
                sources_extra.append("heston_formula")
            except Exception as e:
                result["heston_error"] = str(e)

        # Model-specific outputs: the early-exercise boundary and tree convergence
        # for the American tree, and the premium lines for FX.
        model_outputs: dict[str, Any] = {}
        if model == "american" and not input_error and not no_solution:
            european_closed = _bs_price(S, K, T, r, sigma, q, is_call)["price"]
            european_tree = binomial_price(S, K, T, r, sigma, q, is_call, steps=steps, american=False)
            model_outputs = {
                "boundary": boundary or [],
                "boundary_note": ("Calls without a dividend yield are never exercised early, so no boundary exists."
                                  if is_call and q == 0 else
                                  "Spot at each tree step above which immediate exercise beats holding; "
                                  "the set is empty where exercise is never optimal."),
                "tree_steps": steps,
                "european_closed_form": _clean(european_closed),
                "european_tree": _clean(european_tree),
                "tree_convergence_error": _clean(european_tree - european_closed),
                "early_exercise_premium": _clean(result["price"] - european_tree),
            }
        if is_fx and not input_error and not no_solution:
            notional = _finite(params.get("notional")) if params.get("notional") not in (None, "") else None
            price = _clean(result["price"])
            model_outputs["fx"] = {
                "quote": "domestic currency per 1 unit of foreign currency",
                "premium_per_foreign_unit": price,
                "premium_pct_notional": _clean(price / S * 100.0) if price is not None and S > 0 else None,
                "foreign_notional": notional,
                "premium_domestic_total": _clean(price * notional) if price is not None and notional is not None else None,
                "greek_units": "domestic currency per 1 unit of foreign currency",
            }

        # Assumed defaults are reported as assumptions, never as caller input.
        warnings_list: list[str] = []
        assumed: list[str] = []
        if not type_given:
            assumed.append(f"type={opt_type}")
        if rate_source.startswith("default"):
            assumed.append(f"rate={r:g}")
        if params.get("div_yield") in (None, "") and not foreign_rate_given:
            assumed.append("div_yield=0")
        if model == "american" and not steps_given:
            assumed.append(f"steps={steps}")

        payload: dict[str, Any] = {
            "status": ("no_solution" if no_solution else ("error" if input_error else "ok")),
            **result,
            "spot": S if model != "black76" else numbers.get("forward"),
            "strike": K,
            "T": T,
            "years_to_expiry": T,
            "vol": sigma if not math.isnan(sigma) else None,
            "vol_source": vol_source,
            "rate": r,
            "rate_source": rate_source,
            "rate_as_of": rate_as_of,
            "div_yield": q,
            "type": opt_type,
            "type_source": "input" if type_given else "default",
            "model": model,
            "model_label": _MODEL_LABELS.get(model, model),
            "mode": mode,
            "underlying_label": "forward" if model in {"black76", "bachelier"} else "spot",
            "forward": forward,
            "forward_source": forward_source,
            "implied_vol": implied,
            "quote_vols": quote_vols or None,
            "model_outputs": model_outputs,
            "rows": rows,
            "curve": sensitivity,
            "sensitivity": sensitivity,
            "vol_curve": vol_curve,
            "summary": {
                "price": result["price"],
                "delta": result["delta"],
                "gamma": result["gamma"],
                "theta_per_day": result["theta"],
                "vega_per_vol_point": result["vega"],
                "rho_per_rate_point": result["rho"],
            },
            "methodology": _model_methodology(model),
            "field_dictionary": {
                "spot": "Current underlying price used by the calculation (the forward for Black-76).",
                "strike": "Option strike price.",
                "years_to_expiry": "Time to expiry in years.",
                "vol": "Volatility used: a lognormal decimal for BSM, American and Black-76; an absolute normal volatility in price units for Bachelier. Solved from the market price in implied_vol mode.",
                "theta": "Per-day option decay under the current assumptions.",
                "curve.price": "Option value across an underlying sensitivity range.",
                "vol_curve.price": "Option value across a volatility grid at the same underlying.",
            },
        }
        if no_solution:
            # An unsolved volatility yields no price or Greeks: null, never NaN or zero.
            for key in ("price", "delta", "gamma", "theta", "vega", "rho", "d1", "d2"):
                payload[key] = None
            payload["summary"] = {key: None for key in payload["summary"]}
            payload["reason"] = implied["reason"]
            payload["next_actions"] = ["Check that the market price lies between the no-arbitrage bounds and "
                                       "that the strike, expiry and underlying are the quoted contract's."]
        if input_error:
            warnings_list.append(input_error)
        if no_solution:
            warnings_list.append(f"Implied volatility not solved: {implied['reason']}")
        if assumed:
            warnings_list.append("Not given, so assumed: " + ", ".join(assumed) + ".")
        payload["assumed_defaults"] = assumed
        if quote_vols and not no_solution:
            payload["quote_vols"] = {
                side: {"vol": res.get("vol"), "converged": res.get("converged"), "reason": res.get("reason")}
                for side, res in quote_vols.items()
            }
            if quote_vols["bid"].get("converged") and quote_vols["ask"].get("converged"):
                payload["quote_vols"]["spread_vol_points"] = (
                    float(quote_vols["ask"]["vol"]) - float(quote_vols["bid"]["vol"])) * 100.0
        if model == "american":
            sources_extra.append("binomial_crr_tree")
        if model == "black76":
            sources_extra.append("black76_formula")
        if model == "bachelier":
            sources_extra.append("bachelier_formula")
        if mode == "implied_vol":
            sources_extra.append("implied_vol_solver")
        if model == "heston":
            sources_extra.append("heston_formula")
        return FunctionResult(
            code=self.code, instrument=instrument,
            data=_json_safe(payload),
            sources=sources_list + [s for s in sources_extra if s not in sources_list],
            warnings=warnings_list,
        )


def _model_methodology(model: str) -> str:
    if model == "black76":
        return ("Black-76: price = e^(-rT)[F*N(d1) - K*N(d2)] for calls, put by parity; "
                "d1 = [ln(F/K) + 0.5*sigma^2*T]/(sigma*sqrt(T)). Theta holds the forward fixed.")
    if model == "bachelier":
        return ("Bachelier (normal): price = e^(-rT)[(F-K)*N(d) + sigma*sqrt(T)*n(d)] for calls, "
                "d = (F-K)/(sigma*sqrt(T)); the volatility is absolute, in price units.")
    if model == "american":
        return ("American binomial (Cox-Ross-Rubinstein): u = e^(sigma*sqrt(dt)), d = 1/u, "
                "p = (e^((r-q)dt) - d)/(u - d); the node value is max(exercise, continuation) at every step. "
                "The European tree at the same steps is reported against Black-Scholes as a convergence check.")
    return ("Black-Scholes-Merton: price = S*e^(-qT)*N(d1) - K*e^(-rT)*N(d2) for calls; "
            "puts use put-call parity form. d1 = [ln(S/K) + (r-q+0.5*sigma^2)T] / (sigma*sqrt(T)); d2 = d1 - sigma*sqrt(T).")
