"""Curated QuantLib-style endpoint explorer for showMe (pricing, models, SABR, rates, risk, stress).

The explorer is a registry of forty entries. Each entry declares a typed parameter
schema, the assumptions its model makes, the source of its numbers and a runner
that calls an existing showMe engine function (option_models, ovme, heston,
sabr_localvol, short_rate, var_grid, stress_scenarios). Nothing here is fetched from
the network: every number is computed locally from the inputs the user typed.

Honesty rules the runners follow:
* Inputs are validated against the declared schema before a runner is called.
  A missing, out-of-range or unknown input is an ``input_error`` naming the
  parameter; it is never silently replaced.
* A model that cannot be evaluated returns a gap (``None``) with a warning. A gap
  is never a zero.
* Every result states its assumptions, its source and the time it was computed.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Callable

from showme.engine.functions.derivative import option_models as om
from showme.engine.functions.derivative.ovme import _bs_price
from showme.engine.services import sabr_localvol as sabr
from showme.engine.services import short_rate as sr
from showme.engine.services import stress_scenarios as ss
from showme.engine.services import var_grid as vg
from showme.engine.functions.derivative.heston import HestonParams, heston_greeks, heston_mc

SOURCE_LOCAL = (
    "showMe local computation (closed-form, tree, Monte Carlo and numerical models); "
    "no network. Every number comes from the inputs typed here."
)
SERIES_LIMIT = 25
LIST_LIMIT = 5000
ERROR_STATUS = "input_error"
MODULES: tuple[tuple[str, str], ...] = (
    ("pricing", "Option pricing"),
    ("models", "Stochastic volatility"),
    ("sabr", "SABR smile"),
    ("rates", "Short-rate bonds"),
    ("risk", "Value at risk"),
    ("stress", "Stress scenarios"),
)


@dataclass(frozen=True)
class Param:
    name: str
    label: str
    kind: str  # "number" | "integer" | "choice" | "list"
    default: Any = None
    minimum: float | None = None
    maximum: float | None = None
    choices: tuple[str, ...] = ()
    unit: str = ""
    description: str = ""

    def schema(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "name": self.name,
            "label": self.label,
            "kind": self.kind,
            "default": self.default,
            "required": self.default is None,
            "unit": self.unit,
            "description": self.description,
        }
        if self.minimum is not None:
            out["min"] = self.minimum
        if self.maximum is not None:
            out["max"] = self.maximum
        if self.choices:
            out["choices"] = list(self.choices)
        return out


@dataclass(frozen=True)
class Endpoint:
    id: str
    module: str
    title: str
    description: str
    params: tuple[Param, ...]
    assumptions: tuple[str, ...]
    runner: Callable[[dict[str, Any]], dict[str, Any]] = field(compare=False, repr=False)
    source: str = SOURCE_LOCAL

    def schema(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "module": self.module,
            "title": self.title,
            "description": self.description,
            "params": [p.schema() for p in self.params],
            "assumptions": list(self.assumptions),
            "source": self.source,
        }


# ─────────────────────────────────────────────────────────── validation


def _num_check(p: Param, value: Any) -> tuple[Any, str | None]:
    if isinstance(value, bool):
        return None, f"{p.label} must be a number."
    if isinstance(value, str):
        text = value.strip()
        if text == "":
            return None, f"{p.label} is empty."
        try:
            value = float(text)
        except ValueError:
            return None, f"{p.label} must be a number."
    if not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        return None, f"{p.label} must be a finite number."
    v = float(value)
    if p.kind == "integer":
        if v != int(v):
            return None, f"{p.label} must be a whole number."
        v = int(v)
    if p.minimum is not None and v < p.minimum:
        return None, f"{p.label} must be at least {p.minimum:g}."
    if p.maximum is not None and v > p.maximum:
        return None, f"{p.label} must be at most {p.maximum:g}."
    return v, None


def _list_check(p: Param, value: Any) -> tuple[Any, str | None]:
    if isinstance(value, str):
        parts: list[Any] = [x for x in value.replace(";", ",").replace("\n", ",").split(",") if x.strip()]
    elif isinstance(value, (list, tuple)):
        parts = list(value)
    else:
        return None, f"{p.label} must be a comma-separated list of numbers."
    if len(parts) < 2:
        return None, f"{p.label} needs at least two values."
    if len(parts) > LIST_LIMIT:
        return None, f"{p.label} allows at most {LIST_LIMIT} values."
    out: list[float] = []
    for raw in parts:
        if isinstance(raw, bool):
            return None, f"{p.label} contains a value that is not a number."
        try:
            x = float(raw) if isinstance(raw, (int, float)) else float(str(raw).strip())
        except ValueError:
            return None, f"{p.label} contains a value that is not a number: {raw!r}."
        if not math.isfinite(x):
            return None, f"{p.label} contains a value that is not finite."
        if p.minimum is not None and x < p.minimum:
            return None, f"{p.label} values must be at least {p.minimum:g}."
        if p.maximum is not None and x > p.maximum:
            return None, f"{p.label} values must be at most {p.maximum:g}."
        out.append(x)
    return out, None


def validate_params(endpoint: Endpoint, raw: Any) -> tuple[dict[str, Any], list[dict[str, str]]]:
    """Coerce ``raw`` against the endpoint schema. Returns (clean inputs, errors)."""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        return {}, [{"param": "params", "message": "Parameters must be a JSON object."}]
    known = {p.name for p in endpoint.params}
    errors: list[dict[str, str]] = [
        {"param": str(k), "message": f"Unknown parameter {k!r}."} for k in raw if k not in known
    ]
    clean: dict[str, Any] = {}
    for p in endpoint.params:
        present = p.name in raw and raw[p.name] not in (None, "")
        if not present:
            if p.default is None:
                errors.append({"param": p.name, "message": f"{p.label} is required."})
            else:
                clean[p.name] = p.default
            continue
        value = raw[p.name]
        if p.kind == "choice":
            text = str(value)
            if text not in p.choices:
                errors.append({"param": p.name, "message": f"{p.label} must be one of: {', '.join(p.choices)}."})
            else:
                clean[p.name] = text
            continue
        got, msg = _list_check(p, value) if p.kind == "list" else _num_check(p, value)
        if msg:
            errors.append({"param": p.name, "message": msg})
        else:
            clean[p.name] = got
    return clean, errors


# ─────────────────────────────────────────────────────────── helpers


def _f(x: Any) -> float | None:
    """A finite float, or None. A missing value is a gap, never a zero."""
    if x is None or isinstance(x, bool):
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _linspace(lo: float, hi: float, n: int) -> list[float]:
    if n <= 1:
        return [lo]
    step = (hi - lo) / (n - 1)
    return [lo + i * step for i in range(n)]


def _series(name: str, points: list[tuple[float, float | None]], unit: str, x_label: str) -> dict[str, Any]:
    return {"name": name, "unit": unit, "x_label": x_label, "points": [[x, y] for x, y in points]}


def _result(
    outputs: dict[str, Any] | None = None,
    rows: list[dict[str, Any]] | None = None,
    series: list[dict[str, Any]] | None = None,
    warnings: list[str] | None = None,
    status: str = "ok",
) -> dict[str, Any]:
    return {
        "status": status,
        "outputs": outputs or {},
        "rows": rows or [],
        "series": (series or [])[:SERIES_LIMIT],
        "warnings": warnings or [],
    }


def _is_call(inp: dict[str, Any]) -> bool:
    return inp.get("option_type", "call") == "call"


def _terms(inp: dict[str, Any]) -> tuple[float, float, float, float, float]:
    """Spot, strike, expiry, rate and dividend yield (every spot-style endpoint has these)."""
    return inp["spot"], inp["strike"], inp["expiry"], inp["rate"], inp.get("dividend", 0.0)


def _bs_val(S: float, K: float, T: float, r: float, q: float, sigma: float, is_call: bool) -> dict[str, float | None]:
    raw = _bs_price(S, K, T, r, sigma, q, is_call)
    return {k: _f(raw.get(k)) for k in ("price", "delta", "gamma", "vega", "theta", "rho")}


def _iv_result(target: float, price_fn: Callable[[float], float], lower: float, upper: float | None) -> dict[str, Any]:
    if not math.isfinite(target) or target <= 0:
        return {"vol": None, "converged": False, "reason": "The option price must be positive."}
    out = om.implied_vol(target, price_fn, lower_bound=max(lower, 0.0), upper_bound=upper)
    converged = bool(out.get("converged"))
    return {"vol": _f(out.get("vol")) if converged else None, "converged": converged, "reason": out.get("reason")}


def _scalars(d: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in d.items():
        if isinstance(v, bool) or v is None or isinstance(v, str):
            out[k] = v
        elif isinstance(v, (int, float)):
            out[k] = _f(v)
    return out


def _grid_scalar(rows: list[tuple[str, float | None]]) -> dict[str, Any]:
    return {"outputs": {k: v for k, v in rows}}


# ─────────────────────────────────────────────────────────── pricing runners

_TYPE = Param("option_type", "Option type", "choice", default="call", choices=("call", "put"))
_SPOT_TERMS: tuple[Param, ...] = (
    Param("spot", "Spot", "number", minimum=1e-6, unit="price"),
    Param("strike", "Strike", "number", minimum=1e-6, unit="price"),
    Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
    Param("rate", "Risk-free rate", "number", default=0.04, minimum=-0.2, maximum=1.0, unit="decimal"),
    Param("dividend", "Dividend yield", "number", default=0.0, minimum=-0.2, maximum=1.0, unit="decimal"),
)
_VOL = Param("vol", "Volatility", "number", minimum=1e-4, maximum=5.0, unit="decimal")
_PRICE_COMMON: tuple[Param, ...] = (*_SPOT_TERMS, _VOL, _TYPE)
_NO_VOL: tuple[Param, ...] = (*_SPOT_TERMS, _TYPE)


def _bs_price_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    val = _bs_val(S, K, T, r, q, inp["vol"], _is_call(inp))
    return _result(outputs=val, rows=[{"metric": k, "value": v} for k, v in val.items()])


def _bs_payoff_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    is_call = _is_call(inp)
    now: list[tuple[float, float | None]] = []
    expiry: list[tuple[float, float | None]] = []
    for s in _linspace(S * 0.5, S * 1.5, 41):
        now.append((s, _bs_val(s, K, T, r, q, inp["vol"], is_call)["price"]))
        expiry.append((s, max(s - K, 0.0) if is_call else max(K - s, 0.0)))
    return _result(series=[_series("Value today (Black-Scholes)", now, "price", "spot"),
                           _series("Payoff at expiry", expiry, "price", "spot")])


def _bs_greeks_curve_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    is_call = _is_call(inp)
    delta, gamma, vega = [], [], []
    for s in _linspace(S * 0.7, S * 1.3, 41):
        v = _bs_val(s, K, T, r, q, inp["vol"], is_call)
        delta.append((s, v["delta"]))
        gamma.append((s, v["gamma"]))
        vega.append((s, v["vega"]))
    return _result(series=[_series("Delta", delta, "", "spot"), _series("Gamma", gamma, "", "spot"),
                           _series("Vega", vega, "", "spot")])


def _bs_vol_sweep_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    is_call = _is_call(inp)
    pts = [(v, _bs_val(S, K, T, r, q, v, is_call)["price"]) for v in _linspace(0.05, 1.0, 40)]
    return _result(series=[_series("Black-Scholes price", pts, "price", "volatility")])


def _bs_implied_vol_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    is_call = _is_call(inp)
    lower = S * math.exp(-q * T) - K * math.exp(-r * T) if is_call else K * math.exp(-r * T) - S * math.exp(-q * T)
    upper = S * math.exp(-q * T) if is_call else K * math.exp(-r * T)
    out = _iv_result(inp["market_price"], lambda x: _bs_price(S, K, T, r, x, q, is_call)["price"], lower, upper)
    warnings = [] if out["converged"] else [f"No implied vol: {out['reason'] or 'the price is outside the no-arbitrage bounds'}."]
    return _result(outputs={"implied_vol": out["vol"], "converged": out["converged"]},
                   rows=[{"metric": "implied_vol", "value": out["vol"]}], warnings=warnings)


def _parity_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    C, P = inp["call_price"], inp["put_price"]
    theory = S * math.exp(-q * T) - K * math.exp(-r * T)
    gap = (C - P) - theory
    return _result(
        outputs={"call_minus_put": _f(C - P), "forward_minus_strike_pv": _f(theory), "parity_gap": _f(gap)},
        warnings=[] if abs(gap) < 1e-6 else ["Parity gap is non-zero: these quotes do not satisfy put-call parity."],
    )


def _black76_run(inp: dict[str, Any]) -> dict[str, Any]:
    out = om.black76(inp["forward"], inp["strike"], inp["expiry"], inp["rate"], inp["vol"], _is_call(inp))
    if out.get("error"):
        return _result(status=ERROR_STATUS, warnings=[str(out["error"])])
    vals = {k: _f(out.get(k)) for k in ("price", "delta", "gamma", "theta", "vega", "rho")}
    return _result(outputs=vals, rows=[{"metric": k, "value": v} for k, v in vals.items()])


def _black76_greeks_run(inp: dict[str, Any]) -> dict[str, Any]:
    F = inp["forward"]
    is_call = _is_call(inp)
    delta, gamma = [], []
    for f in _linspace(0.7 * F, 1.3 * F, 41):
        out = om.black76(f, inp["strike"], inp["expiry"], inp["rate"], inp["vol"], is_call)
        delta.append((f, _f(out.get("delta"))))
        gamma.append((f, _f(out.get("gamma"))))
    return _result(series=[_series("Delta", delta, "", "forward"), _series("Gamma", gamma, "", "forward")])


def _black76_iv_run(inp: dict[str, Any]) -> dict[str, Any]:
    F, K, T, r = inp["forward"], inp["strike"], inp["expiry"], inp["rate"]
    is_call = _is_call(inp)
    df = math.exp(-r * T)
    lower = df * (F - K) if is_call else df * (K - F)
    out = _iv_result(inp["market_price"], lambda x: om.black76(F, K, T, r, x, is_call)["price"], lower, None)
    return _result(outputs={"implied_vol": out["vol"], "converged": out["converged"]},
                   warnings=[] if out["converged"] else ["No implied vol for this price."])


_PARAM_B76: tuple[Param, ...] = (
    Param("forward", "Forward", "number", minimum=1e-6, unit="price"),
    Param("strike", "Strike", "number", minimum=1e-6, unit="price"),
    Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
    Param("rate", "Discount rate", "number", default=0.04, minimum=-0.2, maximum=1.0, unit="decimal"),
    Param("vol", "Volatility", "number", minimum=1e-4, maximum=5.0, unit="decimal"),
    _TYPE,
)


def _bachelier_run(inp: dict[str, Any]) -> dict[str, Any]:
    out = om.bachelier(inp["forward"], inp["strike"], inp["expiry"], inp["rate"], inp["vol"], _is_call(inp))
    if out.get("error"):
        return _result(status=ERROR_STATUS, warnings=[str(out["error"])])
    vals = {k: _f(out.get(k)) for k in ("price", "delta", "gamma", "theta", "vega", "rho")}
    return _result(outputs=vals, rows=[{"metric": k, "value": v} for k, v in vals.items()])


def _bachelier_vol_sweep_run(inp: dict[str, Any]) -> dict[str, Any]:
    F = inp["forward"]
    is_call = _is_call(inp)
    pts: list[tuple[float, float | None]] = []
    for v in _linspace(0.01 * F, 0.5 * F, 40):
        out = om.bachelier(F, inp["strike"], inp["expiry"], inp["rate"], v, is_call)
        pts.append((v, None if out.get("error") else _f(out.get("price"))))
    return _result(series=[_series("Bachelier price", pts, "price", "normal volatility")])


def _bachelier_iv_run(inp: dict[str, Any]) -> dict[str, Any]:
    F, K, T, r = inp["forward"], inp["strike"], inp["expiry"], inp["rate"]
    is_call = _is_call(inp)
    df = math.exp(-r * T)
    lower = df * max(F - K, 0.0) if is_call else df * max(K - F, 0.0)
    out = _iv_result(inp["market_price"], lambda x: om.bachelier(F, K, T, r, x, is_call)["price"], lower, None)
    return _result(outputs={"normal_implied_vol": out["vol"], "converged": out["converged"]},
                   warnings=[] if out["converged"] else ["No normal implied vol for this price."])


def _crr_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    american = inp["exercise"] == "american"
    is_call = _is_call(inp)
    out = om.crr_binomial(S, K, T, r, inp["vol"], q, is_call, int(inp["steps"]), american)
    if out.get("error"):
        return _result(status=ERROR_STATUS, warnings=[str(out["error"])])
    price = _f(out.get("price"))
    european = _f(om.binomial_price(S, K, T, r, inp["vol"], q, is_call, int(inp["steps"]), False)) if american else price
    premium = None if price is None or european is None else price - european
    warn = [] if american else ["European exercise selected: no early-exercise premium is computed."]
    return _result(
        outputs={"price": price, "delta": _f(out.get("delta")), "gamma": _f(out.get("gamma")),
                 "european_price": european, "early_exercise_premium": premium if american else None,
                 "steps": int(inp["steps"])},
        warnings=warn,
    )


def _crr_premium_curve_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, _, T, r, q = _terms(inp)
    is_call = _is_call(inp)
    steps = int(inp["steps"])
    pts: list[tuple[float, float | None]] = []
    for K in _linspace(0.8 * S, 1.2 * S, 21):
        am = _f(om.binomial_price(S, K, T, r, inp["vol"], q, is_call, steps, True))
        eu = _f(om.binomial_price(S, K, T, r, inp["vol"], q, is_call, steps, False))
        pts.append((K, None if am is None or eu is None else am - eu))
    return _result(series=[_series("American minus European", pts, "price", "strike")],
                   warnings=["Gaps are cells where the tree cannot price the option."])


def _convergence_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    is_call = _is_call(inp)
    ref = _f(_bs_price(S, K, T, r, inp["vol"], q, is_call)["price"])
    top = int(inp["max_steps"])
    grid = sorted({max(2, int(round(x))) for x in _linspace(5, top, 25)})
    crr_pts: list[tuple[float, float | None]] = []
    ref_pts: list[tuple[float, float | None]] = []
    for n in grid:
        crr_pts.append((float(n), _f(om.binomial_price(S, K, T, r, inp["vol"], q, is_call, n, False))))
        ref_pts.append((float(n), ref))
    return _result(series=[_series("CRR European price", crr_pts, "price", "steps"),
                           _series("Black-Scholes reference", ref_pts, "price", "steps")],
                   outputs={"black_scholes": ref})


def _boundary_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    out = om.crr_binomial(S, K, T, r, inp["vol"], q, _is_call(inp), int(inp["steps"]), True)
    if out.get("error"):
        return _result(status=ERROR_STATUS, warnings=[str(out["error"])])
    pts: list[tuple[float, float | None]] = []
    for row in out.get("boundary") or []:
        if isinstance(row, dict):
            tau = _f(row.get("time_to_expiry"))
            if tau is None:
                continue  # a missing maturity is a gap, never a zero-maturity point
            pts.append((tau, _f(row.get("spot"))))
    rows = [{"time_to_expiry": round(x, 6), "exercise_spot": y} for x, y in pts]
    warn = [] if pts else ["No early-exercise boundary: the option is not exercised early at these inputs."]
    return _result(series=[_series("Exercise boundary (spot)", pts, "price", "years to expiry")], rows=rows, warnings=warn)


# ─────────────────────────────────────────────────────────── models runners

_HESTON_VOL: tuple[Param, ...] = (
    Param("kappa", "Mean reversion (kappa)", "number", default=2.0, minimum=0.01, maximum=50, unit="per year"),
    Param("theta", "Long-run variance", "number", default=0.04, minimum=1e-5, maximum=5, unit="variance"),
    Param("xi", "Vol of vol (sigma)", "number", default=0.4, minimum=1e-4, maximum=5, unit="decimal"),
    Param("rho", "Correlation", "number", default=-0.6, minimum=-0.999, maximum=0.999),
    Param("v0", "Initial variance", "number", default=0.04, minimum=1e-5, maximum=5, unit="variance"),
)
_MC: tuple[Param, ...] = (
    Param("paths", "Paths", "integer", default=20000, minimum=500, maximum=200000),
    Param("steps", "Time steps", "integer", default=80, minimum=5, maximum=500),
    Param("seed", "Random seed", "integer", default=42, minimum=0, maximum=2**31 - 1),
)
_HESTON_ASSUMP = (
    "Heston (1993) stochastic variance; full-truncation Euler scheme; Monte Carlo with a fixed seed.",
    "Monte Carlo error is reported as stderr; greeks use common random numbers.",
)


def _hp(inp: dict[str, Any], xi: float | None = None) -> HestonParams:
    return HestonParams(kappa=inp["kappa"], theta=inp["theta"], sigma=inp["xi"] if xi is None else xi,
                        rho=inp["rho"], v0=inp["v0"])


def _heston_notes(inp: dict[str, Any]) -> list[str]:
    if 2 * inp["kappa"] * inp["theta"] >= inp["xi"] ** 2:
        return []
    return ["Feller condition 2*kappa*theta >= xi^2 is not met: the variance can touch zero (full truncation is used)."]


def _heston_price_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    out = heston_mc(S, K, T, r, q, _hp(inp), is_call=_is_call(inp), paths=int(inp["paths"]),
                    steps=int(inp["steps"]), seed=int(inp["seed"]))
    return _result(outputs={"price": _f(out["price"]), "stderr": _f(out["stderr"]),
                            "paths": out["paths"], "steps": out["steps"]}, warnings=_heston_notes(inp))


def _heston_greeks_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    out = heston_greeks(S, K, T, r, q, _hp(inp), is_call=_is_call(inp), paths=int(inp["paths"]),
                        steps=int(inp["steps"]), seed=int(inp["seed"]))
    vals = {k: _f(out.get(k)) for k in ("price", "delta", "gamma", "vega")}
    return _result(outputs=vals, rows=[{"metric": k, "value": v} for k, v in vals.items()], warnings=_heston_notes(inp))


def _heston_strike_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, _, T, r, q = _terms(inp)
    pts: list[tuple[float, float | None]] = []
    for K in _linspace(0.8 * S, 1.2 * S, 9):
        out = heston_mc(S, K, T, r, q, _hp(inp), is_call=_is_call(inp), paths=int(inp["paths"]),
                        steps=int(inp["steps"]), seed=int(inp["seed"]))
        pts.append((K, _f(out["price"])))
    return _result(series=[_series("Heston Monte Carlo price", pts, "price", "strike")], warnings=_heston_notes(inp))


def _heston_vvol_run(inp: dict[str, Any]) -> dict[str, Any]:
    S, K, T, r, q = _terms(inp)
    pts: list[tuple[float, float | None]] = []
    for xi in (0.1, 0.2, 0.4, 0.6, 0.8, 1.0):
        out = heston_mc(S, K, T, r, q, _hp(inp, xi), is_call=_is_call(inp), paths=int(inp["paths"]),
                        steps=int(inp["steps"]), seed=int(inp["seed"]))
        pts.append((xi, _f(out["price"])))
    return _result(series=[_series("Heston price by vol of vol", pts, "price", "vol of vol")],
                   warnings=_heston_notes(inp))


# ─────────────────────────────────────────────────────────── sabr runners

_SABR_SMILE: tuple[Param, ...] = (
    Param("forward", "Forward", "number", minimum=1e-6, unit="price"),
    Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
    Param("alpha", "Alpha", "number", default=0.2, minimum=1e-4, maximum=5),
    Param("beta", "Beta", "number", default=0.5, minimum=0, maximum=1),
    Param("rho", "Rho", "number", default=-0.3, minimum=-0.999, maximum=0.999),
    Param("nu", "Nu (vol of vol)", "number", default=0.4, minimum=1e-4, maximum=5),
)


def _sabr_at(inp: dict[str, Any], K: float) -> float | None:
    return _f(sabr.sabr_vol(inp["forward"], K, inp["expiry"], inp["alpha"], inp["beta"], inp["rho"], inp["nu"]))


def _sabr_point_run(inp: dict[str, Any]) -> dict[str, Any]:
    vol = _sabr_at(inp, inp["strike"])
    if vol is None:
        return _result(status=ERROR_STATUS, warnings=["SABR is undefined for these inputs (check alpha, nu, rho and beta)."])
    return _result(outputs={"implied_vol": vol})


def _sabr_smile_run(inp: dict[str, Any]) -> dict[str, Any]:
    F = inp["forward"]
    pts = [(K, _sabr_at(inp, K)) for K in _linspace(0.7 * F, 1.3 * F, 25)]
    if all(y is None for _, y in pts):
        return _result(status=ERROR_STATUS, warnings=["SABR is undefined for these inputs."])
    return _result(outputs={"atm_vol": _sabr_at(inp, F)}, series=[_series("SABR implied vol", pts, "", "strike")])


def _sabr_calibrate_run(inp: dict[str, Any]) -> dict[str, Any]:
    strikes = list(inp["strikes"])
    vols = list(inp["vols"])
    if len(strikes) != len(vols):
        return _result(status=ERROR_STATUS, warnings=["Strikes and vols must have the same count."])
    out = sabr.calibrate_sabr(inp["forward"], inp["expiry"], strikes, vols, beta=inp["beta"], fit_beta=False)
    ok = out.get("status") == "ok"
    outputs = _scalars({k: v for k, v in out.items() if k not in {"status", "reason"}})
    warnings = [] if ok else [str(out.get("reason") or "SABR calibration did not converge.")]
    return _result(outputs=outputs, status="ok" if ok else "fit_failed", warnings=warnings)


# ─────────────────────────────────────────────────────────── rates runners

_RATE: tuple[Param, ...] = (
    Param("r0", "Short rate r0", "number", default=0.04, minimum=-0.2, maximum=1.0, unit="decimal"),
    Param("a", "Mean reversion (a)", "number", minimum=1e-4, maximum=20, unit="per year"),
    Param("b", "Long-run rate (b)", "number", minimum=-0.2, maximum=1.0, unit="decimal"),
    Param("sigma", "Volatility (sigma)", "number", minimum=1e-5, maximum=2.0),
)
_TAU = Param("tau", "Maturity", "number", minimum=1e-6, maximum=100, unit="years")
_CURVE_TAUS = (0.25, 0.5, 1.0, 2.0, 3.0, 5.0, 7.0, 10.0, 20.0, 30.0)
_RATE_ASSUMP_V = ("Vasicek (1977): Gaussian short rate, flat parameters, rates may go negative.",)
_RATE_ASSUMP_C = ("CIR (1985): square-root short rate, flat parameters; Feller condition reported.",)


def _price_fn(model: str) -> Callable[..., float | None]:
    return sr.vasicek_zero_price if model == "vasicek" else sr.cir_zero_price


def _feller_note(model: str, inp: dict[str, Any]) -> list[str]:
    if model == "cir" and sr.feller_satisfied(inp["a"], inp["b"], inp["sigma"]) is False:
        return ["Feller condition 2ab >= sigma^2 is not met: the CIR rate can reach zero."]
    return []


def _zero_run(model: str) -> Callable[[dict[str, Any]], dict[str, Any]]:
    def run(inp: dict[str, Any]) -> dict[str, Any]:
        price = _price_fn(model)(inp["r0"], inp["a"], inp["b"], inp["sigma"], inp["tau"])
        if price is None:
            return _result(status=ERROR_STATUS, warnings=[f"The {model} price is undefined for these inputs."])
        return _result(outputs={"zero_price": _f(price), "zero_yield": _f(sr.yield_from_price(price, inp["tau"]))},
                       warnings=_feller_note(model, inp))
    return run


def _curve_run(model: str) -> Callable[[dict[str, Any]], dict[str, Any]]:
    def run(inp: dict[str, Any]) -> dict[str, Any]:
        curve = sr.yield_curve(model, inp["r0"], inp["a"], inp["b"], inp["sigma"], _linspace(0.25, 30.0, 40))
        pts = [(row["tau"], row["yield"]) for row in curve]
        table = sr.yield_curve(model, inp["r0"], inp["a"], inp["b"], inp["sigma"], list(_CURVE_TAUS))
        rows = [{"maturity_years": row["tau"], "price": _f(row["price"]), "yield": _f(row["yield"])} for row in table]
        return _result(series=[_series(f"{model.upper()} zero yield", pts, "decimal", "maturity (years)")],
                       rows=rows, warnings=_feller_note(model, inp))
    return run


def _compare_run(inp: dict[str, Any]) -> dict[str, Any]:
    taus = _linspace(0.25, 30.0, 40)
    v = [(row["tau"], row["yield"]) for row in sr.yield_curve("vasicek", inp["r0"], inp["a"], inp["b"], inp["sigma"], taus)]
    c = [(row["tau"], row["yield"]) for row in sr.yield_curve("cir", inp["r0"], inp["a"], inp["b"], inp["sigma"], taus)]
    return _result(series=[_series("Vasicek zero yield", v, "decimal", "maturity (years)"),
                           _series("CIR zero yield", c, "decimal", "maturity (years)")],
                   warnings=["Both models use the same a, b and sigma; sigma has different units in each model."])


def _dv01_run(model: str) -> Callable[[dict[str, Any]], dict[str, Any]]:
    def run(inp: dict[str, Any]) -> dict[str, Any]:
        fn = _price_fn(model)
        r0, a, b, sig, tau = inp["r0"], inp["a"], inp["b"], inp["sigma"], inp["tau"]
        up = fn(r0 + 0.0001, a, b, sig, tau)
        dn = fn(r0 - 0.0001, a, b, sig, tau)
        mid = fn(r0, a, b, sig, tau)
        if up is None or dn is None or mid is None:
            return _result(status=ERROR_STATUS, warnings=[f"The {model} DV01 is undefined for these inputs."])
        return _result(outputs={"price_per_100": _f(mid * 100.0), "dv01_per_100": _f((dn - up) / 2.0 * 100.0)},
                       warnings=["DV01 is a central difference in r0 of one basis point, per 100 face."] + _feller_note(model, inp))
    return run


def _feller_run(inp: dict[str, Any]) -> dict[str, Any]:
    ok = sr.feller_satisfied(inp["a"], inp["b"], inp["sigma"])
    margin = 2 * inp["a"] * inp["b"] - inp["sigma"] ** 2
    return _result(outputs={"feller_satisfied": ok, "margin_2ab_minus_sigma2": _f(margin)})


# ─────────────────────────────────────────────────────────── risk runners

_RET = Param("returns", "Daily returns (decimal, comma-separated)", "list", minimum=-1.0, maximum=1.0,
             description="Your own sample of daily returns. Nothing is fetched or invented.")
_CONF = Param("confidence", "Confidence", "number", default=0.99, minimum=0.5, maximum=0.9999)
_HORIZON = Param("horizon", "Horizon", "integer", default=1, minimum=1, maximum=252, unit="days")
_RISK_ASSUMP = (
    "Returns are the sample you typed; treated as independent and identically distributed.",
    "Loss is a positive percentage of value over the horizon.",
)


def _var_scalar(fn: Callable[..., float | None], label: str) -> Callable[[dict[str, Any]], dict[str, Any]]:
    def run(inp: dict[str, Any]) -> dict[str, Any]:
        x = list(inp["returns"])
        loss = fn(x, inp["confidence"], inp["horizon"])
        warnings = [w for w in [vg.sample_warning(len(x))] if w]
        if loss is None:
            warnings.append(f"{label} needs more observations for this horizon.")
        return _result(outputs={"loss_pct_of_value": None if loss is None else _f(loss * 100.0),
                                "confidence": inp["confidence"], "horizon_days": inp["horizon"],
                                "observations": len(x)}, warnings=warnings)
    return run


def _backtest_run(inp: dict[str, Any]) -> dict[str, Any]:
    x = list(inp["returns"])
    out = vg.exceedance_backtest(x, inp["confidence"], int(inp["window"]))
    if out.get("status") != "ok":
        return _result(status=ERROR_STATUS, outputs=_scalars(out),
                       warnings=["Not enough observations for a backtest with this window."])
    return _result(outputs=_scalars(out), warnings=[w for w in [vg.sample_warning(len(x))] if w])


def _horizon_curve_run(inp: dict[str, Any]) -> dict[str, Any]:
    x = list(inp["returns"])
    conf = inp["confidence"]
    par: list[tuple[float, float | None]] = []
    his: list[tuple[float, float | None]] = []
    cf: list[tuple[float, float | None]] = []
    for h in (1, 2, 3, 5, 10, 15, 20, 30, 40, 60):
        p = vg.parametric_loss(x, conf, h)
        hv = vg.historical_loss(x, conf, h)
        c = vg.cornish_fisher_loss(x, conf, h)
        par.append((float(h), None if p is None else p * 100.0))
        his.append((float(h), None if hv is None else hv * 100.0))
        cf.append((float(h), None if c is None else c * 100.0))
    return _result(series=[_series("Parametric loss %", par, "%", "horizon (days)"),
                           _series("Historical loss %", his, "%", "horizon (days)"),
                           _series("Cornish-Fisher loss %", cf, "%", "horizon (days)")],
                   warnings=["Gaps mean the sample is too short for that horizon."])


def _confidence_curve_run(inp: dict[str, Any]) -> dict[str, Any]:
    x = list(inp["returns"])
    h = inp["horizon"]
    par: list[tuple[float, float | None]] = []
    his: list[tuple[float, float | None]] = []
    cf: list[tuple[float, float | None]] = []
    for c in (0.90, 0.925, 0.95, 0.975, 0.99, 0.995):
        p = vg.parametric_loss(x, c, h)
        hv = vg.historical_loss(x, c, h)
        cv = vg.cornish_fisher_loss(x, c, h)
        par.append((c, None if p is None else p * 100.0))
        his.append((c, None if hv is None else hv * 100.0))
        cf.append((c, None if cv is None else cv * 100.0))
    return _result(series=[_series("Parametric loss %", par, "%", "confidence"),
                           _series("Historical loss %", his, "%", "confidence"),
                           _series("Cornish-Fisher loss %", cf, "%", "confidence")])


# ─────────────────────────────────────────────────────────── stress runners

_BUCKETS: tuple[tuple[str, str], ...] = (
    ("equity", "EQUITY"), ("etf", "ETF"), ("bond", "BOND"), ("fx", "FX"), ("commodity", "COMMODITY"), ("crypto", "CRYPTO"),
)


def _scenario_choices() -> tuple[str, ...]:
    return tuple(sorted(ss.SCENARIOS.keys()))


def _stress_apply_run(inp: dict[str, Any]) -> dict[str, Any]:
    scenario = ss.get_scenario(inp["scenario"])
    if scenario is None:
        return _result(status=ERROR_STATUS, warnings=[f"Unknown scenario {inp['scenario']!r}."])
    positions: list[dict[str, Any]] = []
    for key, asset in _BUCKETS:
        value = float(inp.get(key) or 0.0)
        if value > 0:
            positions.append({"symbol": f"{key.upper()}_EXPOSURE", "asset_class": asset, "market_value": value})
    if not positions:
        return _result(status=ERROR_STATUS, warnings=["Enter at least one positive exposure."])
    out = ss.apply_scenario(positions, scenario)
    pre = _f(out.get("total_market_value_pre"))
    post = _f(out.get("total_market_value_post"))
    pnl = _f(out.get("total_pnl"))
    rows = [{k: (v if isinstance(v, (int, float, str, bool)) or v is None else str(v)) for k, v in row.items()}
            for row in (out.get("positions") or [])]
    warnings = ["Shocks are hand-set scenario decimals, not a replay of history."]
    warnings.extend(str(w) for w in (out.get("warnings") or []))
    return _result(outputs={"exposure_before": pre, "exposure_after": post, "pnl": pnl,
                            "pnl_pct": _f(out.get("total_return_pct")),
                            "horizon_days": scenario.horizon_days,
                            "unpriced_positions": out.get("unpriced_positions")},
                   rows=rows, warnings=warnings)


def _stress_list_run(_: dict[str, Any]) -> dict[str, Any]:
    return _result(rows=ss.list_scenarios())


def _stress_shocks_run(inp: dict[str, Any]) -> dict[str, Any]:
    scenario = ss.get_scenario(inp["scenario"])
    if scenario is None:
        return _result(status=ERROR_STATUS, warnings=[f"Unknown scenario {inp['scenario']!r}."])
    rows = [{"asset_class": k, "shock_pct": _f(v) * 100.0} for k, v in scenario.asset_class_shocks.items()]
    pts = [(float(i), r["shock_pct"]) for i, r in enumerate(rows)]
    return _result(rows=rows, series=[_series("Asset-class shock %", pts, "%", "bucket index")])


# ─────────────────────────────────────────────────────────── registry

_SCEN = Param("scenario", "Scenario", "choice", default="GFC_2008", choices=_scenario_choices())
_EXPO: tuple[Param, ...] = tuple(
    Param(k, f"{k.capitalize()} exposure", "number", default=0.0, minimum=0.0, unit="value") for k, _ in _BUCKETS
)
_BS_ASSUMP = ("Black-Scholes-Merton: lognormal spot, constant volatility, flat rates, continuous dividend yield.",)
_B76_ASSUMP = ("Black-76: lognormal forward, constant volatility, flat discount rate.",)
_BACH_ASSUMP = ("Bachelier: normal price dynamics with an absolute volatility in price units.",)
_SABR_ASSUMP = ("SABR (Hagan 2002) lognormal implied-vol approximation with constant parameters.",)


def _mk(id_: str, module: str, title: str, desc: str, params: tuple[Param, ...], assumptions: tuple[str, ...],
        runner: Callable[[dict[str, Any]], dict[str, Any]]) -> Endpoint:
    return Endpoint(id=id_, module=module, title=title, description=desc, params=params,
                    assumptions=assumptions, runner=runner)


_HESTON_TERMS = (*_NO_VOL, *_HESTON_VOL, *_MC)

ENDPOINTS: tuple[Endpoint, ...] = (
    # pricing (16)
    _mk("bs_price", "pricing", "Black-Scholes price and Greeks", "European option value with delta, gamma, theta, vega and rho.",
        _PRICE_COMMON, _BS_ASSUMP, _bs_price_run),
    _mk("bs_payoff_curve", "pricing", "Black-Scholes payoff curve", "Value today and expiry payoff across spot (x = spot).",
        _PRICE_COMMON, _BS_ASSUMP, _bs_payoff_run),
    _mk("bs_greeks_curve", "pricing", "Black-Scholes Greeks across spot", "Delta, gamma and vega across spot, plus or minus 30%.",
        _PRICE_COMMON, _BS_ASSUMP, _bs_greeks_curve_run),
    _mk("bs_vol_sensitivity", "pricing", "Black-Scholes price across volatility", "Price as volatility moves from 5% to 100%.",
        _NO_VOL, _BS_ASSUMP, _bs_vol_sweep_run),
    _mk("bs_implied_vol", "pricing", "Black-Scholes implied volatility", "Solves the volatility that reproduces a market price.",
        (*_SPOT_TERMS, Param("market_price", "Market option price", "number", minimum=1e-9, unit="price"), _TYPE),
        (*_BS_ASSUMP, "Implied vol is solved by bisection on the no-arbitrage bracket."), _bs_implied_vol_run),
    _mk("put_call_parity", "pricing", "Put-call parity check", "Gap between call minus put and the PV of forward minus strike.",
        (*_SPOT_TERMS, Param("call_price", "Call price", "number", minimum=0), Param("put_price", "Put price", "number", minimum=0)),
        (*_BS_ASSUMP, "Parity holds for European options when both quotes are simultaneous."), _parity_run),
    _mk("black76_price", "pricing", "Black-76 price and Greeks", "Options on a forward or future, discounted at the flat rate.",
        _PARAM_B76, _B76_ASSUMP, _black76_run),
    _mk("black76_greeks_curve", "pricing", "Black-76 Greeks across forward", "Delta and gamma across the forward, plus or minus 30%.",
        _PARAM_B76, _B76_ASSUMP, _black76_greeks_run),
    _mk("black76_implied_vol", "pricing", "Black-76 implied volatility", "Implied vol from a forward option price.",
        (*_PARAM_B76[:4], Param("market_price", "Market option price", "number", minimum=1e-9), _TYPE),
        _B76_ASSUMP, _black76_iv_run),
    _mk("bachelier_price", "pricing", "Bachelier (normal) price and Greeks", "Normal-model option value; suits rates near or below zero.",
        (Param("forward", "Forward", "number", unit="price"), Param("strike", "Strike", "number", unit="price"),
         Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
         Param("rate", "Discount rate", "number", default=0.04, minimum=-0.2, maximum=1.0, unit="decimal"),
         Param("vol", "Normal volatility", "number", minimum=1e-6, unit="price units"), _TYPE),
        _BACH_ASSUMP, _bachelier_run),
    _mk("bachelier_vol_sweep", "pricing", "Bachelier price across normal volatility", "Price as normal vol moves from 1% to 50% of forward.",
        (Param("forward", "Forward", "number", minimum=1e-6, unit="price"), Param("strike", "Strike", "number", unit="price"),
         Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
         Param("rate", "Discount rate", "number", default=0.04, minimum=-0.2, maximum=1.0, unit="decimal"), _TYPE),
        _BACH_ASSUMP, _bachelier_vol_sweep_run),
    _mk("bachelier_implied_vol", "pricing", "Bachelier implied normal volatility", "Normal vol from a market price.",
        (Param("forward", "Forward", "number", unit="price"), Param("strike", "Strike", "number", unit="price"),
         Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
         Param("rate", "Discount rate", "number", default=0.04, minimum=-0.2, maximum=1.0, unit="decimal"),
         Param("market_price", "Market option price", "number", minimum=1e-9, unit="price"), _TYPE),
        _BACH_ASSUMP, _bachelier_iv_run),
    _mk("crr_binomial_price", "pricing", "CRR binomial tree price", "Cox-Ross-Rubinstein tree with optional early exercise.",
        (*_PRICE_COMMON, Param("steps", "Tree steps", "integer", default=200, minimum=2, maximum=2000),
         Param("exercise", "Exercise", "choice", default="american", choices=("american", "european"))),
        ("CRR tree with up and down factors from volatility; exercise checked at each node.",), _crr_run),
    _mk("crr_early_premium_curve", "pricing", "American minus European premium across strike",
        "Early-exercise premium from 80% to 120% of spot.",
        (*_PRICE_COMMON, Param("steps", "Tree steps", "integer", default=200, minimum=2, maximum=2000)),
        ("CRR tree; premium is American price minus European price on the same tree.",), _crr_premium_curve_run),
    _mk("crr_convergence", "pricing", "Binomial convergence to Black-Scholes", "European CRR price against the number of steps.",
        (*_PRICE_COMMON, Param("max_steps", "Maximum steps", "integer", default=400, minimum=10, maximum=2000)),
        ("Convergence oscillates with step count; the reference is the closed-form Black-Scholes value.",), _convergence_run),
    _mk("crr_exercise_boundary", "pricing", "American early-exercise boundary", "Spot at which early exercise becomes optimal, by time.",
        (*_PRICE_COMMON, Param("steps", "Tree steps", "integer", default=200, minimum=2, maximum=2000)),
        ("Boundary read from the CRR tree; an empty result means no early exercise at these inputs.",), _boundary_run),
    # models (4)
    _mk("heston_mc_price", "models", "Heston price (Monte Carlo)", "Stochastic-volatility option value with a Monte Carlo standard error.",
        (*_HESTON_TERMS,), _HESTON_ASSUMP, _heston_price_run),
    _mk("heston_mc_greeks", "models", "Heston Greeks (finite differences)", "Delta, gamma and vega from common-random-number bumps.",
        (*_HESTON_TERMS,), _HESTON_ASSUMP, _heston_greeks_run),
    _mk("heston_strike_curve", "models", "Heston price across strike", "Heston option value from 80% to 120% of spot.",
        (*_HESTON_TERMS,), _HESTON_ASSUMP, _heston_strike_run),
    _mk("heston_vol_of_vol_sweep", "models", "Heston price by vol of vol", "Price as sigma (vol of vol) moves from 0.1 to 1.0.",
        (*_NO_VOL, *_HESTON_VOL, *_MC), _HESTON_ASSUMP, _heston_vvol_run),
    # sabr (3)
    _mk("sabr_point_vol", "sabr", "SABR implied volatility at a strike", "Hagan lognormal vol for one strike.",
        (*_SABR_SMILE, Param("strike", "Strike", "number", minimum=1e-6, unit="price")), _SABR_ASSUMP, _sabr_point_run),
    _mk("sabr_smile", "sabr", "SABR smile", "SABR implied vol from 70% to 130% of forward.",
        _SABR_SMILE, _SABR_ASSUMP, _sabr_smile_run),
    _mk("sabr_calibrate", "sabr", "SABR calibration to a smile", "Fits alpha, rho and nu to your strikes and vols with beta fixed.",
        (Param("forward", "Forward", "number", minimum=1e-6, unit="price"),
         Param("expiry", "Time to expiry", "number", minimum=1e-6, maximum=50, unit="years"),
         Param("strikes", "Strikes (comma-separated)", "list", minimum=1e-6, unit="price"),
         Param("vols", "Implied vols (comma-separated)", "list", minimum=1e-6, maximum=5, unit="decimal"),
         Param("beta", "Beta (fixed)", "number", default=0.5, minimum=0, maximum=1)),
        (*_SABR_ASSUMP, "Levenberg-Marquardt on implied-vol residuals; needs at least four strikes."),
        _sabr_calibrate_run),
    # rates (8)
    _mk("vasicek_zero", "rates", "Vasicek zero-coupon bond", "Price and continuously compounded yield of a zero-coupon bond.",
        (*_RATE, _TAU), _RATE_ASSUMP_V, _zero_run("vasicek")),
    _mk("vasicek_yield_curve", "rates", "Vasicek yield curve", "Zero yields from 3 months to 30 years.",
        _RATE, _RATE_ASSUMP_V, _curve_run("vasicek")),
    _mk("vasicek_dv01", "rates", "Vasicek DV01", "Price and DV01 of a zero-coupon bond by a one-basis-point bump.",
        (*_RATE, _TAU), _RATE_ASSUMP_V, _dv01_run("vasicek")),
    _mk("cir_zero", "rates", "CIR zero-coupon bond", "Closed-form CIR bond price and yield.",
        (*_RATE, _TAU), _RATE_ASSUMP_C, _zero_run("cir")),
    _mk("cir_yield_curve", "rates", "CIR yield curve", "CIR zero yields from 3 months to 30 years.",
        _RATE, _RATE_ASSUMP_C, _curve_run("cir")),
    _mk("cir_dv01", "rates", "CIR DV01", "Price and DV01 of a CIR zero-coupon bond by a one-basis-point bump.",
        (*_RATE, _TAU), _RATE_ASSUMP_C, _dv01_run("cir")),
    _mk("rate_model_compare", "rates", "Vasicek versus CIR yields", "Both yield curves on the same inputs.",
        _RATE, (*_RATE_ASSUMP_V, *_RATE_ASSUMP_C), _compare_run),
    _mk("cir_feller", "rates", "CIR Feller condition", "Checks 2ab >= sigma^2, which keeps CIR rates strictly positive.",
        (Param("a", "Mean reversion (a)", "number", minimum=1e-4, maximum=20, unit="per year"),
         Param("b", "Long-run rate (b)", "number", minimum=0, maximum=1, unit="decimal"),
         Param("sigma", "Volatility (sigma)", "number", minimum=1e-5, maximum=2.0)),
        ("The Feller condition is sufficient for a strictly positive CIR rate.",), _feller_run),
    # risk (6)
    _mk("var_parametric", "risk", "Parametric VaR (normal)", "Loss at a confidence and horizon from sample mean and volatility.",
        (_RET, _CONF, _HORIZON), (*_RISK_ASSUMP, "Loss = -mu*h + z*sigma*sqrt(h)."),
        _var_scalar(vg.parametric_loss, "Parametric VaR")),
    _mk("var_historical", "risk", "Historical VaR", "Empirical quantile of non-overlapping horizon returns.",
        (_RET, _CONF, _HORIZON), (*_RISK_ASSUMP, "Historical VaR uses non-overlapping blocks of the horizon length."),
        _var_scalar(vg.historical_loss, "Historical VaR")),
    _mk("var_cornish_fisher", "risk", "Cornish-Fisher VaR", "Parametric VaR adjusted for sample skew and kurtosis.",
        (_RET, _CONF, _HORIZON), (*_RISK_ASSUMP, "Cornish-Fisher expansion uses sample skew and excess kurtosis."),
        _var_scalar(vg.cornish_fisher_loss, "Cornish-Fisher VaR")),
    _mk("var_backtest", "risk", "VaR exceedance backtest", "Rolling one-day historical VaR and its exceedance count.",
        (_RET, _CONF, Param("window", "Estimation window", "integer", default=vg.BACKTEST_WINDOW, minimum=20, maximum=2000, unit="days")),
        (*_RISK_ASSUMP, "Each day is tested against VaR estimated from the prior window."), _backtest_run),
    _mk("var_horizon_curve", "risk", "VaR across horizons", "Parametric, historical and Cornish-Fisher loss for 1 to 60 days.",
        (_RET, _CONF), (*_RISK_ASSUMP, "Gaps where the sample is too short for a horizon."), _horizon_curve_run),
    _mk("var_confidence_curve", "risk", "VaR across confidence levels", "Loss from 90% to 99.5% confidence at one horizon.",
        (_RET, _HORIZON), _RISK_ASSUMP, _confidence_curve_run),
    # stress (3)
    _mk("stress_scenarios", "stress", "Stress scenario catalogue", "Predefined scenarios with horizon and description.",
        (), ("Scenario shocks are hand-set decimals calibrated to each narrative.",), _stress_list_run),
    _mk("stress_scenario_shocks", "stress", "Scenario shocks by asset class", "Asset-class shock for a chosen scenario.",
        (_SCEN,), ("Shocks are hand-set scenario decimals.",), _stress_shocks_run),
    _mk("stress_apply", "stress", "Apply a scenario to exposures", "Your exposure by bucket under a scenario: P&L and percent.",
        (_SCEN, *_EXPO), ("Each bucket is one position shocked by its asset-class decimal.",), _stress_apply_run),
)

ENDPOINTS_BY_ID: dict[str, Endpoint] = {e.id: e for e in ENDPOINTS}

# Monte Carlo work cap per call: paths x steps x the number of simulations the endpoint runs.
MC_BUDGET = 50_000_000
MC_RUNS: dict[str, int] = {
    "heston_mc_price": 1,
    "heston_mc_greeks": 5,
    "heston_strike_curve": 9,
    "heston_vol_of_vol_sweep": 6,
}


def catalogue() -> dict[str, Any]:
    modules = [{"id": mid, "title": title, "count": sum(1 for e in ENDPOINTS if e.module == mid)}
               for mid, title in MODULES]
    return {"modules": modules, "endpoints": [e.schema() for e in ENDPOINTS], "count": len(ENDPOINTS)}


def run_endpoint(endpoint_id: str, raw: Any) -> dict[str, Any]:
    """Validate ``raw`` against the schema, run the endpoint and wrap the output for the UI."""
    as_of = datetime.now(UTC).isoformat()
    endpoint = ENDPOINTS_BY_ID.get(endpoint_id)
    if endpoint is None:
        return {"status": ERROR_STATUS, "endpoint": endpoint_id, "inputs": {},
                "errors": [{"param": "endpoint", "message": "Unknown endpoint."}],
                "outputs": {}, "rows": [], "series": [], "warnings": [], "assumptions": [],
                "source": SOURCE_LOCAL, "as_of": as_of}
    clean, errors = validate_params(endpoint, raw)
    if not errors and endpoint.id in MC_RUNS and "paths" in clean and "steps" in clean:
        work = clean["paths"] * clean["steps"] * MC_RUNS[endpoint.id]
        if work > MC_BUDGET:
            errors.append({"param": "paths", "message": (
                f"Paths x steps x runs is {work:,} for this endpoint; the limit is {MC_BUDGET:,}. "
                "Lower the paths or the steps.")})
    base: dict[str, Any] = {"endpoint": endpoint.id, "module": endpoint.module, "title": endpoint.title,
                            "inputs": clean, "assumptions": list(endpoint.assumptions),
                            "source": endpoint.source, "as_of": as_of}
    if errors:
        return {**base, "status": ERROR_STATUS, "errors": errors, "outputs": {}, "rows": [], "series": [], "warnings": []}
    try:
        body = endpoint.runner(clean)
    except (ValueError, ZeroDivisionError, OverflowError) as exc:
        return {**base, "status": ERROR_STATUS,
                "errors": [{"param": "model", "message": str(exc) or "The model rejected these inputs."}],
                "outputs": {}, "rows": [], "series": [], "warnings": []}
    return {**base, "errors": [], **body}


__all__ = ["ENDPOINTS", "ENDPOINTS_BY_ID", "MODULES", "Endpoint", "Param", "catalogue", "run_endpoint", "validate_params"]
