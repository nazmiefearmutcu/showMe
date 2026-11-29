"""Pure analytics for the Option Monitor (OMON). No I/O, no network.

Every function here treats a missing input as a gap (``None``) and never as
zero. A ratio whose denominator is missing or zero is ``None``; a maximum-pain
strike is only named when the chain carries open interest to compute it.

Methods
-------
* PCR: put open interest (or volume) divided by call open interest (or volume),
  summed over the strikes that report that side.
* Max pain: the strike S that minimises the total intrinsic payout owed by
  option writers, ``sum_{K<S} (S-K)*CE_OI(K) + sum_{K>S} (K-S)*PE_OI(K)``.
  Strikes without an OI value on either side are excluded from the payout sum
  and reported as coverage, because a missing leg cannot be priced honestly.
* IV rank / percentile: today's ATM IV against the prior stored daily ATM IV
  history (today is excluded so the day cannot rank against itself). Until
  ``MIN_HISTORY_DAYS`` prior days exist the state is ``building_history``.
* Build-up: the four-state classification from the sign of the price change and
  the open-interest change between two snapshots.
"""

from __future__ import annotations

import math
from typing import Any, Iterable, Sequence

MIN_HISTORY_DAYS = 30
IV_HISTORY_WINDOW_DAYS = 252

BUILDUP_LONG = "long_buildup"
BUILDUP_SHORT = "short_buildup"
BUILDUP_SHORT_COVER = "short_covering"
BUILDUP_LONG_UNWIND = "long_unwinding"
BUILDUP_FLAT = "flat"


def _finite(value: Any) -> float | None:
    """A finite float, else None. Booleans and strings that do not parse are gaps."""
    if value is None or isinstance(value, bool):
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _sum_known(values: Iterable[Any]) -> tuple[float | None, int]:
    """Sum of the finite values and how many were present. ``(None, 0)`` when none."""
    total = 0.0
    count = 0
    for v in values:
        f = _finite(v)
        if f is None:
            continue
        total += f
        count += 1
    return (total, count) if count else (None, 0)


def _ratio(numerator: float | None, denominator: float | None) -> float | None:
    if numerator is None or denominator is None or denominator <= 0:
        return None
    return round(numerator / denominator, 4)


def pcr(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Put/call ratio by open interest and by traded volume, with the totals used."""
    call_oi, call_oi_n = _sum_known(r.get("call_oi") for r in rows)
    put_oi, put_oi_n = _sum_known(r.get("put_oi") for r in rows)
    call_vol, _ = _sum_known(r.get("call_volume") for r in rows)
    put_vol, _ = _sum_known(r.get("put_volume") for r in rows)
    total = len(rows)
    missing_oi = sum(
        1 for r in rows if _finite(r.get("call_oi")) is None or _finite(r.get("put_oi")) is None
    )
    if call_oi_n == 0 or put_oi_n == 0:
        caveat: str | None = (
            "No usable open interest for one side, so the open-interest ratio is not computed."
        )
    elif missing_oi > 0:
        caveat = (
            f"Open interest missing on {missing_oi} of {total} strikes; the ratio sums only "
            "the strikes that report it."
        )
    else:
        caveat = None
    return {
        "pcr_oi": _ratio(put_oi, call_oi),
        "pcr_volume": _ratio(put_vol, call_vol),
        "call_oi": call_oi,
        "put_oi": put_oi,
        "call_volume": call_vol,
        "put_volume": put_vol,
        "basis": "open_interest and traded volume, summed over strikes reporting each side",
        "caveat": caveat,
    }


def atm_strike(rows: Sequence[dict[str, Any]], spot: float | None) -> float | None:
    """The listed strike nearest to spot (lower strike on a tie), or None."""
    s = _finite(spot)
    strikes = [k for k in (_finite(r.get("strike")) for r in rows) if k is not None]
    if s is None or not strikes:
        return None
    return min(strikes, key=lambda k: (abs(k - s), k))


def max_pain(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Max-pain strike and the full writer-payout curve over the chain.

    ``curve`` holds one entry per strike with ``pain`` set to the payout in
    contract-currency units, or None when that strike cannot be priced.
    """
    strikes: list[tuple[float, float | None, float | None]] = []
    for r in rows:
        k = _finite(r.get("strike"))
        if k is None:
            continue
        strikes.append((k, _finite(r.get("call_oi")), _finite(r.get("put_oi"))))
    strikes.sort(key=lambda t: t[0])
    if not strikes:
        return _no_max_pain("no strikes in the chain")

    priced_both = sum(1 for _, c, p in strikes if c is not None and p is not None)
    coverage = round(priced_both / len(strikes), 4)
    if not any(c is not None or p is not None for _, c, p in strikes):
        return _no_max_pain("no open interest reported on any strike", coverage=coverage)

    curve: list[dict[str, Any]] = []
    best_strike: float | None = None
    best_pain: float | None = None
    for s, _, _ in strikes:
        pain = 0.0
        for k, call_oi, put_oi in strikes:
            if k < s and call_oi is not None:
                pain += (s - k) * call_oi
            elif k > s and put_oi is not None:
                pain += (k - s) * put_oi
        curve.append({"strike": s, "pain": round(pain, 2)})
        if best_pain is None or pain < best_pain:
            best_pain = pain
            best_strike = s

    return {
        "max_pain_strike": best_strike,
        "min_pain": round(best_pain, 2) if best_pain is not None else None,
        "curve": curve,
        "coverage": coverage,
        "method": (
            "Writer intrinsic payout at each strike expiry: calls below the strike and puts "
            "above it, weighted by open interest. Lowest total is max pain."
        ),
        "caveat": (
            f"Open interest is complete for {round(coverage * 100, 1)}% of strikes; "
            "missing legs are excluded from the payout, so low coverage weakens the estimate."
            if coverage < 1
            else None
        ),
    }


def _no_max_pain(reason: str, coverage: float | None = None) -> dict[str, Any]:
    return {
        "max_pain_strike": None,
        "min_pain": None,
        "curve": [],
        "coverage": coverage,
        "method": "Writer intrinsic payout at each strike expiry, weighted by open interest.",
        "caveat": f"Max pain not computed: {reason}.",
    }


def iv_rank(
    history: Sequence[tuple[str, float | None]],
    today_iv: float | None,
    today: str,
    *,
    min_days: int = MIN_HISTORY_DAYS,
    window: int = IV_HISTORY_WINDOW_DAYS,
) -> dict[str, Any]:
    """Rank and percentile of today's ATM IV against prior stored daily ATM IV.

    ``history`` is (ISO date, ATM IV) pairs. Only dates strictly before
    ``today`` count, and only finite values. Below ``min_days`` prior days the
    value is None and the state says the history is still building.
    """
    prior = sorted(
        ((d, v) for d, v in history if d < today and _finite(v) is not None),
        key=lambda t: t[0],
    )[-window:]
    days = len(prior)
    base: dict[str, Any] = {
        "window_days": window,
        "history_days": days,
        "required_days": min_days,
        "collecting_since": prior[0][0] if prior else None,
        "rank": None,
        "percentile": None,
        "today_iv": _finite(today_iv),
    }
    if base["today_iv"] is None:
        return {**base, "status": "no_iv", "reason": "no finite ATM IV today"}
    if days < min_days:
        return {
            **base,
            "status": "building_history",
            "reason": f"{days} of {min_days} prior trading days stored; ranks appear after {min_days}.",
        }
    values = [float(v) for _, v in prior]
    lo, hi = min(values), max(values)
    today_val = base["today_iv"]
    if hi <= lo:
        return {**base, "status": "flat_history", "reason": "stored IV history has no range."}
    rank = (today_val - lo) / (hi - lo) * 100.0
    pct = sum(1 for v in values if v <= today_val) / days * 100.0
    return {
        **base,
        "status": "ok",
        "rank": round(min(max(rank, 0.0), 100.0), 1),
        "percentile": round(pct, 1),
        "reason": None,
    }


def classify_buildup(
    price_change: float | None,
    oi_change: float | None,
    min_price_move: float = 0.0,
) -> str | None:
    """Four-state build-up label from the price and open-interest changes.

    Returns None when either change is unknown (never a guessed state).
    A price move within ``min_price_move`` or an unchanged OI is ``flat``.
    """
    p = _finite(price_change)
    o = _finite(oi_change)
    if p is None or o is None:
        return None
    if abs(p) <= min_price_move or o == 0:
        return BUILDUP_FLAT
    if p > 0 and o > 0:
        return BUILDUP_LONG
    if p < 0 and o > 0:
        return BUILDUP_SHORT
    if p > 0 and o < 0:
        return BUILDUP_SHORT_COVER
    return BUILDUP_LONG_UNWIND


def buildup_rows(
    current: dict[float, Sequence[Any]],
    previous: dict[float, Sequence[Any]] | None,
    *,
    min_price_move: float = 0.0,
) -> list[dict[str, Any]]:
    """Per-strike, per-side build-up rows between two strike maps.

    A strike map value is ``[call_oi, put_oi, call_last, put_last]``. Without a
    previous map (or for a strike missing from it) no row is produced for it.
    """
    if not previous:
        return []
    out: list[dict[str, Any]] = []
    for strike in sorted(current):
        if strike not in previous:
            continue
        cur = current[strike]
        prev = previous[strike]
        for side, oi_idx, ltp_idx in (("call", 0, 2), ("put", 1, 3)):
            oi_now, oi_prev = _finite(cur[oi_idx]), _finite(prev[oi_idx])
            ltp_now, ltp_prev = _finite(cur[ltp_idx]), _finite(prev[ltp_idx])
            oi_chg = oi_now - oi_prev if oi_now is not None and oi_prev is not None else None
            ltp_chg = ltp_now - ltp_prev if ltp_now is not None and ltp_prev is not None else None
            out.append(
                {
                    "strike": strike,
                    "side": side,
                    "ltp": ltp_now,
                    "ltp_prev": ltp_prev,
                    "ltp_change_pct": _pct(ltp_chg, ltp_prev),
                    "oi": oi_now,
                    "oi_prev": oi_prev,
                    "oi_change": oi_chg,
                    "oi_change_pct": _pct(oi_chg, oi_prev),
                    "state": classify_buildup(ltp_chg, oi_chg, min_price_move),
                }
            )
    return out


def _pct(change: float | None, base: float | None) -> float | None:
    if change is None or base is None or base == 0:
        return None
    return round(change / base * 100.0, 2)


def buildup_counts(rows: Sequence[dict[str, Any]]) -> dict[str, int]:
    """How many build-up rows fall into each state (unknown states are not counted)."""
    counts = {
        BUILDUP_LONG: 0,
        BUILDUP_SHORT: 0,
        BUILDUP_SHORT_COVER: 0,
        BUILDUP_LONG_UNWIND: 0,
        BUILDUP_FLAT: 0,
    }
    for r in rows:
        state = r.get("state")
        if state in counts:
            counts[state] += 1
    return counts
