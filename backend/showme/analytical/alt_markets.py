"""ALTV market analysers: TIPS and I-bond real yield, commodity futures basis and digital-asset supply.

Pure functions. Live inputs are fetched by the caller and passed in with their
as-of dates. A value that could not be fetched is ``None`` and is shown as a
gap, never replaced with a neighbouring tenor, a zero or a stale figure.

Units: every ``*_pct`` field, both in results and in the live inputs, is a
decimal fraction (0.0215 is 2.15 %). Payload percentages are decimals too, as
the form sends them.
"""

from __future__ import annotations

import re
from datetime import date, datetime
from typing import Any

from showme.analytical.mna import InputError, optional_num

TIPS_TENORS = (5, 7, 10, 20, 30)
_INFLATION_SCENARIOS = (0.0, 0.01, 0.02, 0.03, 0.04, 0.05)
_MONTH_LETTERS = "FGHJKMNQUVXZ"
# Listing cycles (month letters) and Yahoo exchange suffixes for the supported roots.
_CONTRACT_CYCLES: dict[str, str] = {
    "CL": "FGHJKMNQUVXZ", "NG": "FGHJKMNQUVXZ", "RB": "FGHJKMNQUVXZ", "HO": "FGHJKMNQUVXZ",
    "GC": "GJMQVZ", "SI": "HKNUZ", "HG": "HKNUZ",
    "ZC": "HKNUZ", "ZW": "HKNUZ", "ZS": "FHKNQUX",
    "KC": "HKNUZ", "SB": "HKV", "CT": "HKNVZ",
}
_EXCHANGES: dict[str, str] = {
    "CL": "NYM", "NG": "NYM", "RB": "NYM", "HO": "NYM",
    "GC": "CMX", "SI": "CMX", "HG": "CMX",
    "ZC": "CBT", "ZW": "CBT", "ZS": "CBT",
    "KC": "NYB", "SB": "NYB", "CT": "NYB",
}
_COIN_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")


def _num_or_none(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if out != out or out in (float("inf"), float("-inf")):
        return None
    return out


# ------------------------------------------------------------- TIPS and I-bond

def tips_ibond(p: dict[str, Any], live: dict[str, Any]) -> dict[str, Any]:
    """Real yield against nominal Treasuries, break-even inflation, scenarios and the I-bond composite.

    ``live`` holds ``real`` and ``nominal`` as ``{tenor: {"value": decimal|None, "as_of": str|None}}``
    and ``cpi_yoy`` as ``{"value": decimal|None, "as_of": str|None}``.
    """
    tenor_raw = optional_num(p, "tenor")
    tenor = int(tenor_raw) if tenor_raw is not None else 10
    if tenor not in TIPS_TENORS:
        raise InputError(f"'tenor' must be one of {', '.join(str(t) for t in TIPS_TENORS)} years.")

    real_map = live.get("real") or {}
    nominal_map = live.get("nominal") or {}
    rows: list[dict[str, Any]] = []
    for t in TIPS_TENORS:
        real_entry = real_map.get(t) or {}
        nominal_entry = nominal_map.get(t) or {}
        real = _num_or_none(real_entry.get("value"))
        nominal = _num_or_none(nominal_entry.get("value"))
        rows.append({
            "tenor_years": t,
            "real_yield_pct": real,
            "nominal_yield_pct": nominal,
            "breakeven_inflation_pct": (nominal - real) if (real is not None and nominal is not None) else None,
            "real_as_of": real_entry.get("as_of"),
            "nominal_as_of": nominal_entry.get("as_of"),
        })

    chosen = next(r for r in rows if r["tenor_years"] == tenor)
    real_chosen = chosen["real_yield_pct"]
    nominal_chosen = chosen["nominal_yield_pct"]

    # A TIPS held to maturity at a constant real yield r with CPI at x a year returns about (1+r)(1+x)-1.
    scenarios: list[dict[str, Any]] = []
    for inflation in _INFLATION_SCENARIOS:
        tips_nominal = (((1.0 + real_chosen) * (1.0 + inflation) - 1.0)
                        if real_chosen is not None else None)
        diff = (tips_nominal - nominal_chosen) if (tips_nominal is not None and nominal_chosen is not None) else None
        scenarios.append({
            "inflation_pct": inflation,
            "tips_nominal_return_pct": tips_nominal,
            "treasury_nominal_pct": nominal_chosen,
            "tips_minus_treasury_pct": diff,
        })

    cpi = live.get("cpi_yoy") or {}
    missing_live = []
    if real_chosen is None:
        missing_live.append(f"DFII{tenor}")
    if nominal_chosen is None:
        missing_live.append(f"DGS{tenor}")
    return {
        "tenor_years": tenor,
        "rows": rows,
        "selected": {
            "real_yield_pct": real_chosen,
            "nominal_yield_pct": nominal_chosen,
            "breakeven_inflation_pct": chosen["breakeven_inflation_pct"],
            "as_of": chosen["real_as_of"] or chosen["nominal_as_of"],
        },
        "cpi_yoy": {"value": _num_or_none(cpi.get("value")), "as_of": cpi.get("as_of")},
        "scenarios": scenarios,
        "ibond": _ibond_composite(p),
        "missing_live": missing_live,
        "rule": ("Real yield is the FRED TIPS yield (DFII series). Break-even inflation is the nominal "
                 "Treasury yield (DGS) minus the real yield at the same tenor. The scenario grid assumes "
                 "the real yield is held to maturity and inflation is constant. The I-bond composite uses "
                 "the fixed rate and the semi-annual inflation you enter: composite = fixed + 2 x "
                 "semi-annual inflation + fixed x semi-annual inflation. It is not taken from a live series."),
    }


def _ibond_composite(p: dict[str, Any]) -> dict[str, Any] | None:
    fixed = optional_num(p, "ibond_fixed_rate")
    semi = optional_num(p, "ibond_semiannual_inflation")
    if fixed is None and semi is None:
        return None
    missing = [k for k, v in (("ibond_fixed_rate", fixed), ("ibond_semiannual_inflation", semi))
               if v is None]
    if missing:
        return {"composite_pct": None, "fixed_rate_pct": fixed, "semiannual_inflation_pct": semi,
                "missing": missing}
    composite = fixed + 2.0 * semi + fixed * semi
    return {"composite_pct": composite, "fixed_rate_pct": fixed,
            "semiannual_inflation_pct": semi, "missing": []}


# ----------------------------------------------------- Commodity futures basis

def contract_symbol(root: str, year: int, month: int) -> str | None:
    """Yahoo futures symbol for a contract month, e.g. CL Dec 2026 -> CLZ26.NYM; None when unsupported."""
    exchange = _EXCHANGES.get(root)
    letter = _MONTH_LETTERS[month - 1]
    if exchange is None or letter not in _CONTRACT_CYCLES.get(root, ""):
        return None
    return f"{root}{letter}{year % 100:02d}.{exchange}"


def listed_months(root: str, start: date, count: int) -> list[tuple[int, int]]:
    """The next ``count`` contract (year, month) pairs on the root's listing cycle, after ``start``."""
    cycle = _CONTRACT_CYCLES.get(root, "")
    months: list[tuple[int, int]] = []
    year, month = start.year, start.month
    while len(months) < count:
        month += 1
        if month > 12:
            month, year = 1, year + 1
        if _MONTH_LETTERS[month - 1] in cycle:
            months.append((year, month))
    return months


def commodity_basis(p: dict[str, Any], quotes: dict[str, Any], *, as_of: date) -> dict[str, Any]:
    """Term structure of one futures root: contango or backwardation between adjacent listed months.

    ``quotes`` maps each Yahoo contract symbol to ``{"price": float|None, "as_of": str|None}``,
    plus ``"spot"`` for the continuous front quote. A contract without a quote is a gap, and
    the basis is never interpolated across it.
    """
    root = str(p.get("root") or "").strip().upper()
    if root not in _CONTRACT_CYCLES:
        raise InputError(f"'root' must be one of {', '.join(sorted(_CONTRACT_CYCLES))}.")
    count_raw = optional_num(p, "contracts")
    count = int(count_raw) if count_raw is not None else 4
    if not 2 <= count <= 8:
        raise InputError("'contracts' must be between 2 and 8.")

    months = listed_months(root, as_of, count)
    contracts: list[dict[str, Any]] = []
    for year, month in months:
        symbol = contract_symbol(root, year, month)
        quote = quotes.get(symbol) or {}
        contracts.append({
            "contract_month": f"{year:04d}-{month:02d}",
            "symbol": symbol,
            "price": _num_or_none(quote.get("price")),
            "as_of": quote.get("as_of"),
        })

    spot_quote = quotes.get("spot") or {}
    spot = _num_or_none(spot_quote.get("price"))
    front_price = contracts[0]["price"] if contracts else None
    # Prices are compared as ratios, so a zero or negative quote (possible for oil) is not a usable price.
    if front_price is not None and front_price <= 0:
        front_price = None
    spot_basis = (front_price / spot - 1.0) if (front_price is not None and spot and spot > 0) else None

    spreads: list[dict[str, Any]] = []
    for i in range(len(contracts) - 1):
        near, far = contracts[i], contracts[i + 1]
        (y1, m1), (y2, m2) = months[i], months[i + 1]
        gap_months = (y2 - y1) * 12 + (m2 - m1)
        if (near["price"] is None or far["price"] is None
                or near["price"] <= 0 or far["price"] <= 0):
            spreads.append({"from": near["contract_month"], "to": far["contract_month"],
                            "basis_pct": None, "annualised_pct": None, "structure": None,
                            "status": "not available"})
            continue
        ratio = far["price"] / near["price"]
        if far["price"] > near["price"]:
            structure = "contango"
        elif far["price"] < near["price"]:
            structure = "backwardation"
        else:
            structure = "flat"
        spreads.append({
            "from": near["contract_month"], "to": far["contract_month"],
            "basis_pct": ratio - 1.0,
            "annualised_pct": ratio ** (12.0 / gap_months) - 1.0,
            "structure": structure,
            "status": "ok",
        })

    return {
        "root": root,
        "exchange": _EXCHANGES[root],
        "as_of_date": as_of.isoformat(),
        "spot": {"price": spot, "as_of": spot_quote.get("as_of"), "symbol": f"{root}=F"},
        "spot_to_front_basis_pct": spot_basis,
        "contracts": contracts,
        "spreads": spreads,
        "rule": ("Contract months follow the root's listing cycle after the as-of date. Each spread is "
                 "the far contract over the near one. Annualised carry compounds the spread over the months "
                 "between the two contracts. Contango means the far contract trades above the near one. "
                 "A contract with no quote is shown as not available, not interpolated."),
    }


# ------------------------------------------------------- Digital asset supply

def digital_asset(p: dict[str, Any], snapshot: dict[str, Any] | None,
                  chart: list[dict[str, Any]] | None, *, now: datetime) -> dict[str, Any]:
    """Supply inflation and volume-to-market-cap for one CoinGecko asset.

    ``snapshot`` is the coin detail payload (its ``market_data`` block is read). ``chart`` is a
    list of points with ``t`` (ms), ``price_usd`` and ``market_cap_usd`` covering about a year.
    The one-year supply change is implied, as market cap over price at each end of the window.
    """
    coin_id = str(p.get("coin_id") or "").strip()
    if not valid_coin_id(coin_id):
        raise InputError("'coin_id' must be an exact lowercase CoinGecko id, for example bitcoin.")
    issuance = optional_num(p, "annual_issuance")
    dilution = optional_num(p, "supply_change")

    snap = snapshot if isinstance(snapshot, dict) else {}
    market = snap.get("market_data") if isinstance(snap.get("market_data"), dict) else {}

    def usd(field: str) -> float | None:
        block = market.get(field)
        return _num_or_none(block.get("usd") if isinstance(block, dict) else block)

    circulating = _num_or_none(market.get("circulating_supply"))
    total = _num_or_none(market.get("total_supply"))
    max_supply = _num_or_none(market.get("max_supply"))
    price = usd("current_price")
    market_cap = usd("market_cap")
    volume = usd("total_volume")

    max_status = "set" if (max_supply is not None and max_supply > 0) else "unset"
    remaining = ((max_supply - circulating) / circulating
                 if (max_status == "set" and circulating) else None)
    issuance_share = (issuance / circulating) if (issuance is not None and circulating) else None

    year_change = None
    implied_then = None
    if chart:
        earliest = min(chart, key=lambda r: r.get("t") or 0)
        p_then = _num_or_none(earliest.get("price_usd"))
        cap_then = _num_or_none(earliest.get("market_cap_usd"))
        if p_then and cap_then and p_then > 0:
            implied_then = cap_then / p_then
    if implied_then and market_cap is not None and price and price > 0:
        implied_now = market_cap / price
        year_change = implied_now / implied_then - 1.0

    implied_price = None
    if dilution is not None and market_cap is not None and circulating:
        implied_price = market_cap / (circulating * (1.0 + dilution))

    volume_share = (volume / market_cap) if (volume is not None and market_cap) else None
    return {
        "coin_id": coin_id,
        "name": snap.get("name"),
        "symbol": str(snap.get("symbol") or "").upper() or None,
        "price_usd": price,
        "market_cap_usd": market_cap,
        "volume_24h_usd": volume,
        "circulating_supply": circulating,
        "total_supply": total,
        "max_supply": max_supply,
        "max_supply_status": max_status,
        "supply_remaining_to_max_pct": remaining,
        "supply_change_1y_pct": year_change,
        "annual_issuance": issuance,
        "annual_issuance_pct": issuance_share,
        "supply_change_scenario_pct": dilution,
        "implied_price_after_supply_change": implied_price,
        "volume_to_market_cap_pct": volume_share,
        # The provider's own timestamp when CoinGecko gives one; the request time is only a fallback.
        "as_of": _provider_stamp(snap.get("last_updated")) or now.astimezone().isoformat(),
        "as_of_source": "CoinGecko last_updated" if _provider_stamp(snap.get("last_updated")) else "request time",
        "rule": ("A one-year supply change is implied: market cap over price at the start and at the end of "
                 "the window, because CoinGecko publishes no supply history. Annual issuance is the figure you "
                 "enter, as a share of circulating supply. Volume to market cap is the 24-hour volume over the "
                 "market cap. A missing max supply is reported as unset, not as zero."),
    }


def _provider_stamp(value: Any) -> str | None:
    """An ISO timestamp from a provider field, or None when it is absent or not parseable."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return value.strip()


SUPPORTED_ROOTS: tuple[str, ...] = tuple(sorted(_CONTRACT_CYCLES))


def valid_coin_id(value: Any) -> bool:
    """True for an exact lowercase CoinGecko id; tickers are never resolved here."""
    return bool(_COIN_ID.match(str(value or "").strip()))


__all__ = [
    "SUPPORTED_ROOTS",
    "TIPS_TENORS",
    "commodity_basis",
    "contract_symbol",
    "digital_asset",
    "listed_months",
    "tips_ibond",
    "valid_coin_id",
]
