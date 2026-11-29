"""Safe factor expression language for FACT (custom factor) and FACM (mining).

An expression is an arithmetic formula over daily bar fields and a fixed set of
time-series and cross-sectional functions, for example::

    -delta(close, 5) / ts_std(returns, 20)

There is no ``eval`` or ``exec``. The tokenizer accepts only numbers, names,
``+ - * / ( ) ,`` and whitespace; the recursive-descent parser builds a tree
from a closed set of node classes; the evaluator dispatches on those classes
and never touches Python attributes. Attribute access, indexing, strings and any
name outside the grammar are parse errors.

Semantics (every panel is dates x symbols):

* Fields: ``open high low low close volume returns`` (returns = daily close change).
* Arithmetic is element-wise; division by zero gives a gap (NaN), never inf.
* ``rank(x)``, ``zscore(x)``: cross-sectional, per date across the universe.
  rank is the percentile in (0, 1]; zscore uses the population standard deviation.
* ``delay(x,n)``, ``delta(x,n)``: lag and difference over n rows.
* ``ts_mean``, ``ts_std``, ``ts_min``, ``ts_max``, ``ts_rank``: trailing windows of
  n rows with ``min_periods = n``, so a short history is a gap. ts_std is the
  sample standard deviation; ts_rank is the share of the window at or below the
  latest value.
* ``corr(x,y,n)``: trailing Pearson correlation over n rows, per symbol.
* ``log``, ``abs``, ``sign``: element-wise; log of a non-positive value is a gap.
* Window arguments must be whole-number literals from 1 to 252 (ts_std and corr
  need at least 2). A missing field (for example volume when the provider sent
  none) is an error that names the field, not a silent zero.

Higher expression values are read as a stronger expected forward return, the
same convention as the built-in FACT factors.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Callable, Mapping, Union

import numpy as np
import pandas as pd

MAX_LENGTH = 300
MAX_NODES = 80
MAX_WINDOW = 252
FIELDS: tuple[str, ...] = ("open", "high", "low", "close", "volume", "returns")

# function name -> number of arguments. Windowed functions take the window last.
_ARITY: dict[str, int] = {
    "rank": 1,
    "zscore": 1,
    "log": 1,
    "abs": 1,
    "sign": 1,
    "delay": 2,
    "delta": 2,
    "ts_mean": 2,
    "ts_std": 2,
    "ts_min": 2,
    "ts_max": 2,
    "ts_rank": 2,
    "corr": 3,
}
_WINDOWED = frozenset({"delay", "delta", "ts_mean", "ts_std", "ts_min", "ts_max", "ts_rank", "corr"})
_MIN_WINDOW = {"ts_std": 2, "corr": 2}

_TOKEN = re.compile(r"(?P<num>\d+(?:\.\d+)?)|(?P<name>[A-Za-z_][A-Za-z0-9_]*)|(?P<op>[+\-*/(),])")


class FactorExprError(ValueError):
    """Parse or evaluation failure. The message is safe to show the user."""


@dataclass(frozen=True)
class Num:
    value: float


@dataclass(frozen=True)
class Field:
    name: str


@dataclass(frozen=True)
class Call:
    name: str
    args: tuple["Node", ...]


@dataclass(frozen=True)
class Unary:
    op: str
    operand: "Node"


@dataclass(frozen=True)
class Binary:
    op: str
    left: "Node"
    right: "Node"


Node = Union[Num, Field, Call, Unary, Binary]


def _tokenize(text: str) -> list[tuple[str, str, int]]:
    tokens: list[tuple[str, str, int]] = []
    pos = 0
    while pos < len(text):
        char = text[pos]
        if char.isspace():
            pos += 1
            continue
        match = _TOKEN.match(text, pos)
        if match is None:
            hint = " (attribute access and indexing are not part of the grammar)" if char in ".[]\"'" else ""
            raise FactorExprError(f"unexpected character {char!r} at position {pos + 1}{hint}")
        kind = match.lastgroup or "op"
        tokens.append((kind, match.group(kind), pos + 1))
        pos = match.end()
    return tokens


class _Parser:
    def __init__(self, tokens: list[tuple[str, str, int]]) -> None:
        self._tokens = tokens
        self._i = 0

    def _peek(self) -> tuple[str, str, int] | None:
        return self._tokens[self._i] if self._i < len(self._tokens) else None

    def _peek_value(self) -> str | None:
        tok = self._peek()
        return tok[1] if tok else None

    def _take(self) -> tuple[str, str, int]:
        tok = self._peek()
        if tok is None:
            raise FactorExprError("the expression ends too early")
        self._i += 1
        return tok

    def _expect(self, value: str) -> None:
        tok = self._peek()
        if tok is None or tok[1] != value:
            where = f"at position {tok[2]}" if tok else "at the end"
            raise FactorExprError(f"expected {value!r} {where}")
        self._i += 1

    def parse(self) -> Node:
        if not self._tokens:
            raise FactorExprError("the expression is empty")
        node = self._expr()
        tok = self._peek()
        if tok is not None:
            raise FactorExprError(f"unexpected {tok[1]!r} at position {tok[2]}")
        return node

    def _expr(self) -> Node:
        node = self._term()
        while self._peek_value() in ("+", "-"):
            op = self._take()[1]
            node = Binary(op, node, self._term())
        return node

    def _term(self) -> Node:
        node = self._unary()
        while self._peek_value() in ("*", "/"):
            op = self._take()[1]
            node = Binary(op, node, self._unary())
        return node

    def _unary(self) -> Node:
        if self._peek_value() in ("+", "-"):
            op = self._take()[1]
            operand = self._unary()
            return operand if op == "+" else Unary("-", operand)
        return self._primary()

    def _primary(self) -> Node:
        kind, value, pos = self._take()
        if kind == "num":
            return Num(float(value))
        if kind == "op" and value == "(":
            node = self._expr()
            self._expect(")")
            return node
        if kind == "name":
            if self._peek_value() == "(":
                return self._call(value, pos)
            if value in FIELDS:
                return Field(value)
            if value in _ARITY:
                raise FactorExprError(f"{value} is a function; call it as {value}(...)")
            raise FactorExprError(
                f"unknown name {value!r} at position {pos}; fields are {', '.join(FIELDS)}"
            )
        raise FactorExprError(f"unexpected {value!r} at position {pos}")

    def _call(self, name: str, pos: int) -> Node:
        if name in FIELDS:
            raise FactorExprError(f"{name} is a field, not a function (position {pos})")
        if name not in _ARITY:
            raise FactorExprError(
                f"unknown function {name!r} at position {pos}; functions are {', '.join(sorted(_ARITY))}"
            )
        self._expect("(")
        args: list[Node] = []
        if self._peek_value() != ")":
            args.append(self._expr())
            while self._peek_value() == ",":
                self._take()
                args.append(self._expr())
        self._expect(")")
        if len(args) != _ARITY[name]:
            raise FactorExprError(f"{name} takes {_ARITY[name]} argument(s), got {len(args)}")
        if name in _WINDOWED:
            _check_window(name, args[-1])
        return Call(name, tuple(args))


def _check_window(name: str, node: Node) -> None:
    if not isinstance(node, Num) or not float(node.value).is_integer():
        raise FactorExprError(f"the window for {name} must be a whole-number literal")
    minimum = _MIN_WINDOW.get(name, 1)
    if not minimum <= int(node.value) <= MAX_WINDOW:
        raise FactorExprError(f"the window for {name} must be from {minimum} to {MAX_WINDOW} rows")


def _count_nodes(node: Node) -> int:
    if isinstance(node, (Num, Field)):
        return 1
    if isinstance(node, Unary):
        return 1 + _count_nodes(node.operand)
    if isinstance(node, Binary):
        return 1 + _count_nodes(node.left) + _count_nodes(node.right)
    return 1 + sum(_count_nodes(arg) for arg in node.args)


def parse(expression: str) -> Node:
    """Parse ``expression`` into a tree. Raises FactorExprError; never evaluates anything."""
    if not isinstance(expression, str):
        raise FactorExprError("the expression must be text")
    text = expression.strip()
    if len(text) > MAX_LENGTH:
        raise FactorExprError(f"the expression is longer than {MAX_LENGTH} characters")
    node = _Parser(_tokenize(text)).parse()
    if _count_nodes(node) > MAX_NODES:
        raise FactorExprError(f"the expression has more than {MAX_NODES} parts")
    return node


def referenced_fields(node: Node) -> set[str]:
    """Names of the data fields an expression reads."""
    if isinstance(node, Field):
        return {node.name}
    if isinstance(node, Num):
        return set()
    if isinstance(node, Unary):
        return referenced_fields(node.operand)
    if isinstance(node, Binary):
        return referenced_fields(node.left) | referenced_fields(node.right)
    out: set[str] = set()
    for arg in node.args:
        out |= referenced_fields(arg)
    return out


def _is_frame(value: object) -> bool:
    return isinstance(value, pd.DataFrame)


def _need_frame(name: str, value: object) -> pd.DataFrame:
    if not _is_frame(value):
        raise FactorExprError(f"{name}() needs a price or factor series, not a constant")
    assert isinstance(value, pd.DataFrame)
    return value


def _clean(frame: pd.DataFrame) -> pd.DataFrame:
    return frame.replace([np.inf, -np.inf], np.nan)


def _rank(x: pd.DataFrame) -> pd.DataFrame:
    return x.rank(axis=1, pct=True)


def _zscore(x: pd.DataFrame) -> pd.DataFrame:
    mean = x.mean(axis=1)
    sd = x.std(axis=1, ddof=0)
    return x.sub(mean, axis=0).div(sd.where(sd > 0), axis=0)


def _log(x: pd.DataFrame) -> pd.DataFrame:
    return np.log(x.where(x > 0))


def _abs(x: pd.DataFrame) -> pd.DataFrame:
    return x.abs()


def _sign(x: pd.DataFrame) -> pd.DataFrame:
    return np.sign(x)


def _last_pct(window: np.ndarray) -> float:
    last = window[-1]
    if np.isnan(window).any() or np.isnan(last):
        return float("nan")
    return float(np.mean(window <= last))


_UNARY: dict[str, Callable[[pd.DataFrame], pd.DataFrame]] = {
    "rank": _rank,
    "zscore": _zscore,
    "log": _log,
    "abs": _abs,
    "sign": _sign,
}


def _window_fn(name: str, x: pd.DataFrame, n: int) -> pd.DataFrame:
    if name == "delay":
        return x.shift(n)
    if name == "delta":
        return x - x.shift(n)
    rolling = x.rolling(n, min_periods=n)
    if name == "ts_mean":
        return rolling.mean()
    if name == "ts_std":
        return rolling.std()
    if name == "ts_min":
        return rolling.min()
    if name == "ts_max":
        return rolling.max()
    if name == "ts_rank":
        return rolling.apply(_last_pct, raw=True)
    raise FactorExprError(f"unsupported function {name}")  # pragma: no cover - guarded by _ARITY


def _corr(x: pd.DataFrame, y: pd.DataFrame, n: int) -> pd.DataFrame:
    columns = list(x.columns)
    out = {c: x[c].rolling(n, min_periods=n).corr(y[c]) for c in columns if c in y.columns}
    return pd.DataFrame(out, index=x.index).reindex(columns=columns)


def _eval(node: Node, fields: Mapping[str, pd.DataFrame]) -> object:
    if isinstance(node, Num):
        return float(node.value)
    if isinstance(node, Field):
        if node.name not in fields:
            raise FactorExprError(f"the field {node.name!r} has no data from the provider")
        return fields[node.name]
    if isinstance(node, Unary):
        return -_eval(node.operand, fields)  # type: ignore[operator]
    if isinstance(node, Binary):
        left = _eval(node.left, fields)
        right = _eval(node.right, fields)
        if node.op == "+":
            return left + right  # type: ignore[operator]
        if node.op == "-":
            return left - right  # type: ignore[operator]
        if node.op == "*":
            return left * right  # type: ignore[operator]
        if not _is_frame(left) and not _is_frame(right) and float(right) == 0.0:  # type: ignore[arg-type]
            raise FactorExprError("division by a constant zero")
        quotient = left / right  # type: ignore[operator]
        return _clean(quotient) if _is_frame(quotient) else quotient
    assert isinstance(node, Call)
    if node.name in _UNARY:
        return _clean(_UNARY[node.name](_need_frame(node.name, _eval(node.args[0], fields))))
    if node.name == "corr":
        x = _need_frame(node.name, _eval(node.args[0], fields))
        y = _need_frame(node.name, _eval(node.args[1], fields))
        n = int(node.args[2].value)  # type: ignore[union-attr]
        return _clean(_corr(x, y, n))
    x = _need_frame(node.name, _eval(node.args[0], fields))
    n = int(node.args[1].value)  # type: ignore[union-attr]
    return _clean(_window_fn(node.name, x, n))


def evaluate(node: Node, fields: Mapping[str, pd.DataFrame]) -> pd.DataFrame:
    """Evaluate a parsed expression over field panels (all sharing one index and columns).

    Raises FactorExprError for a missing field, a constant-only expression or a
    function applied to a constant. Infinite values are returned as gaps.
    """
    value = _eval(node, fields)
    if not _is_frame(value):
        raise FactorExprError("the expression must depend on the price data (a field or a function of one)")
    assert isinstance(value, pd.DataFrame)
    return _clean(value.astype(float))


def evaluate_text(expression: str, fields: Mapping[str, pd.DataFrame]) -> pd.DataFrame:
    """Parse and evaluate in one step."""
    return evaluate(parse(expression), fields)


def grammar_summary() -> dict[str, object]:
    """Machine-readable grammar for prompts and the UI hint."""
    return {
        "fields": list(FIELDS),
        "functions": {name: _ARITY[name] for name in sorted(_ARITY)},
        "operators": ["+", "-", "*", "/"],
        "max_window": MAX_WINDOW,
        "max_length": MAX_LENGTH,
    }


__all__ = [
    "FIELDS",
    "FactorExprError",
    "MAX_LENGTH",
    "MAX_NODES",
    "MAX_WINDOW",
    "Node",
    "evaluate",
    "evaluate_text",
    "grammar_summary",
    "parse",
    "referenced_fields",
]
