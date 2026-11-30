"""Pure, network-free maths for the SURF surface catalogue.

Every function here takes already-fetched observations and returns plain
dicts/lists/numbers. A missing observation is ``None`` (a gap), never zero:
the builders in ``surf.py`` pass gaps through unchanged so the UI can show
them as empty cells.
"""

from __future__ import annotations

import csv
import math
from datetime import date
from typing import Any, Iterable, Mapping, Sequence

import numpy as np
import pandas as pd

TRADING_DAYS = 252

# CME/NYMEX month codes, January first.
MONTH_CODES = "FGHJKMNQUVXZ"
MONTH_LABELS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _finite(value: Any) -> float | None:
    """Return ``value`` as a finite float, or None for gaps and non-numbers."""
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _iso(day: Any) -> str:
    return pd.Timestamp(day).date().isoformat()


# ---------------------------------------------------------------- contracts


def contract_symbol(root: str, exchange: str, year: int, month: int) -> str:
    """Yahoo futures symbol for one contract, e.g. ``CLZ26.NYM``."""
    if not 1 <= month <= 12:
        raise ValueError(f"month must be 1..12, got {month}")
    return f"{root}{MONTH_CODES[month - 1]}{year % 100:02d}.{exchange}"


def contract_months(start: date, count: int) -> list[tuple[int, int, str]]:
    """``count`` consecutive (year, month, label) tuples starting at ``start``'s month."""
    out: list[tuple[int, int, str]] = []
    year, month = start.year, start.month
    for _ in range(max(0, count)):
        out.append((year, month, f"{MONTH_LABELS[month - 1]} {year % 100:02d}"))
        month += 1
        if month > 12:
            month = 1
            year += 1
    return out


def grid(
    x_labels: Sequence[str],
    y_labels: Sequence[str],
    values: Mapping[str, Mapping[str, float | None]],
) -> dict[str, Any]:
    """Build a surface grid ``z[iy][ix]`` from ``values[y_label][x_label]``.

    Columns follow ``x_labels`` and rows follow ``y_labels``; any missing
    cell is ``None``. Numeric ``x``/``y`` are ordinal positions so the viz
    kit can place the labels.
    """
    z: list[list[float | None]] = []
    for y in y_labels:
        row = values.get(y, {})
        z.append([_finite(row.get(x)) for x in x_labels])
    return {
        "x": list(range(len(x_labels))),
        "y": list(range(len(y_labels))),
        "x_labels": list(x_labels),
        "y_labels": list(y_labels),
        "z": z,
    }


def cell_count(surface: Mapping[str, Any]) -> tuple[int, int]:
    """Return (finite cells, total cells) of a grid."""
    total = 0
    finite = 0
    for row in surface.get("z", []):
        for value in row:
            total += 1
            if value is not None:
                finite += 1
    return finite, total


def forward_curve(
    closes: Mapping[str, pd.Series],
    labels: Sequence[str],
    dates: Sequence[str],
) -> dict[str, Any]:
    """Settlement grid: y = date (one curve per row), x = contract label.

    ``closes[label]`` is a date-indexed settlement series. Missing contracts
    and missing days stay gaps. ``structure`` describes the front two
    contracts on the latest date with both present: contango when the
    second settles above the first, backwardation when below.
    """
    values: dict[str, dict[str, float | None]] = {}
    for day in dates:
        row: dict[str, float | None] = {}
        for label in labels:
            series = closes.get(label)
            if series is None or series.empty:
                row[label] = None
                continue
            key = pd.Timestamp(day)
            row[label] = _finite(series.loc[key]) if key in series.index else None
        values[day] = row
    surface = grid(list(labels), list(dates), values)
    missing = [label for label in labels if label not in closes or closes[label].empty]
    structure = None
    spread = None
    for day in reversed(list(dates)):
        row = values.get(day, {})
        present = [label for label in labels if row.get(label) is not None]
        if len(present) >= 2:
            spread = row[present[1]] - row[present[0]]
            structure = "contango" if spread > 0 else "backwardation" if spread < 0 else "flat"
            break
    return {
        "surface": surface,
        "missing_contracts": missing,
        "structure": structure,
        "front_spread": spread,
    }


# ------------------------------------------------------------ credit / OAS


def oas_grid(
    series_by_rating: Mapping[str, Mapping[str, float]],
    ratings: Sequence[str],
) -> dict[str, Any]:
    """Option-adjusted spread grid in basis points: y = rating, x = date.

    FRED publishes the ICE BofA OAS series in percent; values are converted
    to basis points (x100). A rating with no observations is an empty row.
    """
    dates = sorted({day for values in series_by_rating.values() for day in values})
    values: dict[str, dict[str, float | None]] = {}
    for rating in ratings:
        raw = series_by_rating.get(rating, {})
        values[rating] = {
            day: (None if _finite(raw.get(day)) is None else float(raw[day]) * 100.0) for day in dates
        }
    return grid(dates, list(ratings), values)


# ----------------------------------------------------------------- spreads


def _joined(series: Mapping[str, Mapping[str, float]]) -> pd.DataFrame:
    frame = pd.DataFrame({name: pd.Series(dict(values), dtype=float) for name, values in series.items()})
    frame.index = pd.to_datetime(frame.index)
    return frame.sort_index()


def crack_321(
    rb_gal: Mapping[str, float], ho_gal: Mapping[str, float], cl_bbl: Mapping[str, float]
) -> dict[str, float]:
    """3-2-1 refining crack in $/bbl: (2 x RBOB + 1 x heating oil) x 42 / 3 minus WTI.

    RBOB and heating oil quotes are $/gal; a date is used only when all three
    legs print that day (no interpolation).
    """
    frame = _joined({"rb": rb_gal, "ho": ho_gal, "cl": cl_bbl}).dropna(how="any")
    out: dict[str, float] = {}
    for day, row in frame.iterrows():
        out[_iso(day)] = float((2.0 * row["rb"] * 42.0 + 1.0 * row["ho"] * 42.0) / 3.0 - row["cl"])
    return out


def crush_board(
    zs_cents: Mapping[str, float], zm_usd: Mapping[str, float], zl_cents: Mapping[str, float]
) -> dict[str, float]:
    """Soybean board crush in $/bu: 0.022 x meal + 0.11 x oil - beans.

    One bushel is 60 lb: 44 lb meal (0.022 short ton at $/short ton) and 11 lb
    oil (at cents/lb). Beans arrive in cents/bu. A date needs all three legs.
    """
    frame = _joined({"zs": zs_cents, "zm": zm_usd, "zl": zl_cents}).dropna(how="any")
    out: dict[str, float] = {}
    for day, row in frame.iterrows():
        out[_iso(day)] = float(0.022 * row["zm"] + 0.11 * row["zl"] - row["zs"] / 100.0)
    return out


def rolling_mean(values: Mapping[str, float], window: int) -> dict[str, float | None]:
    """Trailing mean over ``window`` observations; None until the window fills."""
    out: dict[str, float | None] = {}
    buf: list[float] = []
    for day, value in sorted(values.items()):
        buf.append(float(value))
        if len(buf) > window:
            buf.pop(0)
        out[day] = (sum(buf) / len(buf)) if len(buf) == window else None
    return out


# ------------------------------------------------------------- volatility


def realised_vol_grid(closes: pd.Series, windows: Sequence[int], last_n: int = 252) -> dict[str, Any]:
    """Annualised realised vol (%) per trailing window over the last ``last_n`` days.

    y = window (trading days), x = date. Uses log returns with sample (ddof=1)
    standard deviation; a cell needs a full window of returns, else a gap.
    """
    clean = pd.to_numeric(closes, errors="coerce").dropna()
    clean = clean[clean > 0]
    log_ret = np.log(clean).diff().dropna()
    dates = [_iso(d) for d in clean.index[-last_n:]]
    values: dict[str, dict[str, float | None]] = {}
    for window in windows:
        rolled = log_ret.rolling(window).std(ddof=1) * math.sqrt(TRADING_DAYS) * 100.0
        series = {_iso(d): _finite(v) for d, v in rolled.items()}
        values[f"{window}D"] = {d: series.get(d) for d in dates}
    labels = [f"{w}D" for w in windows]
    latest = {label: (values[label].get(dates[-1]) if dates else None) for label in labels}
    return {"surface": grid(dates, labels, values), "latest": latest, "observations": int(log_ret.shape[0])}


# ------------------------------------------------------------- rates path


def implied_rate(price: float | None) -> float | None:
    """Implied rate in percent from a 100-minus-price futures quote."""
    value = _finite(price)
    return None if value is None else 100.0 - value


def asof_value(series: Mapping[str, float], day: str, max_age_days: int) -> float | None:
    """Latest observation on or before ``day`` no older than ``max_age_days``."""
    candidates = [d for d in series if d <= day]
    if not candidates:
        return None
    best_day = max(candidates)
    age = (date.fromisoformat(day) - date.fromisoformat(best_day)).days
    if age > max_age_days:
        return None
    return _finite(series[best_day])


def cip_forward_points(
    spot: float,
    base_rate_pct: float,
    quote_rate_pct: float,
    tenor_days: int,
    pip: float,
    basis: int = 360,
) -> dict[str, float]:
    """Covered-interest-parity forward for a pair quoted as quote per base.

    F = S x (1 + r_quote x t) / (1 + r_base x t), t = tenor_days / basis (money
    market ACT/360). Returns the forward, and points = (F - S) / pip.
    """
    t = tenor_days / float(basis)
    forward = spot * (1.0 + quote_rate_pct / 100.0 * t) / (1.0 + base_rate_pct / 100.0 * t)
    return {"forward": forward, "points": (forward - spot) / pip}


def xccy_implied_basis(
    spot: float,
    market_forward: float,
    base_rate_pct: float,
    quote_rate_pct: float,
    tenor_days: int = 91,
    basis: int = 360,
) -> dict[str, float]:
    """Cross-currency basis implied by a market forward (basis points, p.a.).

    Covered parity with a basis ``b`` on the base-currency leg reads
    F = S x (1 + r_quote x t) / (1 + (r_base + b) x t). Solving for ``b`` with
    the market forward gives the implied basis. A negative value means the
    base-currency leg's effective rate sits below its FRED/ECB rate, which is
    the same as a market forward above the CIP forward. Rates are ACT/360
    simple rates. Implied, not observed.
    """
    t = tenor_days / float(basis)
    cip_forward = spot * (1.0 + quote_rate_pct / 100.0 * t) / (1.0 + base_rate_pct / 100.0 * t)
    effective_base = (spot * (1.0 + quote_rate_pct / 100.0 * t) / market_forward - 1.0) / t
    basis_decimal = effective_base - base_rate_pct / 100.0
    return {
        "cip_forward": cip_forward,
        "market_forward": market_forward,
        "basis_bp": basis_decimal * 10000.0,
        "deviation": market_forward - cip_forward,
    }


# ------------------------------------------------------------------ risk


def basket_returns(returns: pd.DataFrame) -> pd.Series:
    """Equal-weight daily basket return over the dates every column has."""
    clean = returns.dropna(how="any")
    if clean.empty:
        return pd.Series(dtype=float)
    return clean.mean(axis=1)


def _conf_label(conf: float) -> str:
    return f"{conf * 100:.0f}%"


def historical_var_grid(
    returns: pd.Series,
    confidences: Sequence[float],
    horizons: Sequence[int],
    min_obs: int = 60,
) -> dict[str, Any]:
    """Historical VaR in % of value: y = confidence, x = horizon (days).

    h-day returns are compounded from overlapping daily windows. Loss is
    reported as a positive number. A horizon with fewer than ``min_obs``
    windows is a gap.
    """
    rets = pd.to_numeric(returns, errors="coerce").dropna()
    values: dict[str, dict[str, float | None]] = {}
    for conf in confidences:
        row: dict[str, float | None] = {}
        for h in horizons:
            if len(rets) < h + min_obs - 1:
                row[str(h)] = None
                continue
            compounded = (1.0 + rets).rolling(h).apply(np.prod, raw=True) - 1.0
            sample = compounded.dropna()
            row[str(h)] = None if len(sample) < min_obs else float(-np.quantile(sample.to_numpy(), 1.0 - conf) * 100.0)
        values[_conf_label(conf)] = row
    return grid([str(h) for h in horizons], [_conf_label(c) for c in confidences], values)


def parametric_var_grid(
    returns: pd.Series,
    confidences: Sequence[float],
    horizons: Sequence[int],
    min_obs: int = 60,
) -> dict[str, Any]:
    """Normal-approximation VaR in % of value: (sigma x sqrt(h) x z - mu x h)."""
    from statistics import NormalDist

    rets = pd.to_numeric(returns, errors="coerce").dropna()
    enough = len(rets) >= min_obs
    mu = float(rets.mean()) if enough else 0.0
    sigma = float(rets.std(ddof=1)) if enough else 0.0
    values: dict[str, dict[str, float | None]] = {}
    for conf in confidences:
        z = NormalDist().inv_cdf(conf)
        values[_conf_label(conf)] = {
            str(h): (float((sigma * math.sqrt(h) * z - mu * h) * 100.0) if enough else None) for h in horizons
        }
    return grid([str(h) for h in horizons], [_conf_label(c) for c in confidences], values)


def rolling_beta_grid(asset: pd.Series, bench: pd.Series, windows: Sequence[int], last_n: int = 252) -> dict[str, Any]:
    """Rolling OLS beta: cov(asset, bench) / var(bench) per trailing window.

    y = window (trading days), x = end date over the last ``last_n`` dates.
    """
    frame = pd.concat({"a": asset, "b": bench}, axis=1, sort=True).dropna(how="any")
    dates = [_iso(d) for d in frame.index[-last_n:]]
    values: dict[str, dict[str, float | None]] = {}
    for window in windows:
        cov = frame["a"].rolling(window).cov(frame["b"])
        var = frame["b"].rolling(window).var()
        beta = (cov / var).dropna()
        series = {_iso(d): _finite(v) for d, v in beta.items()}
        values[f"{window}D"] = {d: series.get(d) for d in dates}
    labels = [f"{w}D" for w in windows]
    latest = {label: (values[label].get(dates[-1]) if dates else None) for label in labels}
    return {"surface": grid(dates, labels, values), "latest": latest, "observations": int(len(frame))}


def rolling_drawdown(prices: pd.Series, window: int) -> pd.Series:
    """Worst drawdown inside each trailing window, as a fraction (<= 0).

    For day t, the value is min over s in [t-window+1, t] of
    P_s / max(P_u, u in [t-window+1, s]) - 1: the deepest peak-to-trough fall
    that ends inside the window. Days before the first full window are dropped.
    """
    clean = pd.to_numeric(prices, errors="coerce").dropna()
    arr = clean.to_numpy(dtype=float)
    index: list[Any] = []
    values: list[float] = []
    for t in range(window - 1, len(arr)):
        start = t - window + 1
        peak = -math.inf
        worst = 0.0
        for s in range(start, t + 1):
            peak = max(peak, arr[s])
            worst = min(worst, arr[s] / peak - 1.0)
        index.append(clean.index[t])
        values.append(worst)
    return pd.Series(values, index=index, dtype=float)


def rolling_drawdown_grid(prices: pd.Series, windows: Sequence[int], last_n: int = 252) -> dict[str, Any]:
    """Drawdown (%) grid: y = window (trading days), x = date over the last ``last_n``."""
    values: dict[str, dict[str, float | None]] = {}
    dates: list[str] = []
    worst: dict[str, float | None] = {}
    for window in windows:
        dd = rolling_drawdown(prices, window)
        series = {_iso(d): _finite(v * 100.0) for d, v in dd.items()}
        if not dates:
            dates = sorted(series)[-last_n:]
        values[f"{window}D"] = {d: series.get(d) for d in dates}
        finite = [v for v in series.values() if v is not None]
        worst[f"{window}D"] = min(finite) if finite else None
    labels = [f"{w}D" for w in windows]
    return {"surface": grid(dates, labels, values), "worst": worst}


def pca_decomposition(returns: pd.DataFrame) -> dict[str, Any]:
    """PCA of asset returns on the correlation matrix (complete cases only).

    Returns explained variance ratio, cumulative variance, and loadings with one
    row per asset and one column per component, sorted by variance. The sign of
    each component is fixed so its loadings sum to a non-negative value.
    """
    clean = returns.dropna(how="any")
    n_obs, n_assets = clean.shape
    if n_assets < 2 or n_obs < 30:
        return {"status": "insufficient_data", "observations": int(n_obs), "assets": list(clean.columns)}
    corr = np.corrcoef(clean.to_numpy(dtype=float), rowvar=False)
    eigvals, eigvecs = np.linalg.eigh(corr)
    order = np.argsort(eigvals)[::-1]
    eigvals = np.clip(eigvals[order], 0.0, None)
    eigvecs = eigvecs[:, order]
    for col in range(eigvecs.shape[1]):
        if eigvecs[:, col].sum() < 0:
            eigvecs[:, col] = -eigvecs[:, col]
    total = float(eigvals.sum()) or 1.0
    ratios = eigvals / total
    return {
        "status": "ok",
        "observations": int(n_obs),
        "assets": list(clean.columns),
        "components": [f"PC{i + 1}" for i in range(n_assets)],
        "explained": [float(v) for v in ratios],
        "cumulative": [float(v) for v in np.cumsum(ratios)],
        "loadings": [[float(v) for v in row] for row in eigvecs],
    }


def stress_pnl(
    exposures: Mapping[str, float],
    betas: Mapping[str, float | None],
    scenarios: Mapping[str, float],
) -> dict[str, Any]:
    """Linear scenario P&L: P&L_i = exposure_i x beta_i x benchmark move.

    ``exposures`` are signed market values; ``betas`` come from the lookback
    regression (None means no beta, so that position is a gap, not zero).
    ``scenarios`` maps a scenario name to a benchmark move (e.g. -0.2).
    Output grid: y = scenario, x = position; totals sum the priced positions.
    """
    names = list(exposures)
    values: dict[str, dict[str, float | None]] = {}
    totals: dict[str, float | None] = {}
    for scenario, shock in scenarios.items():
        row: dict[str, float | None] = {}
        total = 0.0
        priced = 0
        for name in names:
            beta = _finite(betas.get(name))
            if beta is None:
                row[name] = None
                continue
            pnl = float(exposures[name]) * beta * float(shock)
            row[name] = pnl
            total += pnl
            priced += 1
        values[scenario] = row
        totals[scenario] = total if priced else None
    return {"surface": grid(names, list(scenarios), values), "totals": totals}


# ------------------------------------------------------------- CSV import

_ALIASES: dict[str, tuple[str, ...]] = {
    "x": ("x", "col", "column", "strike", "moneyness", "date"),
    "y": ("y", "row", "row_key", "rowkey", "dte", "expiry", "tenor", "delta", "rating", "series"),
    "z": ("z", "value", "val", "iv", "vol", "level", "metric"),
}

MAX_IMPORT_ROWS = 5000
MAX_IMPORT_AXIS = 200
MAX_ERRORS = 50
# The preview lists the first parsed data rows of the file (x, y, z and the line they came
# from), not the first grid cells, so the user can check the file against what was read.
PREVIEW_ROWS = 20


def _detect_delimiter(header: str) -> str:
    counts = {d: header.count(d) for d in (",", ";", "\t")}
    best = max(counts, key=lambda d: counts[d])
    return best if counts[best] else ","


# Per-surface column schemas (surface-csv-import). Each surface lists the header names it
# accepts for every axis; the first name is the canonical one shown in messages. Only that
# surface's own synonyms are accepted, so a file with a plain `iv` column is never read as
# a skew (the generic aliases are for files with no schema).
SURFACE_SCHEMAS: dict[str, dict[str, tuple[str, ...]]] = {
    # Implied vol: strike across, days to expiry down, implied vol in the cell.
    "ivol": {
        "x": ("strike",),
        "y": ("dte", "tenor", "expiry"),
        "z": ("iv", "vol", "implied_vol"),
    },
    # Option vol delta: delta across, tenor (days) down, 25-delta skew in the cell.
    "ovdv": {
        "x": ("delta",),
        "y": ("dte", "tenor", "expiry"),
        "z": ("skew",),
    },
    # Generic matrix: column key across, row key down, value in the cell.
    "matrix": {
        "x": ("col_key", "col", "column"),
        "y": ("row_key", "row", "series"),
        "z": ("value", "val"),
    },
    # The remaining catalogue surfaces. x, y and z follow the axis labels the surface draws
    # (SURF_AXES in the UI), so a user file reads exactly like the live grid it replaces.
    "oas": {
        "x": ("date",),
        "y": ("rating",),
        "z": ("oas", "oas_bp", "spread"),
    },
    "forward_curve": {
        "x": ("contract", "contract_month", "month"),
        "y": ("date", "settlement_date", "settle_date"),
        "z": ("settlement", "settle", "price", "close"),
    },
    "crack_crush": {
        "x": ("date",),
        "y": ("series",),
        "z": ("spread", "value"),
    },
    "realised_vol": {
        "x": ("date",),
        "y": ("window", "lookback"),
        "z": ("realised_vol", "realized_vol", "rv", "vol"),
    },
    "realised_vol_roots": {
        "x": ("window", "lookback"),
        "y": ("root", "symbol"),
        "z": ("realised_vol", "realized_vol", "rv", "vol"),
    },
    "policy_path": {
        "x": ("date",),
        "y": ("contract", "contract_month"),
        "z": ("implied_rate", "implied", "rate", "value"),
    },
    "fx_forward_points": {
        "x": ("tenor",),
        "y": ("pair",),
        "z": ("points", "forward_points", "pips"),
    },
    "basket_var": {
        "x": ("horizon", "horizon_days"),
        "y": ("confidence",),
        "z": ("var", "value"),
    },
    "rolling_beta": {
        "x": ("end_date", "date"),
        "y": ("window",),
        "z": ("beta",),
    },
    "rolling_drawdown": {
        "x": ("end_date", "date"),
        "y": ("window",),
        "z": ("drawdown", "worst_drawdown", "value"),
    },
    "pca": {
        "x": ("component",),
        "y": ("asset",),
        "z": ("loading",),
    },
    "stress_pnl": {
        "x": ("position",),
        "y": ("scenario",),
        "z": ("pnl", "value"),
    },
    "ois_basis": {
        "x": ("date",),
        "y": ("tenor",),
        "z": ("basis_bp", "basis", "value"),
    },
    "country_yields": {
        "x": ("month",),
        "y": ("country",),
        "z": ("yield", "yield_pct", "value"),
    },
    "xccy_basis": {
        "x": ("as_of", "date"),
        "y": ("tenor",),
        "z": ("basis_bp", "basis", "value"),
    },
    # Yield curve surfaces (GC3D: tenor across, date down; CRVF: maturity across, date down).
    "gc3d": {
        "x": ("tenor", "maturity"),
        "y": ("date", "as_of"),
        "z": ("yield", "rate", "value"),
    },
    "crvf": {
        "x": ("maturity", "tenor"),
        "y": ("date", "as_of"),
        "z": ("yield", "rate", "value"),
    },
    # Licensed-feed surfaces with no keyless source. The live feed is not needed to read a
    # user's own file, so each one takes a CSV in its own columns (badged USER CSV).
    "vol_cube_equity": {
        "x": ("expiry", "dte", "tenor"),
        "y": ("strike", "moneyness"),
        "z": ("iv", "vol", "implied_vol"),
    },
    "cds_curve": {
        "x": ("tenor", "maturity"),
        "y": ("issuer", "name", "entity"),
        "z": ("spread_bp", "spread", "value"),
    },
    "swaption_vol": {
        "x": ("tenor", "swap_tenor"),
        "y": ("expiry", "option_expiry"),
        "z": ("vol_bp", "normal_vol", "vol", "value"),
    },
    "capfloor_vol": {
        "x": ("strike", "rate"),
        "y": ("maturity", "tenor", "expiry"),
        "z": ("vol", "iv", "value"),
    },
    "credit_transition": {
        "x": ("to_rating", "to", "to_grade"),
        "y": ("from_rating", "from", "from_grade"),
        "z": ("probability", "prob", "value"),
    },
    "recovery_rates": {
        "x": ("year", "study_year", "date"),
        "y": ("seniority", "rank"),
        "z": ("recovery_rate", "recovery", "value"),
    },
}

SCHEMA_TITLES: dict[str, str] = {
    "ivol": "Implied vol surface (strike, dte, iv)",
    "ovdv": "Option vol delta surface (delta, dte, skew)",
    "matrix": "Matrix (row_key, col_key, value)",
    "oas": "OAS by rating (date, rating, oas)",
    "forward_curve": "Forward curve (contract, date, settlement)",
    "crack_crush": "Crack and crush spreads (date, series, spread)",
    "realised_vol": "Realised vol (date, window, vol)",
    "realised_vol_roots": "Realised vol by root (window, root, vol)",
    "policy_path": "Policy path (date, contract, implied_rate)",
    "fx_forward_points": "FX forward points (tenor, pair, points)",
    "basket_var": "Basket VaR (horizon, confidence, var)",
    "rolling_beta": "Rolling beta (end_date, window, beta)",
    "rolling_drawdown": "Rolling drawdown (end_date, window, drawdown)",
    "pca": "Basket PCA loadings (component, asset, loading)",
    "stress_pnl": "Stress P&L (position, scenario, pnl)",
    "ois_basis": "OIS basis proxy (date, tenor, basis_bp)",
    "country_yields": "Sovereign yields (month, country, yield)",
    "xccy_basis": "Cross-currency basis (as_of, tenor, basis_bp)",
    "gc3d": "Yield curve, GC3D (date, tenor, yield)",
    "crvf": "Yield curve, CRVF (date, maturity, yield)",
    "vol_cube_equity": "Equity vol term structure (expiry, strike, iv)",
    "cds_curve": "CDS spread curve (tenor, issuer, spread_bp)",
    "swaption_vol": "Swaption volatility (tenor, expiry, vol_bp)",
    "capfloor_vol": "Cap and floor volatility (strike, maturity, vol)",
    "credit_transition": "Rating transition matrix (to_rating, from_rating, probability)",
    "recovery_rates": "Recovery rate by seniority (year, seniority, recovery_rate)",
}


def _resolve_header(
    fields: Iterable[str], schema: dict[str, tuple[str, ...]] | None = None
) -> tuple[dict[str, int], list[str]]:
    lowered = [f.strip().lower().replace(" ", "_") for f in fields]
    found: dict[str, int] = {}
    used: set[int] = set()
    for axis in ("x", "y", "z"):
        candidates = schema[axis] if schema else _ALIASES[axis]
        for alias in candidates:
            if alias in lowered and lowered.index(alias) not in used:
                found[axis] = lowered.index(alias)
                used.add(found[axis])
                break
    missing = [axis for axis in ("x", "y", "z") if axis not in found]
    return found, missing


def _split(line: str, delim: str) -> list[str]:
    return next(csv.reader([line], delimiter=delim))


def parse_surface_csv(text: str, schema: str | None = None) -> dict[str, Any]:
    """Validate a user CSV and return a grid plus errors with line numbers.

    Accepts comma, semicolon or tab delimiters and header aliases (strike,
    tenor, dte, ... for x; row, expiry, rating, ... for y; value, iv, ... for
    z). Non-numeric z, empty keys, duplicate (x, y) pairs and too many rows or
    axis values are reported per line. A missing (x, y) pair is a gap; nothing
    is coerced to zero.

    ``schema`` names a per-surface column set from ``SURFACE_SCHEMAS`` (for example
    ``ivol`` reads strike, dte and iv). A header that lacks one of those columns is
    an input error that names the missing column. Without a schema the generic
    aliases decide the columns.
    """
    result: dict[str, Any] = {
        "status": "ok",
        "errors": [],
        "surface": None,
        "preview": [],
        "rows": 0,
        "error_count": 0,
        "schema": schema,
    }
    sch: dict[str, tuple[str, ...]] | None = None
    if schema is not None:
        if schema not in SURFACE_SCHEMAS:
            accepted_schemas = ", ".join(sorted(SURFACE_SCHEMAS))
            result.update(
                status="input_error",
                errors=[{"line": 0, "message": f"Unknown CSV schema {schema!r}. Use one of: {accepted_schemas}."}],
                error_count=1,
            )
            return result
        sch = SURFACE_SCHEMAS[schema]
    # Excel writes a UTF-8 byte-order mark; without stripping it the first
    # header name is "﻿x" and the x column is reported as missing.
    # Each kept line carries its physical 1-based line number, so a message names the line
    # the user sees in their editor even when the file has blank lines above it.
    numbered = [
        (number, line)
        for number, line in enumerate((text or "").lstrip("﻿").splitlines(), start=1)
        if line.strip()
    ]
    if not numbered:
        result.update(status="input_error", errors=[{"line": 0, "message": "The file is empty."}], error_count=1)
        return result
    header_no, header_line = numbered[0]
    delim = _detect_delimiter(header_line)
    cols, missing = _resolve_header(_split(header_line, delim), sch)
    if missing:
        if sch is not None:
            wanted = ", ".join(f"{sch[axis][0]} ({axis})" for axis in ("x", "y", "z"))
            names = ", ".join(f"{sch[axis][0]} ({axis})" for axis in missing)
            message = (
                f"Missing column(s): {names}. {SCHEMA_TITLES[schema]} needs: {wanted}. "
                "Listed synonyms for these columns are also accepted."
            )
        else:
            accepted = "; ".join(f"{axis}: {', '.join(names[:4])}" for axis, names in _ALIASES.items())
            message = f"Missing column(s): {', '.join(missing)}. Accepted names: {accepted}."
        result.update(status="input_error", errors=[{"line": header_no, "message": message}], error_count=1)
        return result
    cells: dict[tuple[str, str], float] = {}
    parsed_rows: list[dict[str, Any]] = []
    x_order: list[str] = []
    y_order: list[str] = []
    errors: list[dict[str, Any]] = []
    for data_no, (line_no, raw) in enumerate(numbered[1:], start=1):
        if data_no > MAX_IMPORT_ROWS:
            errors.append({"line": line_no, "message": f"More than {MAX_IMPORT_ROWS} data rows; the rest are ignored."})
            break
        fields = _split(raw, delim)
        if len(fields) <= max(cols.values()):
            errors.append({"line": line_no, "message": "Row has fewer columns than the header."})
            continue
        x_raw = fields[cols["x"]].strip()
        y_raw = fields[cols["y"]].strip()
        z_raw = fields[cols["z"]].strip()
        if not x_raw or not y_raw:
            errors.append({"line": line_no, "message": "Empty x or y key."})
            continue
        z_val = _finite(z_raw)
        if z_val is None:
            errors.append({"line": line_no, "message": f"z is not a finite number: {z_raw!r}."})
            continue
        key = (x_raw, y_raw)
        if key in cells:
            errors.append({"line": line_no, "message": f"Duplicate cell for x={x_raw}, y={y_raw}."})
            continue
        # Check the cap before a new axis value is added, so the 201st value is never drawn
        # as an empty column.
        new_x = x_raw not in x_order
        new_y = y_raw not in y_order
        if (new_x and len(x_order) >= MAX_IMPORT_AXIS) or (new_y and len(y_order) >= MAX_IMPORT_AXIS):
            errors.append({"line": line_no, "message": f"Grid axes are capped at {MAX_IMPORT_AXIS} values."})
            break
        if new_x:
            x_order.append(x_raw)
        if new_y:
            y_order.append(y_raw)
        cells[key] = z_val
        parsed_rows.append({"line": line_no, "x": x_raw, "y": y_raw, "z": z_val})
    result["rows"] = len(cells)
    # The true number of rejected lines; "errors" keeps only the first MAX_ERRORS for display.
    result["error_count"] = len(errors)
    result["errors"] = errors[:MAX_ERRORS]
    if not cells:
        result["status"] = "input_error"
        return result
    values: dict[str, dict[str, float | None]] = {
        y: {x: cells.get((x, y)) for x in x_order} for y in y_order
    }
    result["surface"] = grid(x_order, y_order, values)
    result["preview"] = parsed_rows[:PREVIEW_ROWS]
    return result
