"""Bare-code normalisation for China A-share and Hong Kong tickers.

``600519`` becomes ``600519.SS``, ``000001`` becomes ``000001.SZ`` and
``430047``, ``8xxxxx`` or ``92xxxx`` become ``.BJ``. Hong Kong codes are
padded to four digits (``00700`` -> ``0700.HK``). A code whose exchange cannot
be determined from its digits is refused (``None``), never guessed.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_PREFIX_RE = re.compile(r"^(SH|SZ|BJ)(\d{6})$")
_SUFFIX_RE = re.compile(r"^(\d{1,6})\.(SS|SZ|BJ|HK|SH)$")
_BARE_DIGITS_RE = re.compile(r"^\d{1,6}$")

_PREFIX_TO_SUFFIX = {"SH": "SS", "SZ": "SZ", "BJ": "BJ"}


@dataclass(frozen=True)
class AsiaSymbol:
    """A resolved ticker. ``symbol`` is the Yahoo-style form used by the quote service."""

    symbol: str
    code: str
    exchange: str  # SS | SZ | BJ | HK
    market: str  # CN | HK

    @property
    def is_cn(self) -> bool:
        return self.market == "CN"

    @property
    def secucode(self) -> str | None:
        """Eastmoney datacenter key such as ``600519.SH``; None for Hong Kong."""
        if not self.is_cn:
            return None
        return f"{self.code}.{'SH' if self.exchange == 'SS' else self.exchange}"

    @property
    def secid(self) -> str:
        """Eastmoney security id (market prefix + code) for the push2 endpoints."""
        if self.exchange == "HK":
            return f"116.{self.code.zfill(5)}"
        return f"{'1' if self.exchange == 'SS' else '0'}.{self.code}"


def _cn_exchange_for_bare(code: str) -> str | None:
    """Exchange suffix for a bare six-digit A-share code, from its leading digits.

    Shanghai B-shares (900xxx) resolve to SS and Shenzhen B-shares (2xxxxx) to SZ.
    Other 9xxxxx codes are refused: they are not a listed range.
    """
    if code.startswith(("6", "5")) or code.startswith("900"):
        return "SS"
    if code.startswith(("92", "4", "8")):
        return "BJ"
    if code.startswith(("0", "1", "2", "3")):
        return "SZ"
    return None


def normalise_symbol(raw: object) -> AsiaSymbol | None:
    """Resolve a user-typed CN/HK ticker, or None when it cannot be placed safely."""
    text = str(raw or "").strip().upper()
    if not text:
        return None

    prefixed = _PREFIX_RE.match(text)
    if prefixed:
        exchange = _PREFIX_TO_SUFFIX[prefixed.group(1)]
        return AsiaSymbol(f"{prefixed.group(2)}.{exchange}", prefixed.group(2), exchange, "CN")

    suffixed = _SUFFIX_RE.match(text)
    if suffixed:
        digits, suffix = suffixed.group(1), suffixed.group(2)
        if suffix == "HK":
            code = f"{int(digits):04d}"
            return AsiaSymbol(f"{code}.HK", code, "HK", "HK")
        if len(digits) != 6:
            return None
        exchange = "SS" if suffix == "SH" else suffix
        # A typed suffix must agree with the digit range: 600519.SZ is refused, not fetched.
        if _cn_exchange_for_bare(digits) != exchange:
            return None
        return AsiaSymbol(f"{digits}.{exchange}", digits, exchange, "CN")

    if _BARE_DIGITS_RE.match(text):
        if len(text) == 6:
            exchange = _cn_exchange_for_bare(text)
            if exchange is None:
                return None
            return AsiaSymbol(f"{text}.{exchange}", text, exchange, "CN")
        code = f"{int(text):04d}"
        return AsiaSymbol(f"{code}.HK", code, "HK", "HK")
    return None


def eastmoney_symbol(code: str, market_code: str) -> AsiaSymbol | None:
    """Build a symbol from an Eastmoney row code (6 digits, or 5 digits for HK)."""
    if market_code == "HK":
        return normalise_symbol(f"{code}.HK")
    return normalise_symbol(code)


REGIONS: tuple[str, ...] = ("CN A", "CN B", "HK", "US")

_US_TICKER_RE = re.compile(r"^[A-Z]{1,5}(-[A-Z])?$")


def is_b_share(sym: AsiaSymbol) -> bool:
    """True for Shanghai B-shares (900xxx.SS) and Shenzhen B-shares (2xxxxx.SZ)."""
    if not sym.is_cn:
        return False
    return (sym.exchange == "SS" and sym.code.startswith("900")) or (
        sym.exchange == "SZ" and sym.code.startswith("2")
    )


def region_of(raw: object) -> str | None:
    """Listing region of a ticker by its exchange suffix: CN A, CN B, HK or US.

    Returns None for tickers that are neither a resolvable CN/HK code nor a plain
    US ticker (for example Tokyo ``.T`` or Korean ``.KS``), so a region filter
    never claims a listing it cannot place.
    """
    text = str(raw or "").strip().upper()
    if not text:
        return None
    if _US_TICKER_RE.match(text):
        return "US"
    sym = normalise_symbol(text)
    if sym is None:
        return None
    if sym.market == "HK":
        return "HK"
    return "CN B" if is_b_share(sym) else "CN A"


def bare_numeric_symbol(raw: object) -> AsiaSymbol | None:
    """Resolve a bare digit code only (600519, 0700); suffixed or alphabetic tickers are not touched."""
    text = str(raw or "").strip()
    if not _BARE_DIGITS_RE.match(text):
        return None
    return normalise_symbol(text)


__all__ = [
    "REGIONS",
    "AsiaSymbol",
    "bare_numeric_symbol",
    "eastmoney_symbol",
    "is_b_share",
    "normalise_symbol",
    "region_of",
]
