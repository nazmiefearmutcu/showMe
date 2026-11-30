"""Contract resolution for OCC option legs against a listed option chain.

A basket leg is only sent when its contract is listed: the expiry must be one of
the underlying's listed expiries and the strike must be listed for the leg's side
(CALL or PUT). The listing comes from the keyless yfinance option chain the engine
already uses. When the chain cannot be read the leg is refused as unverified, never
assumed listed. Pure checks take a :class:`OptionListing`, so tests never touch
the network.
"""

from __future__ import annotations

import math
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

ListingFn = Callable[[str, str], Awaitable["OptionListing | None"]]

# Strikes listed in a refusal so the user can see the nearest real contracts.
_NEAREST_COUNT = 3


@dataclass(frozen=True)
class OptionListing:
    """What the chain lists for one underlying and one expiry (YYYY-MM-DD)."""

    root: str
    expiry: str
    expiries: frozenset[str]
    calls: frozenset[float] = field(default_factory=frozenset)
    puts: frozenset[float] = field(default_factory=frozenset)
    as_of: str | None = None


def _nearest(strikes: frozenset[float], strike: float) -> str:
    if not strikes:
        return "none listed"
    near = sorted(strikes, key=lambda s: (abs(s - strike), s))[:_NEAREST_COUNT]
    return ", ".join(f"{s:g}" for s in sorted(near))


def listing_problem(
    listing: OptionListing | None,
    *,
    root: str,
    expiry: str,
    is_call: bool,
    strike: float,
    unverified_reason: str = "",
) -> str | None:
    """Why the contract is not listed, or None when the chain lists it.

    ``listing`` None means the chain could not be read; the leg is refused as
    unverified rather than assumed listed.
    """
    side = "CALL" if is_call else "PUT"
    if listing is None:
        detail = f": {unverified_reason}" if unverified_reason else ""
        return f"listing could not be verified, option chain unavailable for {root} {expiry}{detail}"
    if expiry not in listing.expiries:
        return f"expiry {expiry} is not listed for {root}"
    strikes = listing.calls if is_call else listing.puts
    if not any(math.isclose(s, strike, abs_tol=1e-6) for s in strikes):
        return (
            f"strike {strike:g} {side} is not listed for {root} {expiry} "
            f"(nearest listed: {_nearest(strikes, strike)})"
        )
    return None


async def yfinance_listing(root: str, expiry: str, timeout: float = 6.0) -> OptionListing | None:
    """Option listing for ``root`` at ``expiry`` from the keyless yfinance chain.

    Returns None when the chain cannot be read (network, rate limit, unknown
    symbol). An expiry the chain does not list comes back as a listing with no
    strikes, so the caller can name the missing expiry.
    """
    from showme.engine.core.base_data_source import DataKind, DataRequest
    from showme.engine.data_sources.equity.yfinance_adapter import YFinanceAdapter

    adapter = YFinanceAdapter()
    result: dict[str, Any] = await adapter.fetch(DataRequest(
        kind=DataKind.OPTIONS_CHAIN,
        symbols=[root],
        extra={"expiry": expiry, "timeout": timeout},
    ))
    if not isinstance(result, dict):
        return None
    expiries = frozenset(str(e) for e in (result.get("expiries") or []) if e)
    if not expiries:
        return None
    if expiry not in expiries:
        return OptionListing(root=root, expiry=expiry, expiries=expiries)
    if str(result.get("expiry") or "") != expiry:
        return None

    def _strikes(frame: Any) -> frozenset[float]:
        if frame is None or "strike" not in getattr(frame, "columns", []):
            return frozenset()
        values = []
        for raw in frame["strike"].tolist():
            try:
                value = float(raw)
            except (TypeError, ValueError):
                continue
            if math.isfinite(value) and value > 0:
                values.append(round(value, 3))
        return frozenset(values)

    calls = _strikes(result.get("calls"))
    puts = _strikes(result.get("puts"))
    if not calls and not puts:
        return None
    return OptionListing(root=root, expiry=expiry, expiries=expiries, calls=calls, puts=puts)
