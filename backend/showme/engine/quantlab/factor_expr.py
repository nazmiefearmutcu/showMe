"""Factor expression language over a (date x symbol) panel. No eval.

An expression such as ``rank(ts_mean(close, 20) / close)`` is parsed with the
``ast`` module and walked with an explicit whitelist: only names that are
panel fields, numeric literals, + - * / unary minus, and the functions listed
in FUNCTIONS are accepted. Anything else (attribute access, subscripts,
lambdas, imports, unknown names) raises FactorExprError before any data is
touched.

Panels are dicts of pandas DataFrames keyed by field (open, high, low, close,
volume), all with the same index (dates) and columns (symbols).
"""

from __future__ import annotations

import ast
import math
from typing import Callable

import numpy as np
import pandas as pd

FIELDS = ("open", "high", "low", "close", "volume")
MAX_EXPR_CHARS = 300
MAX_NODES = 80
MAX_WINDOW = 250

_ALIASES = {"Mean": "ts_mean", "Std": "ts_std", "Ref": "delay", "Delta": "delta", "Max": "ts_max", "Min": "ts_min"}


class FactorExprError(ValueError):
    """Raised for syntax outside the whitelist or invalid arguments."""


def _window(node: ast.expr) -> int:
    if not isinstance(node, ast.Constant) or not isinstance(node.value, int) or isinstance(node.value, bool):
        raise FactorExprError("window arguments must be integer literals")
    if node.value < 1 or node.value > MAX_WINDOW:
        raise FactorExprError(f"window must be between 1 and {MAX_WINDOW}")
    return int(node.value)


def _rolling_mean(x: pd.DataFrame, n: int) -> pd.DataFrame:
    return x.rolling(n, min_periods=n).mean()


def _rolling_std(x: pd.DataFrame, n: int) -> pd.DataFrame:
    return x.rolling(n, min_periods=n).std()


def _delay(x: pd.DataFrame, n: int) -> pd.DataFrame:
    return x.shift(n)


def _delta(x: pd.DataFrame, n: int) -> pd.DataFrame:
    return x - x.shift(n)


def _ts_max(x: pd.DataFrame, n: int) -> pd.DataFrame:
    return x.rolling(n, min_periods=n).max()


def _ts_min(x: pd.DataFrame, n: int) -> pd.DataFrame:
    return x.rolling(n, min_periods=n).min()


def _rank(x: pd.DataFrame) -> pd.DataFrame:
    return x.rank(axis=1, pct=True)


def _zscore(x: pd.DataFrame) -> pd.DataFrame:
    mu = x.mean(axis=1)
    sd = x.std(axis=1)
    return x.sub(mu, axis=0).div(sd.where(sd > 0), axis=0)


# name -> (arity, implementation). Window functions take (x, n); corr takes (x, y, n).
FUNCTIONS: dict[str, tuple[int, Callable]] = {
    "ts_mean": (2, _rolling_mean),
    "ts_std": (2, _rolling_std),
    "delay": (2, _delay),
    "delta": (2, _delta),
    "ts_max": (2, _ts_max),
    "ts_min": (2, _ts_min),
    "rank": (1, _rank),
    "zscore": (1, _zscore),
    "abs": (1, lambda x: x.abs()),
    "log": (1, lambda x: np.log(x.where(x > 0))),
    "sign": (1, lambda x: np.sign(x)),
    "ts_corr": (3, None),  # handled specially: (x, y, n)
}


class _Evaluator:
    def __init__(self, panel: dict[str, pd.DataFrame]):
        self.panel = panel
        self.nodes = 0

    def eval(self, node: ast.expr) -> pd.DataFrame | float:
        self.nodes += 1
        if self.nodes > MAX_NODES:
            raise FactorExprError(f"expression has more than {MAX_NODES} nodes")
        if isinstance(node, ast.BinOp):
            left = self.eval(node.left)
            right = self.eval(node.right)
            if isinstance(node.op, ast.Add):
                return left + right
            if isinstance(node.op, ast.Sub):
                return left - right
            if isinstance(node.op, ast.Mult):
                return left * right
            if isinstance(node.op, ast.Div):
                return _safe_div(left, right)
            raise FactorExprError("operator not allowed; use + - * /")
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.USub):
                return -self.eval(node.operand)
            if isinstance(node.op, ast.UAdd):
                return self.eval(node.operand)
            raise FactorExprError("unary operator not allowed")
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise FactorExprError("only numeric literals are allowed")
            return float(node.value)
        if isinstance(node, ast.Name):
            if node.id not in self.panel:
                raise FactorExprError(f"unknown field '{node.id}'; allowed: {', '.join(FIELDS)}")
            return self.panel[node.id]
        if isinstance(node, ast.Call):
            return self._call(node)
        raise FactorExprError(f"syntax '{type(node).__name__}' is not allowed")

    def _call(self, node: ast.Call) -> pd.DataFrame:
        if not isinstance(node.func, ast.Name):
            raise FactorExprError("only plain function names may be called")
        if node.keywords:
            raise FactorExprError("keyword arguments are not allowed")
        name = _ALIASES.get(node.func.id, node.func.id)
        if name not in FUNCTIONS:
            raise FactorExprError(f"unknown function '{node.func.id}'")
        arity, impl = FUNCTIONS[name]
        if len(node.args) != arity:
            raise FactorExprError(f"{node.func.id} takes {arity} argument(s)")
        if name == "ts_corr":
            x = self.eval(node.args[0])
            y = self.eval(node.args[1])
            n = _window(node.args[2])
            if not isinstance(x, pd.DataFrame) or not isinstance(y, pd.DataFrame):
                raise FactorExprError("ts_corr needs two series arguments")
            return x.rolling(n, min_periods=n).corr(y)
        if name in ("ts_mean", "ts_std", "delay", "delta", "ts_max", "ts_min"):
            x = self.eval(node.args[0])
            n = _window(node.args[1])
            if not isinstance(x, pd.DataFrame):
                raise FactorExprError(f"{node.func.id} needs a series as first argument")
            return impl(x, n)
        x = self.eval(node.args[0])
        if not isinstance(x, pd.DataFrame):
            raise FactorExprError(f"{node.func.id} needs a series argument")
        return impl(x)


def _safe_div(left, right):
    if isinstance(right, pd.DataFrame) or isinstance(left, pd.DataFrame):
        out = left / right
        return out.replace([np.inf, -np.inf], np.nan)
    if right == 0:
        raise FactorExprError("division by a constant zero")
    return left / right


def parse_expression(expr: str) -> ast.Expression:
    if not isinstance(expr, str) or not expr.strip():
        raise FactorExprError("expression is empty")
    if len(expr) > MAX_EXPR_CHARS:
        raise FactorExprError(f"expression is longer than {MAX_EXPR_CHARS} characters")
    try:
        tree = ast.parse(expr.strip(), mode="eval")
    except SyntaxError as exc:
        raise FactorExprError(f"syntax error: {exc.msg}") from exc
    return tree


def validate_expression(expr: str) -> None:
    """Raise FactorExprError if expr is outside the whitelist. Touches no real data."""
    idx = pd.RangeIndex(3)
    cols = ["_a", "_b"]
    dummy = {f: pd.DataFrame(1.0, index=idx, columns=cols) for f in FIELDS}
    evaluate(expr, dummy)


def evaluate(expr: str, panel: dict[str, pd.DataFrame]) -> pd.DataFrame:
    """Evaluate an expression over a panel and return a (date x symbol) frame.

    Non-finite results become NaN; they are gaps, never zeros.
    """
    tree = parse_expression(expr)
    for field in FIELDS:
        if field in panel:
            frame = panel[field]
            if not isinstance(frame, pd.DataFrame):
                raise FactorExprError(f"panel field '{field}' must be a DataFrame")
    result = _Evaluator(panel).eval(tree.body)
    if not isinstance(result, pd.DataFrame):
        raise FactorExprError("expression must depend on at least one panel field")
    return result.replace([np.inf, -np.inf], np.nan)


# ---- processors -------------------------------------------------------------

PROCESSORS = ("zscore", "winsorize", "rank", "tanh", "fillna")


def _winsorize_row(df: pd.DataFrame, lo: float, hi: float) -> pd.DataFrame:
    low = df.quantile(lo, axis=1)
    high = df.quantile(hi, axis=1)
    return df.clip(lower=low, upper=high, axis=0)


def apply_processors(df: pd.DataFrame, names: list[str]) -> pd.DataFrame:
    """Apply processors left to right: zscore, winsorize (1st/99th percentile per date), rank, tanh, fillna (cross-sectional mean)."""
    out = df
    for name in names:
        if name == "zscore":
            out = _zscore(out)
        elif name == "winsorize":
            out = _winsorize_row(out, 0.01, 0.99)
        elif name == "rank":
            out = _rank(out)
        elif name == "tanh":
            out = np.tanh(out)
        elif name == "fillna":
            out = out.apply(lambda row: row.fillna(row.mean()), axis=1)
        else:
            raise FactorExprError(f"unknown processor '{name}'; allowed: {', '.join(PROCESSORS)}")
    return out


def apply_processors_traced(df: pd.DataFrame, names: list[str]) -> tuple[pd.DataFrame, list[dict]]:
    """Apply processors left to right and record before and after statistics per step.

    Each step is {"processor", "before", "after"} with describe_frame statistics
    (n, mean, std, min, max). The result equals apply_processors(df, names).
    """
    out = df
    steps: list[dict] = []
    for name in names:
        before = describe_frame(out)
        out = apply_processors(out, [name])
        steps.append({"processor": name, "before": before, "after": describe_frame(out)})
    return out, steps


def describe_frame(df: pd.DataFrame) -> dict[str, float | int | None]:
    """Pooled statistics for a frame (n = finite observations), for before and after processor comparison."""
    values = df.to_numpy(dtype=float).ravel()
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return {"n": 0, "count": 0, "missing": int(values.size), "mean": None, "std": None, "min": None, "max": None}
    return {
        "n": int(finite.size),
        "count": int(finite.size),
        "missing": int(values.size - finite.size),
        "mean": float(np.mean(finite)),
        "std": float(np.std(finite, ddof=1)) if finite.size > 1 else None,
        "min": float(np.min(finite)),
        "max": float(np.max(finite)),
    }


def cross_sectional_ic(scores: pd.DataFrame, forward_returns: pd.DataFrame, min_names: int = 5) -> dict:
    """Spearman rank IC per date and its mean. Dates with fewer than min_names paired names are skipped."""
    ics: list[float] = []
    common_idx = scores.index.intersection(forward_returns.index)
    for dt in common_idx:
        s = scores.loc[dt]
        r = forward_returns.loc[dt]
        mask = s.notna() & r.notna()
        if int(mask.sum()) < min_names:
            continue
        rs = s[mask].rank()
        rr = r[mask].rank()
        sd_s = rs.std()
        sd_r = rr.std()
        if not sd_s or not sd_r or math.isnan(sd_s) or math.isnan(sd_r):
            continue
        ics.append(float(np.corrcoef(rs.to_numpy(), rr.to_numpy())[0, 1]))
    if not ics:
        return {"mean_ic": None, "ic_ir": None, "dates": 0}
    arr = np.asarray(ics)
    sd = float(np.std(arr, ddof=1)) if arr.size > 1 else 0.0
    return {
        "mean_ic": float(arr.mean()),
        "ic_ir": float(arr.mean() / sd) if sd > 0 else None,
        "dates": int(arr.size),
    }


# Documented factor formulas. Each is evaluated by the same whitelist parser.
FACTOR_LIBRARY: list[dict[str, str]] = [
    {"name": "momentum_20", "expression": "close / delay(close, 20) - 1", "note": "20-bar price momentum"},
    {"name": "reversal_5", "expression": "-(close / delay(close, 5) - 1)", "note": "5-bar short-term reversal"},
    {"name": "ma_ratio_20", "expression": "ts_mean(close, 20) / close", "note": "moving-average distance"},
    {"name": "volatility_20", "expression": "ts_std(close, 20) / close", "note": "relative 20-bar volatility"},
    {"name": "range_position_20", "expression": "(close - ts_min(low, 20)) / (ts_max(high, 20) - ts_min(low, 20))", "note": "position inside the 20-bar range"},
    {"name": "volume_ratio_10", "expression": "volume / ts_mean(volume, 10)", "note": "volume versus its 10-bar mean"},
    {"name": "price_volume_corr_20", "expression": "ts_corr(close, volume, 20)", "note": "20-bar price and volume correlation"},
    {"name": "rank_momentum_20", "expression": "rank(close / delay(close, 20))", "note": "cross-sectional rank of momentum"},
]
