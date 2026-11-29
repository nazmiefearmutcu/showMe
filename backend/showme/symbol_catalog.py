"""Curated instrument catalogs for the scoped symbol search (FX, ETF, INDEX).

The free listing sources hold no live FX, ETF or index directory. These
catalogs are fixed, reviewed lists of common instruments, not market data:
every result says so (``scope: "catalog"``). Nothing here carries a price,
and a symbol missing from the list is simply not offered.
"""

from __future__ import annotations

import re
from typing import Any

# Common equity indices. Names are the published index names.
INDEX_CATALOG: tuple[tuple[str, str], ...] = (
    ("^GSPC", "S&P 500"),
    ("^DJI", "Dow Jones Industrial Average"),
    ("^IXIC", "Nasdaq Composite"),
    ("^NDX", "Nasdaq-100"),
    ("^RUT", "Russell 2000"),
    ("^VIX", "Cboe Volatility Index"),
    ("^FTSE", "FTSE 100"),
    ("^GDAXI", "DAX Performance Index"),
    ("^FCHI", "CAC 40"),
    ("^STOXX50E", "Euro Stoxx 50"),
    ("^N225", "Nikkei 225"),
    ("^HSI", "Hang Seng Index"),
    ("^KS11", "KOSPI Composite"),
    ("^AXJO", "S&P/ASX 200"),
    ("^BSESN", "S&P BSE Sensex"),
    ("^NSEI", "Nifty 50"),
    ("^BVSP", "Bovespa Index"),
    ("^GSPTSE", "S&P/TSX Composite"),
)

_CORE = re.compile(r"[^a-z0-9]")


def _core(text: str) -> str:
    """Lower-case letters and digits only, with a trailing Yahoo marker removed."""
    base = text.strip().lower().lstrip("^")
    if base.endswith("=x"):
        base = base[:-2]
    return _CORE.sub("", base)


def _fx_universe() -> list[str]:
    from showme.mis import MIS_UNIVERSES

    return list(MIS_UNIVERSES.get("FX", []))


def _etf_universe() -> list[str]:
    from showme.mis import MIS_UNIVERSES

    return list(MIS_UNIVERSES.get("ETF", []))


def catalog_matches(asset_class: str, text: str, limit: int = 8) -> list[dict[str, Any]]:
    """Catalog rows for ``asset_class`` whose symbol or name matches ``text``.

    Symbol prefixes rank first, then word-prefix name matches. Returns an
    empty list for classes this catalog does not cover.
    """
    needle = _core(text)
    if not needle:
        return []
    if asset_class == "FX":
        rows = [(sym, None) for sym in _fx_universe()]
    elif asset_class == "ETF":
        rows = [(sym, None) for sym in _etf_universe()]
    elif asset_class == "INDEX":
        rows = list(INDEX_CATALOG)
    else:
        return []

    starts: list[dict[str, Any]] = []
    names: list[dict[str, Any]] = []
    for sym, name in rows:
        core_sym = _core(sym)
        if core_sym.startswith(needle):
            starts.append(_row(sym, name, asset_class))
        elif name and any(_core(w).startswith(needle) for w in name.split() if _core(w)):
            names.append(_row(sym, name, asset_class))
    return (starts + names)[:limit]


def _row(symbol: str, name: str | None, asset_class: str) -> dict[str, Any]:
    return {
        "symbol": symbol,
        "name": name,
        "exchange": None,
        "asset_class": asset_class,
    }


__all__ = ["INDEX_CATALOG", "catalog_matches"]
