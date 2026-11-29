"""Bare China A-share and Hong Kong codes for the equity panels (FA, HDS).

A six-digit code such as ``600519`` or a Hong Kong code such as ``700`` is
resolved with the Asia symbol rules to the Yahoo-style ticker the yfinance
adapter understands (``600519.SS``, ``0700.HK``). Anything else, including US
tickers and already-suffixed symbols, is returned unchanged. A code whose
exchange cannot be read from its digits is also left as typed, so the existing
"no provider" state names the symbol the user entered.
"""

from __future__ import annotations

from dataclasses import replace

from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.asia.symbols import bare_numeric_symbol, region_of

_EXCHANGE_NAMES = {"SS": "SSE", "SZ": "SZSE", "BJ": "BSE", "HK": "HKEX"}


def resolve_bare_cn_instrument(instrument: Instrument) -> tuple[Instrument, bool]:
    """Return ``(instrument, resolved)``; ``resolved`` is True when a bare code was rewritten."""
    sym = bare_numeric_symbol(instrument.symbol)
    if sym is None:
        return instrument, False
    metadata = {
        **instrument.metadata,
        "input_symbol": instrument.symbol,
        "listing_region": region_of(sym.symbol),
    }
    resolved = replace(
        instrument,
        symbol=sym.symbol,
        exchange=_EXCHANGE_NAMES.get(sym.exchange, sym.exchange),
        currency="HKD" if sym.market == "HK" else "CNY",
        metadata=metadata,
    )
    return resolved, True
