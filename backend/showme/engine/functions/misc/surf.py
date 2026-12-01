"""SURF — Surface Catalogue and computed surfaces.

One function serves every surface that the Surfaces pane can draw:

  catalogue       the grouped list of surfaces, their views and their data tier
  oas             ICE BofA US corporate OAS by rating x date (FRED, keyless)
  forward_curve   futures settlement by contract month x date (yfinance)
  crack_crush     3-2-1 refining crack and soybean board crush, with 21D average
  realised_vol    annualised realised vol by window x date (yfinance)
  realised_vol_roots  latest realised vol by root x window across every commodity root
  policy_path     implied policy rate (100 minus price) by contract x date
  fx_forward_points  CIP forward points by pair x date (FRED spot and rates)
  basket_var      historical and parametric VaR by confidence x horizon
  rolling_beta    rolling beta by window x end date
  rolling_drawdown  worst drawdown inside each window by window x date
  pca             PCA of basket asset returns (scree and loadings)
  stress_pnl      linear scenario P&L by scenario x position
  custom_csv      a user CSV (x, y, z) validated into a grid, labelled USER CSV

Honesty rules: a missing observation is a gap (null), never zero; every
payload carries lineage (sources, as-of, fetch log) and a missing list; a
provider failure returns status provider_unavailable with the reason and no
numbers. Tests replace ``download_closes`` and the FRED adapter, so no test
reaches the network.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import pandas as pd

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions._fred_csv import fred_with_keyless_fallback
from showme.engine.functions.bond._curve_surface import series_from_frame
from showme.engine.functions.misc import _surf_math as m

DEFAULT_SURFACE = "catalogue"
DEFAULT_DAYS = 756
DEFAULT_TIMEOUT = 12.0
_FETCH_CONCURRENCY = 4

# FRED ICE BofA US corporate option-adjusted spread (percent), by rating.
OAS_SERIES: dict[str, str] = {
    "AAA": "BAMLC0A1CAAA",
    "AA": "BAMLC0A2CAA",
    "A": "BAMLC0A3CA",
    "BBB": "BAMLC0A4CBBB",
    "BB": "BAMLH0A1HYBB",
    "B": "BAMLH0A2HYB",
    "CCC": "BAMLH0A3HYC",
}
OAS_RATINGS = list(OAS_SERIES)

# Futures roots: exchange suffix on Yahoo's contract symbols.
FORWARD_ROOTS: dict[str, str] = {"CL": "NYM", "NG": "NYM", "GC": "CMX", "ZC": "CBT", "ZS": "CBT"}
# Continuous front-month symbols used for spreads and realised vol.
CONTINUOUS = {"RB": "RB=F", "HO": "HO=F", "CL": "CL=F", "ZS": "ZS=F", "ZM": "ZM=F", "ZL": "ZL=F"}
REALISED_ROOTS = ("CL", "NG", "GC", "ZC", "ZS", "RB", "HO")

# Policy futures: Fed funds (ZQ, CBT) and 1M SOFR (SR1, CME); implied = 100 - price.
POLICY_ROOTS: dict[str, str] = {"ZQ": "CBT", "SR1": "CME"}

# FX pairs: FRED spot series (quoted as in FRED) and CIP quote / base currencies.
# ``rate_base``/``rate_quote`` name the 3M rate series; USD uses daily DGS3MO.
FX_PAIRS: dict[str, dict[str, Any]] = {
    "EURUSD": {"spot": "DEXUSEU", "base": "EUR", "quote": "USD", "pip": 1e-4},
    "GBPUSD": {"spot": "DEXUSUK", "base": "GBP", "quote": "USD", "pip": 1e-4},
    "AUDUSD": {"spot": "DEXUSAL", "base": "AUD", "quote": "USD", "pip": 1e-4},
    "USDJPY": {"spot": "DEXJPUS", "base": "USD", "quote": "JPY", "pip": 1e-2},
    "USDCAD": {"spot": "DEXCAUS", "base": "USD", "quote": "CAD", "pip": 1e-4},
    "USDCHF": {"spot": "DEXSZUS", "base": "USD", "quote": "CHF", "pip": 1e-4},
}
FX_RATE_SERIES: dict[str, str] = {
    "USD": "DGS3MO",
    "EUR": "IR3TIB01EZM156N",
    "GBP": "IR3TIB01GBM156N",
    "AUD": "IR3TIB01AUM156N",
    "JPY": "IR3TIB01JPM156N",
    "CAD": "IR3TIB01CAM156N",
    "CHF": "IR3TIB01CHM156N",
}
# Tenor grid (pair x tenor). Tenor in days on the ACT/360 money-market basis.
# Keyless FRED has US constant-maturity Treasury yields at 1M, 3M, 6M and 1Y. The only
# non-US short rate on FRED here is the 3M OECD series above, so a non-USD leg has no
# 1M, 6M or 1Y rate: those cells are gaps (null), never zeros.
FX_TENORS: dict[str, int] = {"1M": 30, "3M": 91, "6M": 182, "1Y": 365}
FX_TENOR_RATE_SERIES: dict[str, dict[str, str]] = {
    "1M": {"USD": "DGS1MO"},
    "3M": dict(FX_RATE_SERIES),
    "6M": {"USD": "DGS6MO"},
    "1Y": {"USD": "DGS1"},
}
FX_TENOR_DEFAULT_GRID = "date"

# OIS basis proxy: constant-maturity Treasury yields (FRED DGS, bond-equivalent) minus SOFR.
# DGS series are used, not DTB bill series, which FRED publishes on a discount basis.
SOFR_SERIES = "SOFR"
OIS_BILL_SERIES: dict[str, str] = {"1M": "DGS1MO", "3M": "DGS3MO", "6M": "DGS6MO", "1Y": "DGS1"}
# Money-market rates quoted on ACT/365 (bond-equivalent UST, GBP, JPY, AUD, CAD) are
# converted to ACT/360 before the 91-day accrual used by the implied basis.
XCCY_ACT365_CURRENCIES = frozenset({"USD", "GBP", "JPY", "AUD", "CAD"})
OIS_MAX_BILL_AGE_DAYS = 4
OIS_WINDOW_DATES = 260

# Long-term government bond yields by country: code -> (name, FRED series).
COUNTRY_YIELD_SERIES: dict[str, tuple[str, str]] = {
    "US": ("United States", "DGS10"),
    "DE": ("Germany", "IRLTLT01DEM156N"),
    "GB": ("United Kingdom", "IRLTLT01GBM156N"),
    "FR": ("France", "IRLTLT01FRM156N"),
    "IT": ("Italy", "IRLTLT01ITM156N"),
    "JP": ("Japan", "IRLTLT01JPM156N"),
    "CA": ("Canada", "IRLTLT01CAM156N"),
    "AU": ("Australia", "IRLTLT01AUM156N"),
}
COUNTRY_YIELD_MONTHS = 60
XCCY_TENOR_DAYS = 91

CONFIDENCES = (0.90, 0.95, 0.99)
HORIZONS = (1, 5, 10, 20)
ROLL_WINDOWS = (21, 63, 126, 252)
VOL_WINDOWS = (21, 63, 126)
# A root whose latest close is older than this many calendar days is a stale series, not a value.
_ROOT_STALE_DAYS = 14
DEFAULT_SCENARIOS: dict[str, float] = {
    "Benchmark -10%": -0.10,
    "Benchmark -20%": -0.20,
    "Benchmark -30%": -0.30,
    "Benchmark +10%": 0.10,
}

CATEGORIES = ("Volatility", "Rates", "Credit", "Commodities", "FX", "Risk", "Custom")
VIEW_IDS = ("3d", "heat", "lines", "table")

# id, title, category, description, views, tier, source, deep-link function, needs
CATALOGUE: list[dict[str, Any]] = [
    {"id": "gc3d", "title": "Yield curve surface (tenor x date)", "category": "Rates", "description": "US Treasury par yields by tenor and date.", "views": ["3d", "heat", "lines", "table"], "tier": "live", "source": "FRED DGS* (keyless)", "function": "GC3D", "needs": None},
    {"id": "crvf", "title": "Yield curve (single date)", "category": "Rates", "description": "Current curve shape with spreads.", "views": ["lines", "table"], "tier": "live", "source": "FRED DGS* (keyless)", "function": "CRVF", "needs": None},
    {"id": "policy_path", "title": "Implied policy path (contract x date)", "category": "Rates", "description": "Fed funds and 1M SOFR futures, implied rate = 100 minus price.", "views": ["heat", "lines", "table"], "tier": "computed", "source": "Yahoo futures (keyless, coverage varies)", "function": "SURF", "needs": None},
    {"id": "oas", "title": "Corporate OAS (rating x date)", "category": "Credit", "description": "ICE BofA option-adjusted spreads by rating, in basis points. Not CDS.", "views": ["3d", "heat", "lines", "table"], "tier": "live", "source": "FRED BAML OAS (keyless)", "function": "SURF", "needs": None},
    {"id": "ivol", "title": "Equity implied vol (strike x expiry)", "category": "Volatility", "description": "Option chain implied vol surface and skew.", "views": ["3d", "heat", "lines", "table"], "tier": "live", "source": "Option chains (keyless)", "function": "IVOL", "needs": None},
    {"id": "ovdv", "title": "FX option vol (delta x tenor)", "category": "Volatility", "description": "FX vol by delta and tenor, reference or user inputs.", "views": ["heat", "table"], "tier": "reference", "source": "Reference model or user inputs", "function": "OVDV", "needs": "A vendor OTC vol feed for live quotes"},
    {"id": "gex", "title": "Greeks and gamma exposure by strike", "category": "Volatility", "description": "Gamma exposure across strikes for one underlying.", "views": ["lines", "table"], "tier": "live", "source": "Option chains (keyless)", "function": "GEX", "needs": None},
    {"id": "realised_vol", "title": "Realised vol (window x date)", "category": "Volatility", "description": "Annualised realised vol of futures roots by window.", "views": ["3d", "heat", "lines", "table"], "tier": "computed", "source": "Yahoo futures (keyless)", "function": "SURF", "needs": None},
    {"id": "realised_vol_roots", "title": "Realised vol (root x window)", "category": "Volatility", "description": "Latest annualised realised vol of every commodity root by trailing window. Roots without history are gaps.", "views": ["heat", "table"], "tier": "computed", "source": "Yahoo front-month futures (keyless)", "function": "SURF", "needs": None},
    {"id": "forward_curve", "title": "Commodity forward curve (contract x date)", "category": "Commodities", "description": "Settlement by contract month. Missing months are gaps.", "views": ["3d", "heat", "lines", "table"], "tier": "computed", "source": "Yahoo futures (keyless, coverage varies)", "function": "SURF", "needs": None},
    {"id": "crack_crush", "title": "Crack and crush spreads", "category": "Commodities", "description": "3-2-1 refining crack and soybean board crush with 21D average.", "views": ["lines", "table"], "tier": "computed", "source": "Yahoo continuous futures (keyless)", "function": "SURF", "needs": None},
    {"id": "fx_forward_points", "title": "FX forward points (pair x tenor)", "category": "FX", "description": "CIP-derived forward points (covered interest parity) by pair and tenor (1M, 3M, 6M, 1Y) at the latest date; non-USD legs have 3M only, so other tenors are gaps. Pair x date at 3M is also available.", "views": ["heat", "lines", "table"], "tier": "computed", "source": "FRED spot and rates (keyless; US tenors, 3M for other legs)", "function": "SURF", "needs": None},
    {"id": "basket_var", "title": "Basket VaR (confidence x horizon)", "category": "Risk", "description": "Historical and parametric VaR of an equal-weight basket.", "views": ["3d", "heat", "table"], "tier": "computed", "source": "Yahoo daily history (keyless)", "function": "SURF", "needs": None},
    {"id": "rolling_beta", "title": "Rolling beta (window x date)", "category": "Risk", "description": "Rolling beta of a basket against a benchmark.", "views": ["3d", "heat", "lines", "table"], "tier": "computed", "source": "Yahoo daily history (keyless)", "function": "SURF", "needs": None},
    {"id": "rolling_drawdown", "title": "Rolling drawdown (window x date)", "category": "Risk", "description": "Worst peak-to-trough fall inside each window.", "views": ["heat", "lines", "table"], "tier": "computed", "source": "Yahoo daily history (keyless)", "function": "SURF", "needs": None},
    {"id": "pca", "title": "Basket PCA (scree and loadings)", "category": "Risk", "description": "Explained variance and asset loadings of basket returns.", "views": ["heat", "lines", "table"], "tier": "computed", "source": "Yahoo daily history (keyless)", "function": "SURF", "needs": None},
    {"id": "stress_pnl", "title": "Scenario P&L (scenario x position)", "category": "Risk", "description": "Linear stress P&L from betas and your position values.", "views": ["heat", "table"], "tier": "computed", "source": "Yahoo daily history plus your positions", "function": "SURF", "needs": "Your positions"},
    {"id": "custom_csv", "title": "Your CSV surface (x, y, z)", "category": "Custom", "description": "Import a CSV. Shown as USER CSV, never as live data.", "views": ["3d", "heat", "lines", "table"], "tier": "user", "source": "USER CSV", "function": "SURF", "needs": "A CSV file"},
    {"id": "vol_cube_equity", "title": "Equity vol term structure", "category": "Volatility", "description": "Not yet served by a keyless provider.", "views": [], "tier": "unavailable", "source": None, "function": None, "needs": "Licensed option-quote feed (for example Databento OPRA)"},
    {"id": "cds_curve", "title": "CDS spread curve", "category": "Credit", "description": "Not served by a keyless provider; OAS above is not a CDS.", "views": [], "tier": "unavailable", "source": None, "function": None, "needs": "Licensed CDS quote feed"},
    {"id": "ois_basis", "title": "OIS basis proxy (tenor x date)", "category": "Rates", "description": "Constant-maturity Treasury yields minus SOFR in basis points. A labelled proxy, not a tenor-matched OIS basis.", "views": ["heat", "lines", "table"], "tier": "computed", "source": "FRED SOFR and DGS constant-maturity Treasury yields (keyless)", "function": "SURF", "needs": None},
    {"id": "country_yields", "title": "Sovereign 10Y yields (country x month)", "category": "Rates", "description": "Long-term government bond yields for eight countries; US daily value, others OECD monthly.", "views": ["heat", "lines", "table"], "tier": "live", "source": "FRED OECD IRLTLT01 and DGS10 (keyless)", "function": "SURF", "needs": None},
    {"id": "xccy_basis", "title": "Cross-currency basis, implied (pair)", "category": "FX", "description": "3M basis implied by covered interest parity from your market forward and FRED rates. Labelled implied.", "views": ["table"], "tier": "computed", "source": "FRED spot and 3M rates plus your forward (keyless)", "function": "SURF", "needs": "Your 3M market forward quote"},
    {"id": "swaption_vol", "title": "Swaption volatility (expiry x tenor)", "category": "Volatility", "description": "No free keyless source; no numbers are generated.", "views": [], "tier": "unavailable", "source": None, "function": None, "needs": "Licensed swaption quote feed (for example a broker or exchange vol service)"},
    {"id": "capfloor_vol", "title": "Cap and floor volatility (strike x maturity)", "category": "Volatility", "description": "No free keyless source; no numbers are generated.", "views": [], "tier": "unavailable", "source": None, "function": None, "needs": "Licensed cap and floor quote feed"},
    {"id": "credit_transition", "title": "Rating transition matrix", "category": "Credit", "description": "Annual rating migration. Published agency study tables are not bundled; no matrix is generated.", "views": [], "tier": "unavailable", "source": None, "function": None, "needs": "Licensed rating-agency transition study"},
    {"id": "recovery_rates", "title": "Recovery rate by seniority", "category": "Credit", "description": "Default recovery by seniority. Not bundled from agency studies; no values are generated.", "views": [], "tier": "unavailable", "source": None, "function": None, "needs": "Licensed default and recovery study"},
]

_METHOD = {
    "oas": "FRED ICE BofA US corporate option-adjusted spreads by rating, converted from percent to basis points. OAS is not a CDS spread.",
    "forward_curve": "Daily settlement for each listed contract month (Yahoo symbol root + month code + year + exchange). Missing contracts are gaps and listed.",
    "crack_crush": "3-2-1 crack = (2 x RBOB + heating oil) x 42 / 3 - WTI ($/bbl). Board crush = 0.022 x meal + 0.11 x oil - beans ($/bu). Continuous front-month series; roll dates are not adjusted.",
    "realised_vol": "Annualised standard deviation of daily log returns over each trailing window, times sqrt(252).",
    "realised_vol_roots": "Each commodity root's front-month continuous series (Yahoo ROOT=F), fetched on its own. Per root: annualised standard deviation of daily log returns over each trailing window, times sqrt(252), latest value only. Roots with no usable history, or whose latest close is older than 14 days, are gap rows named in missing, never zeros. Rolls are not adjusted, so a root's window can straddle a contract roll.",
    "policy_path": "Implied rate = 100 minus the settlement price of each listed contract. A risk-neutral read, not a forecast. implied_move_bp is each contract's latest implied rate minus the front contract's, in basis points.",
    "ois_basis": "Proxy only. Each row is a constant-maturity Treasury yield (1M DGS1MO, 3M DGS3MO, 6M DGS6MO, 1Y DGS1, bond-equivalent) minus SOFR, in basis points, on each date where SOFR is published; a Treasury value is used only if it is at most 4 days old. SOFR is an overnight act/360 rate, so this is not a tenor-matched OIS basis.",
    "country_yields": "Long-term government bond yields. US is the 10Y Treasury (DGS10), the last daily value of each month. Other countries are OECD monthly values (IRLTLT01 series). Each cell is a month; months with no value are gaps.",
    "xccy_basis": "Implied cross-currency basis. Spot and 3M rates come from FRED. Your market 3M forward F gives b from F = S x (1 + r_quote x t) / (1 + (r_base + b) x t), t = 91/360. Rates quoted on ACT/365 (USD, GBP, JPY, AUD, CAD) are converted to ACT/360 first. Negative basis means the base leg's effective rate is below its FRED rate. Implied from your quote, not an observed basis.",
    "fx_forward_points": "Covered interest parity on the ACT/360 money-market basis: F = S x (1 + r_quote x t) / (1 + r_base x t); points = (F - S) / pip, t = tenor days / 360 (1M 30, 3M 91, 6M 182, 1Y 365). grid=tenor gives the latest date by tenor; grid=date gives the 3M pair x date history. Every cell is CIP derived, not a quoted forward. US Treasury rates are bond-equivalent (ACT/365) and are used as published, so points are about 1.4 percent larger than an exact ACT/360 rate would give. Rates are the latest value no older than 45 days.",
    "basket_var": "Equal-weight daily basket. Historical: quantile of overlapping h-day compounded returns. Parametric: normal approximation. Loss shown as a positive percent of value.",
    "rolling_beta": "OLS beta = cov(asset, benchmark) / var(benchmark) over each trailing window of daily returns.",
    "rolling_drawdown": "Worst peak-to-trough fall ending inside each trailing window, measured on the equal-weight daily-rebalanced basket index built from adjusted closes (dividends and splits applied).",
    "pca": "Eigen-decomposition of the correlation matrix of complete-case daily returns.",
    "stress_pnl": "P&L = position value x beta x benchmark move. Betas from the lookback regression; a position without a beta is a gap.",
    "custom_csv": "User-supplied grid, validated per line. Shown as USER CSV, never as market data.",
}

_FIELDS = {
    "surface": "Grid of values: z[y][x], with x_labels and y_labels.",
    "lineage": "Sources, as-of date, row counts and the fetch log.",
    "missing": "Requested items with no data (gaps, not zeros).",
    "status": "ok, provider_unavailable or input_error.",
}


def _fx_tenors(raw: Any) -> list[str]:
    """Requested tenors in canonical order; unknown names are ignored, empty means all."""
    if isinstance(raw, (list, tuple)):
        parts = [str(x) for x in raw]
    else:
        parts = str(raw or "").replace(";", ",").split(",")
    wanted = {part.strip().upper() for part in parts if part.strip()}
    chosen = [t for t in FX_TENORS if t in wanted]
    return chosen or list(FX_TENORS)


def _days(raw: Any, default: int) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        value = default
    return max(60, min(value, 3650))


def _symbols(raw: Any, default: str) -> list[str]:
    text = str(raw or default)
    seen: list[str] = []
    for part in text.replace(";", ",").split(","):
        sym = part.strip().upper()
        if sym and sym not in seen:
            seen.append(sym)
    return seen[:12]


def _positions(raw: Any) -> dict[str, float]:
    out: dict[str, float] = {}
    for part in str(raw or "").replace(";", ",").split(","):
        if ":" not in part:
            continue
        sym, _, value = part.partition(":")
        try:
            amount = float(value)
        except ValueError:
            continue
        if math.isfinite(amount) and sym.strip():
            out[sym.strip().upper()] = amount
    return out


def download_closes(symbols: list[str], days: int, timeout: float) -> dict[str, pd.Series]:
    """Daily adjusted closes per symbol from yfinance; a failed symbol is absent."""
    out: dict[str, pd.Series] = {}
    try:
        import yfinance as yf
    except Exception:  # noqa: BLE001 - yfinance missing means no live data
        return out
    for sym in symbols:
        try:
            frame = yf.download(sym, period=f"{max(days, 5)}d", interval="1d", progress=False,
                                threads=False, timeout=timeout, auto_adjust=True)
        except Exception:  # noqa: BLE001
            continue
        if frame is None or frame.empty:
            continue
        close = frame["Close"] if "Close" in frame else frame.get("close")
        if close is None:
            continue
        if isinstance(close, pd.DataFrame):
            close = close.iloc[:, 0]
        series = pd.to_numeric(close, errors="coerce").dropna()
        if series.empty:
            continue
        index = pd.to_datetime(series.index)
        if index.tz is not None:
            index = index.tz_localize(None)
        series.index = index
        out[sym] = series.groupby(level=0).last().sort_index()
    return out


def _iso_dates(series_map: dict[str, pd.Series], last_n: int) -> list[str]:
    dates = sorted({d for s in series_map.values() for d in s.index})
    return [pd.Timestamp(d).date().isoformat() for d in dates[-last_n:]]


@FunctionRegistry.register
class SURFFunction(BaseFunction):
    """SURF — the surface catalogue and every computed surface behind it."""

    code = "SURF"
    name = "Surface Catalogue"
    category = "misc"
    description = "Grouped catalogue of every surface showMe draws, plus computed surfaces from keyless data."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        surface = str(params.get("surface") or DEFAULT_SURFACE).strip().lower()
        timeout = float(params.get("provider_timeout", DEFAULT_TIMEOUT))
        if surface == DEFAULT_SURFACE:
            return self._catalogue()
        builders = {
            "oas": self._oas,
            "forward_curve": self._forward_curve,
            "crack_crush": self._crack_crush,
            "realised_vol": self._realised_vol,
            "realised_vol_roots": self._realised_vol_roots,
            "policy_path": self._policy_path,
            "fx_forward_points": self._fx_forward_points,
            "basket_var": self._basket_var,
            "rolling_beta": self._rolling_beta,
            "rolling_drawdown": self._rolling_drawdown,
            "pca": self._pca,
            "stress_pnl": self._stress_pnl,
            "custom_csv": self._custom_csv,
            "ois_basis": self._ois_basis,
            "country_yields": self._country_yields,
            "xccy_basis": self._xccy_basis,
        }
        builder = builders.get(surface)
        if builder is None:
            known = ", ".join(["catalogue", *builders])
            return FunctionResult(
                code=self.code, instrument=None,
                data={"status": "input_error", "reason": f"Unknown surface {surface!r}.",
                      "surface": surface, "next_actions": [f"Choose one of: {known}."]},
                warnings=[f"Unknown surface {surface!r}."],
            )
        try:
            return await builder(params, timeout)
        except Exception as exc:  # noqa: BLE001 - a builder failure is a provider state, not a crash
            reason = f"{surface} could not be computed: {type(exc).__name__}."
            return self._unavailable(surface, reason, [])

    # ------------------------------------------------------------ envelope

    def _catalogue(self) -> FunctionResult:
        groups = [
            {"category": cat, "surfaces": [dict(s) for s in CATALOGUE if s["category"] == cat]}
            for cat in CATEGORIES
        ]
        counts = {"live": 0, "computed": 0, "reference": 0, "user": 0, "unavailable": 0}
        for item in CATALOGUE:
            counts[item["tier"]] = counts.get(item["tier"], 0) + 1
        return FunctionResult(
            code=self.code, instrument=None,
            data={
                "status": "ok",
                "surface": "catalogue",
                "categories": list(CATEGORIES),
                "groups": groups,
                "surfaces": [dict(s) for s in CATALOGUE],
                "counts": counts,
                "views": list(VIEW_IDS),
                "summary": {"source_mode": "catalogue", "as_of": None, "points": 0, "surfaces": len(CATALOGUE)},
                "methodology": "Catalogue of every surface showMe can draw, with its data tier and the views it supports. Unavailable surfaces name the feed they need.",
                "field_dictionary": {
                    "tier": "live (provider series), computed (derived from keyless history), reference (labelled model), user (your CSV), unavailable (no keyless source).",
                    "views": "Views this surface supports: 3d, heat, lines, table.",
                    "function": "Pane that owns the surface; SURF panes are computed here.",
                },
                "rows": [],
                "next_actions": ["Select a surface to draw it."],
            },
            sources=[],
            warnings=[],
            metadata={"live": False, "data_mode": "reference"},
        )

    def _unavailable(self, surface: str, reason: str, missing: list[str], fetch_log: list[dict[str, Any]] | None = None) -> FunctionResult:
        return FunctionResult(
            code=self.code, instrument=None,
            data={
                "status": "provider_unavailable",
                "reason": reason,
                "surface": surface,
                "surface_grid": None,
                "missing": missing,
                "lineage": {"sources": [], "as_of": None, "rows": 0, "fetch_log": fetch_log or []},
                "summary": {"source_mode": "unavailable", "as_of": None, "points": 0},
                "methodology": _METHOD.get(surface, ""),
                "field_dictionary": _FIELDS,
                "next_actions": ["Retry later; the provider did not return usable observations.",
                                 "Check the keyless provider or widen the window."],
            },
            sources=[],
            warnings=[reason],
            metadata={"live": False, "data_mode": "unavailable", "surface": surface},
        )

    def _ok(
        self,
        surface: str,
        title: str,
        unit: str,
        grid_data: dict[str, Any],
        *,
        sources: list[str],
        as_of: str | None,
        missing: list[str],
        fetch_log: list[dict[str, Any]],
        warnings: list[str],
        extra: dict[str, Any] | None = None,
        source_label: str | None = None,
    ) -> FunctionResult:
        finite, total = m.cell_count(grid_data)
        payload: dict[str, Any] = {
            "status": "ok" if finite else "provider_unavailable",
            "surface": surface,
            "title": title,
            "unit": unit,
            "surface_grid": grid_data,
            "missing": missing,
            "lineage": {
                "sources": sources,
                "source_label": source_label or ", ".join(sources),
                "as_of": as_of,
                "rows": finite,
                "cells": total,
                "fetch_log": fetch_log,
            },
            "summary": {"source_mode": "fred" if surface in {"oas", "country_yields"} else "computed",
                        "as_of": as_of, "points": finite, "cells": total},
            "methodology": _METHOD.get(surface, ""),
            "field_dictionary": _FIELDS,
            "next_actions": ["Gaps are missing observations; they are not zeros."] if missing else [],
        }
        # Top-level as_of and points mirror summary so the card slots and the
        # pane header read the same observation time as the lineage block.
        payload["as_of"] = as_of
        payload["points"] = finite
        if extra:
            payload.update(extra)
        if not finite:
            payload["reason"] = "No finite observation was returned for this surface."
        return FunctionResult(
            code=self.code, instrument=None,
            data=payload,
            sources=sources,
            warnings=[*warnings],
            metadata={"live": bool(finite), "data_mode": "live" if finite else "unavailable", "surface": surface},
        )

    # ------------------------------------------------------------- fetchers

    async def _fetch_fred(self, ids: dict[str, str], days: int, timeout: float, log: list[dict[str, Any]]) -> dict[str, dict[str, float]]:
        fred = fred_with_keyless_fallback(self.deps.fred, client=getattr(self, "_http_client", None))
        start = (datetime.now(UTC) - timedelta(days=days)).strftime("%Y-%m-%d")

        async def one(name: str, sid: str) -> tuple[str, dict[str, float]]:
            began = time.perf_counter()
            try:
                frame = await asyncio.wait_for(fred.series(sid, start=start), timeout=timeout)
                values = series_from_frame(frame)
                ok = bool(values)
                err = None if ok else "no observations"
            except Exception as exc:  # noqa: BLE001
                values, ok, err = {}, False, type(exc).__name__
            log.append({"source": "fred", "target": sid, "ok": ok, "rows": len(values),
                        "ms": round((time.perf_counter() - began) * 1000, 1), "error": err})
            return name, values

        results = await asyncio.gather(*(one(n, s) for n, s in ids.items()))
        return {name: values for name, values in results if values}

    async def _fetch_closes(self, symbols: list[str], days: int, timeout: float, log: list[dict[str, Any]]) -> dict[str, pd.Series]:
        """Fetch each symbol on its own (bounded concurrency) with its own timing.

        One symbol per download keeps the fetch log honest: every row carries
        the time that symbol took, and a slow or failed symbol cannot hide
        the others.
        """
        gate = asyncio.Semaphore(_FETCH_CONCURRENCY)

        async def one(sym: str) -> tuple[str, pd.Series | None, float, str | None]:
            began = time.perf_counter()
            async with gate:
                try:
                    got = await asyncio.to_thread(download_closes, [sym], days, timeout)
                    err = None
                except Exception as exc:  # noqa: BLE001
                    got, err = {}, type(exc).__name__
            ms = round((time.perf_counter() - began) * 1000, 1)
            return sym, (got.get(sym) if isinstance(got, dict) else None), ms, err

        results = await asyncio.gather(*(one(s) for s in symbols))
        series: dict[str, pd.Series] = {}
        for sym, found, _ms, _err in results:
            if found is not None and len(found):
                series[sym] = found
        for sym, found, ms, err in results:
            log.append({"source": "yfinance", "target": sym, "ok": sym in series,
                        "rows": int(len(series[sym])) if sym in series else 0, "ms": ms,
                        "error": None if sym in series else (err or "no data")})
        return series

    # ------------------------------------------------------------ builders

    async def _oas(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        days = _days(params.get("days"), 730)
        log: list[dict[str, Any]] = []
        raw = await self._fetch_fred(OAS_SERIES, days, timeout, log)
        if not raw:
            return self._unavailable("oas", "FRED returned no OAS observations.", list(OAS_RATINGS), log)
        surface = m.oas_grid(raw, OAS_RATINGS)
        missing = [r for r in OAS_RATINGS if r not in raw]
        as_of = surface["x_labels"][-1] if surface["x_labels"] else None
        return self._ok("oas", "Corporate OAS by rating (bp)", "bp", surface,
                        sources=["fred"], as_of=as_of, missing=missing, fetch_log=log,
                        warnings=[f"No FRED observations for {', '.join(missing)}."] if missing else [],
                        source_label="FRED ICE BofA OAS (keyless)")

    async def _forward_curve(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        root = str(params.get("root") or "CL").strip().upper()
        if root not in FORWARD_ROOTS:
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": f"root must be one of {', '.join(FORWARD_ROOTS)}.",
                                        "next_actions": ["Choose a supported root."]}, warnings=[])
        exchange = FORWARD_ROOTS[root]
        months = m.contract_months(datetime.now(UTC).date(), 12)
        symbols = {m.contract_symbol(root, exchange, y, mo): label for y, mo, label in months}
        log: list[dict[str, Any]] = []
        closes_raw = await self._fetch_closes(list(symbols), 180, timeout, log)
        closes = {symbols[sym]: series for sym, series in closes_raw.items()}
        labels = [label for _, _, label in months]
        dates = _iso_dates(closes, 30) if closes else []
        if not dates:
            return self._unavailable("forward_curve", f"No {root} contract returned settlements.", labels, log)
        curve = m.forward_curve(closes, labels, dates)
        missing = curve["missing_contracts"]
        extra = {"structure": curve["structure"], "front_spread": curve["front_spread"], "root": root,
                 "missing_contracts": missing}
        warn = [f"Contracts with no data (gaps): {', '.join(missing)}."] if missing else []
        return self._ok("forward_curve", f"{root} forward curve (settlement by contract x date)", "$",
                        curve["surface"], sources=["yfinance"], as_of=dates[-1], missing=missing,
                        fetch_log=log, warnings=warn, extra=extra,
                        source_label=f"Yahoo {root} futures {exchange} (keyless)")

    async def _crack_crush(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        kind = str(params.get("spread") or "crack321").strip().lower()
        days = _days(params.get("days"), 730)
        log: list[dict[str, Any]] = []
        if kind == "crush":
            symbols = [CONTINUOUS["ZS"], CONTINUOUS["ZM"], CONTINUOUS["ZL"]]
        else:
            kind = "crack321"
            symbols = [CONTINUOUS["RB"], CONTINUOUS["HO"], CONTINUOUS["CL"]]
        closes = await self._fetch_closes(symbols, days, timeout, log)
        legs = [s for s in symbols if s not in closes]
        if legs:
            return self._unavailable("crack_crush", f"Missing futures legs: {', '.join(legs)}.", legs, log)
        dicts = [{_iso(d): float(v) for d, v in closes[s].items()} for s in symbols]
        if kind == "crush":
            spread = m.crush_board(*dicts)
            name, unit = "Soybean board crush ($/bu)", "$/bu"
        else:
            spread = m.crack_321(*dicts)
            name, unit = "3-2-1 refining crack ($/bbl)", "$/bbl"
        if not spread:
            return self._unavailable("crack_crush", "The legs share no common trading day.", [], log)
        avg = m.rolling_mean(spread, 21)
        dates = sorted(spread)[-504:]
        surface = m.grid(dates, [name, "21D average"],
                         {name: {d: spread.get(d) for d in dates}, "21D average": {d: avg.get(d) for d in dates}})
        return self._ok("crack_crush", name, unit, surface, sources=["yfinance"], as_of=dates[-1] if dates else None,
                        missing=[], fetch_log=log, warnings=[],
                        extra={"spread": kind, "contract_basis": "continuous front-month, rolls not adjusted"},
                        source_label="Yahoo continuous futures (keyless)")

    async def _realised_vol(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        root = str(params.get("root") or "CL").strip().upper()
        if root not in REALISED_ROOTS:
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": f"root must be one of {', '.join(REALISED_ROOTS)}.",
                                        "next_actions": ["Choose a supported root."]}, warnings=[])
        sym = f"{root}=F"
        log: list[dict[str, Any]] = []
        closes = await self._fetch_closes([sym], 520, timeout, log)
        if sym not in closes:
            return self._unavailable("realised_vol", f"No history for {sym}.", [sym], log)
        result = m.realised_vol_grid(closes[sym], VOL_WINDOWS, last_n=252)
        dates = [d for d in result["surface"]["x_labels"]]
        return self._ok("realised_vol", f"{root} realised volatility (window x date, %)", "%", result["surface"],
                        sources=["yfinance"], as_of=dates[-1] if dates else None, missing=[], fetch_log=log,
                        warnings=[], extra={"latest": result["latest"], "root": root,
                                            "observations": result["observations"]},
                        source_label=f"Yahoo {sym} daily (keyless)")

    async def _realised_vol_roots(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        """Latest realised vol for every commodity root, by trailing window (root x window).

        Each root is fetched on its own and reduced with the same realised-vol math
        as the single-root surface. A root with no usable history is a gap row and is
        named in ``missing``; it is never shown as zero.
        """
        labels = [f"{w}D" for w in VOL_WINDOWS]
        log: list[dict[str, Any]] = []
        closes = await self._fetch_closes([f"{root}=F" for root in REALISED_ROOTS], 520, timeout, log)
        cutoff = (datetime.now(UTC).date() - timedelta(days=_ROOT_STALE_DAYS)).isoformat()
        values: dict[str, dict[str, float | None]] = {}
        as_of_by_root: dict[str, str] = {}
        missing: list[str] = []
        stale: list[tuple[str, str]] = []  # (root, last close) for series older than the cutoff
        for root in REALISED_ROOTS:
            series = closes.get(f"{root}=F")
            if series is None:
                missing.append(root)
                continue
            result = m.realised_vol_grid(series, VOL_WINDOWS, last_n=252)
            dates = result["surface"]["x_labels"]
            latest = result["latest"]
            if not dates or all(latest.get(label) is None for label in labels):
                missing.append(root)  # too short for even the shortest window
                continue
            if dates[-1] < cutoff:
                # A dead or delisted series would otherwise show an old value as "latest".
                missing.append(root)
                stale.append((root, dates[-1]))
                continue
            values[root] = {label: latest.get(label) for label in labels}
            as_of_by_root[root] = dates[-1]
        surface = m.grid(labels, list(REALISED_ROOTS), values)
        finite, _total = m.cell_count(surface)
        if not finite:
            return self._unavailable("realised_vol_roots",
                                     "No commodity root returned recent, sufficient history for realised vol.",
                                     missing, log)
        as_of = max(as_of_by_root.values())
        stale_roots = [root for root, _last in stale]
        short = [root for root in missing if root not in stale_roots]
        warn: list[str] = []
        if short:
            warn.append(f"No usable history for {', '.join(short)}; those rows are gaps, not zeros.")
        if stale:
            named = "; ".join(f"{root} (last close {last})" for root, last in stale)
            warn.append(f"Latest close older than {_ROOT_STALE_DAYS} days, so these rows are gaps: {named}.")
        return self._ok("realised_vol_roots", "Realised vol by root (%, root x window, latest)", "%", surface,
                        sources=["yfinance"], as_of=as_of, missing=missing, fetch_log=log, warnings=warn,
                        extra={"roots": list(REALISED_ROOTS), "windows": labels, "as_of_by_root": as_of_by_root,
                               "latest_by_root": values, "stale_roots": stale_roots},
                        source_label="Yahoo front-month futures ROOT=F daily (keyless)")

    async def _policy_path(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        log: list[dict[str, Any]] = []
        months = m.contract_months(datetime.now(UTC).date(), 12)
        index: dict[str, str] = {}
        for root, exch in POLICY_ROOTS.items():
            for y, mo, label in months:
                index[m.contract_symbol(root, exch, y, mo)] = f"{root} {label}"
        closes_raw = await self._fetch_closes(list(index), 200, timeout, log)
        rates: dict[str, pd.Series] = {}
        for sym, series in closes_raw.items():
            implied = series.map(lambda p: m.implied_rate(p)).dropna()
            if not implied.empty:
                rates[index[sym]] = implied
        labels = [f"{root} {label}" for root in POLICY_ROOTS for _, _, label in months]
        missing = [lbl for lbl in labels if lbl not in rates]
        dates = _iso_dates(rates, 60) if rates else []
        if not dates:
            return self._unavailable("policy_path", "No policy futures contract returned settlements.", labels, log)
        values = {lbl: {d: (float(rates[lbl].loc[pd.Timestamp(d)]) if lbl in rates and pd.Timestamp(d) in rates[lbl].index else None) for d in dates} for lbl in rates}
        surface = m.grid(dates, [lbl for lbl in labels if lbl in rates], values)
        last_implied = {lbl: values[lbl].get(dates[-1]) for lbl in surface["y_labels"]}
        front_label = next((lbl for lbl in surface["y_labels"] if last_implied.get(lbl) is not None), None)
        front = last_implied[front_label] if front_label is not None else None
        implied_move = {
            lbl: round((rate - front) * 100.0, 2)
            for lbl, rate in last_implied.items()
            if rate is not None and front is not None
        }
        cbpol = await self._cbpol_overlay(timeout, log)
        warnings = [f"Contracts with no data (gaps): {', '.join(missing)}."] if missing else []
        if cbpol["status"] != "ok":
            warnings.append(cbpol["reason"])
        sources = ["yfinance", "BIS CBPOL"] if cbpol["status"] == "ok" else ["yfinance"]
        return self._ok("policy_path", "Implied policy rate by contract (%)", "%", surface,
                        sources=sources, as_of=dates[-1], missing=missing, fetch_log=log,
                        warnings=warnings,
                        extra={"latest_implied": last_implied, "implied_move_bp": implied_move,
                               "implied_move_base": front_label, "cbpol_overlay": cbpol},
                        source_label="Yahoo ZQ and SR1 futures (keyless); implied = 100 - price; overlay BIS CBPOL US policy rate")

    async def _cbpol_overlay(self, timeout: float, log: list[dict[str, Any]]) -> dict[str, Any]:
        """BIS CBPOL US policy-rate history drawn under the implied path.

        Fetched with the same helper BTMM uses. A failed or empty fetch returns an
        explicit unavailable state naming the reason; no constant is ever filled in.
        """
        from showme.engine.functions.macro import btmm

        label = "BIS CBPOL US policy rate (%)"
        try:
            rows, origin = await asyncio.to_thread(btmm._fetch_rows, timeout)
        except Exception as exc:  # network, zip or disk failure: state it, never a constant
            reason = f"BIS CBPOL unavailable: {str(exc) or type(exc).__name__}"
            log.append({"source": "BIS CBPOL", "ok": False, "rows": 0, "error": reason})
            return {"status": "unavailable", "reason": reason, "label": label, "series": [],
                    "as_of": None, "source": "BIS CBPOL", "origin": None, "url": btmm.BIS_CBPOL_URL}
        us = next((r for r in rows if r.get("country_code") == "US"), None)
        series = [{"date": h["date"], "rate": h["policy_rate"]}
                  for h in (us or {}).get("history", []) if h.get("policy_rate") is not None]
        log.append({"source": "BIS CBPOL", "ok": bool(series), "rows": len(series), "origin": origin})
        if not series:
            reason = "BIS CBPOL returned no US policy-rate history"
            return {"status": "unavailable", "reason": reason, "label": label, "series": [],
                    "as_of": None, "source": "BIS CBPOL", "origin": origin, "url": btmm.BIS_CBPOL_URL}
        return {"status": "ok", "reason": None, "label": label, "series": series,
                "as_of": series[-1]["date"], "source": "BIS CBPOL", "origin": origin,
                "url": btmm.BIS_CBPOL_URL}

    async def _fx_forward_points(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        grid = str(params.get("grid") or FX_TENOR_DEFAULT_GRID).strip().lower()
        if grid == "tenor":
            return await self._fx_forward_points_tenor(params, timeout)
        days = _days(params.get("days"), 400)
        log: list[dict[str, Any]] = []
        ids: dict[str, str] = {}
        for pair in FX_PAIRS.values():
            ids[pair["spot"]] = pair["spot"]
        for ccy, sid in FX_RATE_SERIES.items():
            ids[f"rate:{ccy}"] = sid
        raw = await self._fetch_fred(ids, days, timeout, log)
        pairs: dict[str, dict[str, float]] = {}
        missing: list[str] = []
        spot_dates = sorted({d for p in FX_PAIRS.values() for d in raw.get(p["spot"], {})})
        dates = spot_dates[-60:]
        for name, pair in FX_PAIRS.items():
            spot = raw.get(pair["spot"])
            base_rate = raw.get(f"rate:{pair['base']}")
            quote_rate = raw.get(f"rate:{pair['quote']}")
            if not spot or not base_rate or not quote_rate:
                missing.append(name)
                continue
            row: dict[str, float] = {}
            for day in dates:
                s = m.asof_value(spot, day, 7)
                rb = m.asof_value(base_rate, day, 45)
                rq = m.asof_value(quote_rate, day, 45)
                if s is None or rb is None or rq is None:
                    continue
                row[day] = m.cip_forward_points(s, rb, rq, 91, pair["pip"])["points"]
            pairs[name] = row
        if not pairs:
            return self._unavailable("fx_forward_points", "FRED returned no spot or rate series for any pair.", missing, log)
        listed = [p for p in FX_PAIRS if p in pairs]
        surface = m.grid(dates, listed, pairs)
        return self._ok("fx_forward_points", "CIP 3M forward points (pips, pair x date)", "pips", surface,
                        sources=["fred"], as_of=dates[-1] if dates else None, missing=missing, fetch_log=log,
                        warnings=[f"No spot or rate series for {', '.join(missing)}."] if missing else [],
                        extra={"grid": "date", "tenor_days": 91, "rate_series": FX_RATE_SERIES, "spot_series": {k: v["spot"] for k, v in FX_PAIRS.items()}, "cell_basis": "CIP derived"},
                        source_label="FRED spot (DEX*) and 3M rates (DGS3MO, IR3TIB01*)")

    async def _fx_forward_points_tenor(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        """Pair x tenor grid at the latest date on which any pair has a spot print. Every cell is CIP derived.

        Each pair's spot and each leg's rate are taken as of that date (spot within 7 days, rates within 45).

        A leg with no keyless rate at a tenor (non-USD 1M, 6M, 1Y) makes that cell null and
        names the leg in ``gaps``; it is never filled with zero or with another tenor's rate.
        """
        tenors = _fx_tenors(params.get("tenors"))
        days = _days(params.get("days"), 400)
        log: list[dict[str, Any]] = []
        ids: dict[str, str] = {pair["spot"]: pair["spot"] for pair in FX_PAIRS.values()}
        for tenor in tenors:
            for ccy, sid in FX_TENOR_RATE_SERIES[tenor].items():
                ids[f"rate:{tenor}:{ccy}"] = sid
        raw = await self._fetch_fred(ids, days, timeout, log)
        spot_dates = sorted({d for p in FX_PAIRS.values() for d in raw.get(p["spot"], {})})
        if not spot_dates:
            return self._unavailable("fx_forward_points", "FRED returned no spot series for any pair.", list(FX_PAIRS), log)
        day = spot_dates[-1]

        def leg_rate(tenor: str, ccy: str) -> float | None:
            series = raw.get(f"rate:{tenor}:{ccy}")
            return m.asof_value(series, day, 45) if series else None

        values: dict[str, dict[str, float | None]] = {}
        gaps: list[str] = []
        missing: list[str] = []
        for name, pair in FX_PAIRS.items():
            spot_series = raw.get(pair["spot"])
            spot = m.asof_value(spot_series, day, 7) if spot_series else None
            if spot is None:
                missing.append(name)
                continue
            row: dict[str, float | None] = {}
            for tenor in tenors:
                rb = leg_rate(tenor, pair["base"])
                rq = leg_rate(tenor, pair["quote"])
                if rb is None or rq is None:
                    dead = [ccy for ccy, r in ((pair["base"], rb), (pair["quote"], rq)) if r is None]
                    gaps.append(f"{name} {tenor}: no usable rate for {', '.join(dead)} (no keyless FRED series at this tenor, or none within 45 days)")
                    row[tenor] = None
                    continue
                row[tenor] = m.cip_forward_points(spot, rb, rq, FX_TENORS[tenor], pair["pip"])["points"]
            values[name] = row
        if not any(v is not None for row in values.values() for v in row.values()):
            return self._unavailable("fx_forward_points", "No pair has spot and rate data at any requested tenor.", missing, log)
        # Every pair with a spot keeps its row: a pair whose legs are all gaps shows as gaps, not as absent.
        listed = list(values)
        surface = m.grid(tenors, listed, values)
        leg_rates = {
            ccy: {tenor: {"series": FX_TENOR_RATE_SERIES[tenor].get(ccy),
                          "rate_pct": leg_rate(tenor, ccy)}
                  for tenor in tenors}
            for ccy in sorted({p["base"] for p in FX_PAIRS.values()} | {p["quote"] for p in FX_PAIRS.values()})
        }
        warn = [
            "Gaps (null) are tenors with no keyless rate for a leg: only USD has 1M, 6M and 1Y on FRED here.",
            "Cell basis: CIP derived from spot and both legs' rates; these are not quoted forwards.",
        ]
        if missing:
            warn.append(f"No spot series for {', '.join(missing)}.")
        return self._ok("fx_forward_points", "CIP forward points (pips, pair x tenor, latest date)", "pips", surface,
                        sources=["fred"], as_of=day, missing=missing, fetch_log=log,
                        warnings=warn,
                        extra={"grid": "tenor", "tenors": tenors, "tenor_days": {t: FX_TENORS[t] for t in tenors},
                               "cell_basis": "CIP derived", "gaps": gaps, "leg_rates": leg_rates,
                               "rate_series": {t: FX_TENOR_RATE_SERIES[t] for t in tenors},
                               "spot_series": {k: v["spot"] for k, v in FX_PAIRS.items()}},
                        source_label="FRED spot (DEX*) and tenor rates (DGS1MO, DGS3MO, DGS6MO, DGS1, IR3TIB01*); CIP derived")

    async def _returns_for(self, symbols: list[str], days: int, timeout: float, log: list[dict[str, Any]]) -> tuple[pd.DataFrame, list[str]]:
        closes = await self._fetch_closes(symbols, days, timeout, log)
        missing = [s for s in symbols if s not in closes]
        if not closes:
            return pd.DataFrame(), missing
        prices = pd.DataFrame({s: closes[s] for s in closes}).sort_index()
        return prices.pct_change(fill_method=None).iloc[1:], missing

    async def _basket_var(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        symbols = _symbols(params.get("symbols"), "SPY,TLT,GLD")
        days = _days(params.get("days"), DEFAULT_DAYS)
        log: list[dict[str, Any]] = []
        rets, missing = await self._returns_for(symbols, days, timeout, log)
        basket = m.basket_returns(rets) if not rets.empty else pd.Series(dtype=float)
        if basket.empty:
            return self._unavailable("basket_var", "No common history for the basket symbols.", missing, log)
        hist = m.historical_var_grid(basket, CONFIDENCES, HORIZONS)
        para = m.parametric_var_grid(basket, CONFIDENCES, HORIZONS)
        method = str(params.get("method") or "historical").strip().lower()
        chosen = hist if method != "parametric" else para
        warn = [f"Short sample: {len(basket)} daily observations; values below 60 windows are gaps."] if len(basket) < 252 else []
        if missing:
            warn.append(f"No history for {', '.join(missing)}; excluded from the basket.")
        return self._ok("basket_var", f"Basket VaR, % of value ({method})", "%", chosen,
                        sources=["yfinance"], as_of=str(basket.index[-1].date()), missing=missing, fetch_log=log,
                        warnings=warn,
                        extra={"method": method, "parametric": para, "historical": hist,
                               "basket": symbols, "observations": int(len(basket))},
                        source_label="Yahoo daily history (keyless)")

    async def _rolling_beta(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        symbols = _symbols(params.get("symbols"), "SPY")
        bench = str(params.get("benchmark") or "SPY").strip().upper()
        days = _days(params.get("days"), DEFAULT_DAYS)
        log: list[dict[str, Any]] = []
        rets, missing = await self._returns_for(list({*symbols, bench}), days, timeout, log)
        if rets.empty or bench not in rets.columns:
            return self._unavailable("rolling_beta", f"No history for the benchmark {bench}.", [bench], log)
        basket = m.basket_returns(rets[[s for s in symbols if s in rets.columns]]) if any(s in rets.columns for s in symbols) else pd.Series(dtype=float)
        if basket.empty:
            return self._unavailable("rolling_beta", "No history for the basket symbols.", symbols, log)
        result = m.rolling_beta_grid(basket, rets[bench], ROLL_WINDOWS)
        dates = result["surface"]["x_labels"]
        return self._ok("rolling_beta", f"Rolling beta vs {bench} (window x end date)", "β", result["surface"],
                        sources=["yfinance"], as_of=dates[-1] if dates else None, missing=missing, fetch_log=log,
                        warnings=[], extra={"latest": result["latest"], "benchmark": bench, "basket": symbols},
                        source_label=f"Yahoo daily history vs {bench} (keyless)")

    async def _rolling_drawdown(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        symbols = _symbols(params.get("symbols"), "SPY,TLT,GLD")
        days = _days(params.get("days"), DEFAULT_DAYS)
        log: list[dict[str, Any]] = []
        rets, missing = await self._returns_for(symbols, days, timeout, log)
        basket = m.basket_returns(rets) if not rets.empty else pd.Series(dtype=float)
        if basket.empty:
            return self._unavailable("rolling_drawdown", "No common history for the basket symbols.", missing, log)
        path = (1.0 + basket).cumprod()
        result = m.rolling_drawdown_grid(path, ROLL_WINDOWS)
        dates = result["surface"]["x_labels"]
        return self._ok("rolling_drawdown", "Rolling worst drawdown (%, window x date)", "%", result["surface"],
                        sources=["yfinance"], as_of=dates[-1] if dates else None, missing=missing, fetch_log=log,
                        warnings=[], extra={"worst": result["worst"], "basket": symbols,
                                            "price_basis": "equal-weight daily-rebalanced basket index from adjusted closes (dividends and splits applied)"},
                        source_label="Yahoo adjusted daily history (keyless)")

    async def _pca(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        symbols = _symbols(params.get("symbols"), "SPY,TLT,GLD,QQQ")
        days = _days(params.get("days"), 504)
        log: list[dict[str, Any]] = []
        rets, missing = await self._returns_for(symbols, days, timeout, log)
        if rets.empty:
            return self._unavailable("pca", "No history for the PCA symbols.", missing, log)
        result = m.pca_decomposition(rets)
        if result.get("status") != "ok":
            return self._unavailable("pca", "PCA needs at least two assets and 30 complete daily returns.", missing, log)
        assets = result["assets"]
        comps = result["components"]
        loadings = {a: {c: result["loadings"][i][j] for j, c in enumerate(comps)} for i, a in enumerate(assets)}
        surface = m.grid(comps, assets, loadings)
        return self._ok("pca", "Basket PCA: loadings by asset and component", "loading", surface,
                        sources=["yfinance"], as_of=str(rets.index[-1].date()), missing=missing, fetch_log=log, warnings=[],
                        extra={"explained": result["explained"], "cumulative": result["cumulative"],
                               "observations": result["observations"], "assets": assets, "components": comps},
                        source_label="Yahoo daily history (keyless)")

    async def _stress_pnl(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        positions = _positions(params.get("positions"))
        bench = str(params.get("benchmark") or "SPY").strip().upper()
        days = _days(params.get("days"), 252)
        if not positions:
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": "Enter positions as SYMBOL:VALUE pairs, for example SPY:50000,TLT:20000.",
                                        "surface": "stress_pnl", "next_actions": ["Add positions to the Positions field."]},
                                  warnings=["No positions supplied."])
        log: list[dict[str, Any]] = []
        syms = list({*positions, bench})
        rets, missing = await self._returns_for(syms, days, timeout, log)
        if rets.empty or bench not in rets.columns:
            return self._unavailable("stress_pnl", f"No history for the benchmark {bench}.", [bench], log)
        betas: dict[str, float | None] = {}
        for sym in positions:
            if sym == bench and sym in rets.columns:
                betas[sym] = 1.0  # the benchmark's beta to itself is 1 by definition
            elif sym in rets.columns:
                pair = rets[[sym, bench]].dropna()
                var = pair[bench].var()
                betas[sym] = float(pair[sym].cov(pair[bench]) / var) if len(pair) >= 60 and var else None
            else:
                betas[sym] = None
        scen = dict(DEFAULT_SCENARIOS)
        custom = params.get("custom_shock")
        try:
            custom_value = float(custom)
            if math.isfinite(custom_value):
                scen[f"Custom {custom_value * 100:+.1f}%"] = custom_value
        except (TypeError, ValueError):
            pass
        result = m.stress_pnl(positions, betas, scen)
        surface = result["surface"]
        unpriced = [s for s, b in betas.items() if b is None]
        warn = [f"No beta for {', '.join(unpriced)}; those positions are gaps, not zero."] if unpriced else []
        return self._ok("stress_pnl", f"Scenario P&L vs {bench} (currency units)", "$", surface,
                        sources=["yfinance"], as_of=str(rets.index[-1].date()), missing=unpriced, fetch_log=log,
                        warnings=warn,
                        extra={"totals": result["totals"], "betas": betas, "benchmark": bench, "lookback_days": days,
                               "positions": positions},
                        source_label="Yahoo daily history and your positions")

    async def _custom_csv(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        text = params.get("csv_text")
        if not str(text or "").strip():
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": "No CSV supplied. Columns: x, y, z (header names may vary).",
                                        "surface": "custom_csv", "next_actions": ["Choose a CSV file to import."]},
                                  warnings=["No CSV supplied."])
        # Optional per-surface column schema (ivol, ovdv, matrix); absent = generic aliases.
        schema_raw = params.get("schema")
        schema = str(schema_raw).strip().lower() if schema_raw not in (None, "") else None
        parsed = m.parse_surface_csv(str(text), schema=schema)
        if parsed["status"] != "ok" or parsed["surface"] is None:
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": "The CSV did not validate.", "surface": "custom_csv",
                                        "schema": schema, "errors": parsed["errors"],
                                        "error_count": parsed.get("error_count") or len(parsed["errors"]), "missing": [],
                                        "next_actions": ["Fix the listed lines and import again."]},
                                  warnings=[e["message"] for e in parsed["errors"][:5]])
        warnings = [f"Line {e['line']}: {e['message']}" for e in parsed["errors"][:10]]
        return self._ok("custom_csv", "Your CSV surface (USER CSV)", "", parsed["surface"],
                        sources=["user_csv"], as_of=None, missing=[], fetch_log=[{"source": "user_csv", "ok": True, "rows": parsed["rows"]}],
                        warnings=warnings, extra={"errors": parsed["errors"], "error_count": parsed.get("error_count") or len(parsed["errors"]), "preview": parsed["preview"], "rows_parsed": parsed["rows"], "data_label": "USER CSV",
                                                  "schema": schema},
                        source_label="USER CSV (imported, not market data)")


    async def _ois_basis(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        days = _days(params.get("days"), 730)
        log: list[dict[str, Any]] = []
        ids: dict[str, str] = {SOFR_SERIES: SOFR_SERIES}
        for tenor, sid in OIS_BILL_SERIES.items():
            ids[f"bill:{tenor}"] = sid
        raw = await self._fetch_fred(ids, days, timeout, log)
        sofr = raw.get(SOFR_SERIES)
        if not sofr:
            return self._unavailable("ois_basis", "FRED returned no SOFR observations.", list(OIS_BILL_SERIES), log)
        dates = sorted(sofr)[-OIS_WINDOW_DATES:]
        rows: dict[str, dict[str, float | None]] = {}
        missing: list[str] = []
        for tenor in OIS_BILL_SERIES:
            label = f"{tenor} bill minus SOFR"
            bill = raw.get(f"bill:{tenor}")
            if not bill:
                missing.append(tenor)
                continue
            row: dict[str, float | None] = {}
            for day in dates:
                yld = m.asof_value(bill, day, OIS_MAX_BILL_AGE_DAYS)
                row[day] = None if yld is None else (yld - sofr[day]) * 100.0
            rows[label] = row
        if not rows:
            return self._unavailable("ois_basis", "No Treasury bill series returned observations.", missing, log)
        listed = list(rows)
        surface = m.grid(dates, listed, rows)
        return self._ok("ois_basis", "OIS basis proxy: T-bill minus SOFR (bp, tenor x date)", "bp", surface,
                        sources=["fred"], as_of=dates[-1], missing=missing, fetch_log=log,
                        warnings=["Proxy: constant-maturity Treasury yields (bond-equivalent) minus SOFR (overnight, act/360). Not a tenor-matched OIS basis."]
                        + ([f"No Treasury series for {', '.join(missing)}; rows are gaps, not zeros."] if missing else []),
                        extra={"proxy": True, "treasury_series": OIS_BILL_SERIES, "sofr_series": SOFR_SERIES,
                               "max_bill_age_days": OIS_MAX_BILL_AGE_DAYS},
                        source_label="FRED SOFR and DTB bill yields (keyless), proxy")

    async def _country_yields(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        days = _days(params.get("days"), 1825)
        log: list[dict[str, Any]] = []
        ids = {code: sid for code, (_name, sid) in COUNTRY_YIELD_SERIES.items()}
        raw = await self._fetch_fred(ids, days, timeout, log)
        names = [name for name, _sid in COUNTRY_YIELD_SERIES.values()]
        if not raw:
            return self._unavailable("country_yields", "FRED returned no sovereign yield observations.", names, log)
        monthly = {code: _last_per_month(values) for code, values in raw.items()}
        months = sorted({mo for values in monthly.values() for mo in values})[-COUNTRY_YIELD_MONTHS:]
        rows = {COUNTRY_YIELD_SERIES[code][0]: {mo: monthly[code].get(mo) for mo in months} for code in monthly}
        listed = [COUNTRY_YIELD_SERIES[code][0] for code in COUNTRY_YIELD_SERIES if code in monthly]
        missing = [COUNTRY_YIELD_SERIES[code][0] for code in COUNTRY_YIELD_SERIES if code not in monthly]
        surface = m.grid(months, listed, rows)
        as_of = max(day for values in raw.values() for day in values)
        return self._ok("country_yields", "Sovereign 10Y yield by country (%, monthly)", "%", surface,
                        sources=["fred"], as_of=as_of, missing=missing, fetch_log=log,
                        warnings=[f"No yield series for {', '.join(missing)}; rows are gaps, not zeros."] if missing else [],
                        extra={"series": {COUNTRY_YIELD_SERIES[c][0]: COUNTRY_YIELD_SERIES[c][1] for c in COUNTRY_YIELD_SERIES}},
                        source_label="FRED DGS10 and OECD IRLTLT01 monthly (keyless)")

    async def _xccy_basis(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        pair_name = str(params.get("pair") or "EURUSD").strip().upper()
        pair = FX_PAIRS.get(pair_name)
        if pair is None:
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": f"pair must be one of {', '.join(FX_PAIRS)}.",
                                        "surface": "xccy_basis", "next_actions": ["Choose a supported pair."]},
                                  warnings=["Unsupported pair."])
        forward = _positive_float(params.get("forward"))
        if forward is None:
            reason = (f"Enter the 3M market forward for {pair_name}. showMe has no keyless market forward source, "
                      "so the basis is implied from your quote and FRED rates.")
            return FunctionResult(code=self.code, instrument=None,
                                  data={"status": "input_error", "reason": reason, "surface": "xccy_basis",
                                        "missing": ["forward"], "next_actions": ["Enter the 3M forward rate and apply."]},
                                  warnings=[reason])
        log: list[dict[str, Any]] = []
        base_ccy, quote_ccy = pair["base"], pair["quote"]
        ids = {pair["spot"]: pair["spot"], f"rate:{base_ccy}": FX_RATE_SERIES[base_ccy],
               f"rate:{quote_ccy}": FX_RATE_SERIES[quote_ccy]}
        raw = await self._fetch_fred(ids, 120, timeout, log)
        spot_series = raw.get(pair["spot"])
        if not spot_series:
            return self._unavailable("xccy_basis", f"FRED returned no spot series for {pair_name}.", [pair_name], log)
        as_of = max(spot_series)
        spot = m.asof_value(spot_series, as_of, 7)
        base_rate = m.asof_value(raw.get(f"rate:{base_ccy}", {}), as_of, 45)
        quote_rate = m.asof_value(raw.get(f"rate:{quote_ccy}", {}), as_of, 45)
        if spot is None or base_rate is None or quote_rate is None or spot <= 0:
            return self._unavailable("xccy_basis", f"No current spot or 3M rates for {pair_name}.", [pair_name], log)
        base_360 = _to_act360(base_rate, base_ccy)
        quote_360 = _to_act360(quote_rate, quote_ccy)
        result = m.xccy_implied_basis(spot, forward, base_360, quote_360, XCCY_TENOR_DAYS)
        label = "3M implied cross-currency basis (bp)"
        surface = m.grid([as_of], [label], {label: {as_of: result["basis_bp"]}})
        return self._ok("xccy_basis", f"{pair_name} 3M implied cross-currency basis (bp)", "bp", surface,
                        sources=["fred"], as_of=as_of, missing=[], fetch_log=log,
                        warnings=["Implied from your market forward; not an observed basis quote.",
                                  "ACT/365 rates are converted to ACT/360 (x 360/365) before the 91-day accrual."],
                        extra={"pair": pair_name, "spot": spot, "base_rate_pct": base_rate, "quote_rate_pct": quote_rate,
                               "base_rate_act360_pct": base_360, "quote_rate_act360_pct": quote_360,
                               "market_forward": forward, "cip_forward": result["cip_forward"],
                               "deviation": result["deviation"], "basis_bp": result["basis_bp"],
                               "tenor_days": XCCY_TENOR_DAYS, "user_input": "forward",
                               "convention": "Basis added to the base-currency leg rate; negative = base leg effective rate below its FRED rate."},
                        source_label="FRED spot and 3M rates (keyless) with your forward, implied")


def _last_per_month(values: dict[str, float]) -> dict[str, float]:
    """Latest value in each calendar month, keyed by YYYY-MM."""
    out: dict[str, float] = {}
    for day in sorted(values):
        out[day[:7]] = values[day]
    return out


def _to_act360(rate_pct: float, currency: str) -> float:
    """Restate a money-market rate from ACT/365 to ACT/360 (same accrual, same percent)."""
    if currency in XCCY_ACT365_CURRENCIES:
        return rate_pct * 360.0 / 365.0
    return rate_pct


def _positive_float(raw: Any) -> float | None:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def _iso(day: Any) -> str:
    return pd.Timestamp(day).date().isoformat()


__all__ = ["SURFFunction", "CATALOGUE", "download_closes"]
