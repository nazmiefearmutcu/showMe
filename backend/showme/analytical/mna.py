"""M&A toolkit maths: LBO, accretion/dilution, exchange ratios, synergies,
premium analysis, football-field ranges and a seeded Monte Carlo valuation.

Every function here is pure: inputs are explicit numbers supplied by the
caller, nothing is fetched, and nothing is defaulted silently. A missing
rate, fee or tax input raises :class:`InputError` so the handler can report
the exact field instead of substituting a guess. Results that cannot be
computed are returned as ``None`` (a gap), never as zero.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass
from datetime import date
from typing import Any, Iterable, Sequence

import numpy as np

from showme.analytical.fcfe_paths import value_per_share_paths

REGRESSION_MIN_ROWS = 8


class InputError(ValueError):
    """An input is missing, non-numeric or outside its valid range."""


def num(params: dict[str, Any], key: str, *, lo: float | None = None,
        hi: float | None = None, allow_zero: bool = True) -> float:
    """Return a required finite float from ``params``; raise InputError otherwise."""
    if key not in params or params[key] is None or params[key] == "":
        raise InputError(f"'{key}' is required.")
    try:
        value = float(params[key])
    except (TypeError, ValueError):
        raise InputError(f"'{key}' must be a number (got {params[key]!r}).") from None
    if not math.isfinite(value):
        raise InputError(f"'{key}' must be finite.")
    if not allow_zero and value == 0:
        raise InputError(f"'{key}' must not be zero.")
    if lo is not None and value < lo:
        raise InputError(f"'{key}' must be >= {lo} (got {value}).")
    if hi is not None and value > hi:
        raise InputError(f"'{key}' must be <= {hi} (got {value}).")
    return value


def optional_num(params: dict[str, Any], key: str) -> float | None:
    """Optional number: None when absent or blank, InputError when malformed."""
    if params.get(key) in (None, ""):
        return None
    return num(params, key)


def _ramp_fractions(raw: Any, label: str = "synergy_ramp") -> list[float]:
    """A ramp list of fractions in [0, 1]. Non-numbers raise InputError naming the list."""
    if not isinstance(raw, list):
        raise InputError(f"'{label}' must be a list of fractions per year.")
    out: list[float] = []
    for i, x in enumerate(raw):
        try:
            v = float(x)
        except (TypeError, ValueError):
            raise InputError(f"'{label}' entry {i + 1} must be a number (got {x!r}).") from None
        if not math.isfinite(v) or not 0.0 <= v <= 1.0:
            raise InputError(f"'{label}' entry {i + 1} must be a fraction between 0 and 1.")
        out.append(v)
    return out


# --------------------------------------------------------------------------- #
# Cash-flow maths
# --------------------------------------------------------------------------- #

def xirr(flows: Sequence[tuple[date, float]]) -> float | None:
    """Annualised IRR for dated flows (ACT/365). None when no sign change exists."""
    pts = [(d, float(a)) for d, a in flows if a]
    if len(pts) < 2:
        return None
    if not (any(a < 0 for _, a in pts) and any(a > 0 for _, a in pts)):
        return None
    pts.sort(key=lambda p: p[0])
    t0 = pts[0][0]
    years = [((d - t0).days / 365.0) for d, _ in pts]
    amounts = [a for _, a in pts]

    def npv(rate: float) -> float:
        base = 1.0 + rate
        return sum(a / base ** t for a, t in zip(amounts, years))

    lo, hi = -0.9999, 100.0
    f_lo, f_hi = npv(lo), npv(hi)
    if f_lo * f_hi > 0:
        return None
    for _ in range(300):
        mid = (lo + hi) / 2.0
        f_mid = npv(mid)
        if abs(f_mid) < 1e-10 or (hi - lo) < 1e-12:
            return mid
        if f_lo * f_mid < 0:
            hi, f_hi = mid, f_mid
        else:
            lo, f_lo = mid, f_mid
    return (lo + hi) / 2.0


def annuity_payment(principal: float, annual_rate: float, years: int) -> float:
    """Level annual payment on a fully amortising loan (annual compounding)."""
    if years <= 0:
        raise InputError("amortisation years must be positive.")
    if principal <= 0:
        return 0.0
    if annual_rate == 0:
        return principal / years
    return principal * annual_rate / (1.0 - (1.0 + annual_rate) ** (-years))


# --------------------------------------------------------------------------- #
# LBO
# --------------------------------------------------------------------------- #

@dataclass(frozen=True)
class Tranche:
    name: str
    amount: float
    rate: float
    amort_pct: float
    sweep: bool
    revolver: bool = False
    commitment: float | None = None


def parse_tranches(raw: Any, entry_ebitda: float) -> list[Tranche]:
    """Parse tranche rows. Each row needs name, rate, amort_pct and either amount or x_ebitda."""
    if not isinstance(raw, list) or not raw:
        raise InputError("'tranches' must be a non-empty list of debt tranches.")
    out: list[Tranche] = []
    for i, row in enumerate(raw):
        if not isinstance(row, dict):
            raise InputError(f"tranche {i + 1} must be an object.")
        name = str(row.get("name") or "").strip()
        if not name:
            raise InputError(f"tranche {i + 1} needs a name.")
        rate = num(row, "rate", lo=0.0, hi=1.0)
        amort = num(row, "amort_pct", lo=0.0, hi=1.0)
        if row.get("amount") not in (None, ""):
            amount = num(row, "amount", lo=0.0)
        elif row.get("x_ebitda") not in (None, ""):
            amount = num(row, "x_ebitda", lo=0.0) * entry_ebitda
        else:
            raise InputError(f"tranche '{name}' needs 'amount' or 'x_ebitda'.")
        revolver = bool(row.get("revolver", False))
        commitment = optional_num(row, "commitment") if revolver else None
        out.append(Tranche(name=name, amount=amount, rate=rate, amort_pct=amort,
                           sweep=bool(row.get("sweep", False)), revolver=revolver,
                           commitment=commitment))
    return out


def lbo(p: dict[str, Any], *, entry_multiple: float | None = None,
        exit_multiple: float | None = None) -> dict[str, Any]:
    """Leveraged buyout model with tranches, mandatory amortisation and cash sweep.

    Interest is charged on opening balances (no circularity). Negative free cash
    after debt service is drawn on the revolver; a draw above the commitment is
    flagged as a funding shortfall rather than hidden.
    """
    ebitda0 = num(p, "entry_ebitda", lo=0.0, allow_zero=False)
    entry_x = entry_multiple if entry_multiple is not None else num(p, "entry_multiple", lo=0.0, allow_zero=False)
    exit_x = exit_multiple if exit_multiple is not None else num(p, "exit_multiple", lo=0.0, allow_zero=False)
    # Sensitivity overrides bypass num(), so they are checked here too: a grid step
    # that goes below zero must become a gap, never a negative multiple.
    if not (entry_x > 0 and exit_x > 0 and math.isfinite(entry_x) and math.isfinite(exit_x)):
        raise InputError("entry and exit multiples must be positive.")
    growth = num(p, "ebitda_growth", lo=-1.0, hi=5.0)
    years = int(num(p, "hold_years", lo=1, hi=10))
    tax = num(p, "tax_rate", lo=0.0, hi=1.0)
    da_pct = num(p, "da_pct_ebitda", lo=0.0, hi=1.0)
    capex_pct = num(p, "capex_pct_ebitda", lo=0.0, hi=5.0)
    nwc_pct = num(p, "nwc_pct_ebitda_change", lo=-5.0, hi=5.0)
    txn_fee = num(p, "transaction_fee_pct", lo=0.0, hi=1.0)
    fin_fee = num(p, "financing_fee_pct", lo=0.0, hi=1.0)
    min_cash = num(p, "min_cash", lo=0.0)
    sweep_pct = num(p, "sweep_pct", lo=0.0, hi=1.0)
    tranches = parse_tranches(p.get("tranches"), ebitda0)

    ev = ebitda0 * entry_x
    debt_total = sum(t.amount for t in tranches if not t.revolver)
    drawn_at_close = sum(t.amount for t in tranches if t.revolver)
    uses = {
        "purchase_enterprise_value": ev,
        "transaction_fees": ev * txn_fee,
        "financing_fees": debt_total * fin_fee,
        "minimum_cash": min_cash,
    }
    total_uses = sum(uses.values())
    equity_in = total_uses - debt_total - drawn_at_close
    sources = {t.name: t.amount for t in tranches}
    sources["sponsor_equity"] = equity_in
    if equity_in <= 0:
        raise InputError("debt exceeds total uses; sponsor equity must be positive.")

    balances = {t.name: t.amount for t in tranches}
    cash = min_cash
    rev_name = next((t.name for t in tranches if t.revolver), None)
    rev_commit = next((t.commitment for t in tranches if t.revolver), None)
    schedule: list[dict[str, Any]] = []
    warnings: list[str] = []
    ebitda = ebitda0

    for year in range(1, years + 1):
        ebitda = ebitda0 * (1.0 + growth) ** year
        da = ebitda * da_pct
        capex = ebitda * capex_pct
        prior_ebitda = ebitda0 * (1.0 + growth) ** (year - 1)
        nwc = (ebitda - prior_ebitda) * nwc_pct
        interest = {t.name: balances[t.name] * t.rate for t in tranches}
        total_interest = sum(interest.values())
        ebt = ebitda - da - total_interest
        cash_tax = max(0.0, ebt) * tax
        cfads = ebitda - capex - cash_tax - nwc - total_interest  # after interest, before principal
        mandatory = {}
        for t in tranches:
            if t.revolver:
                continue
            mandatory[t.name] = min(balances[t.name], t.amort_pct * t.amount)
        free_after_mandatory = cfads - sum(mandatory.values())
        for name, amt in mandatory.items():
            balances[name] -= amt
        draw = 0.0
        repay_rev = 0.0
        sweep_paid: dict[str, float] = {}
        if free_after_mandatory < 0:
            deficit = -free_after_mandatory
            if rev_name is not None:
                draw = deficit
                balances[rev_name] += deficit
                if rev_commit is not None and balances[rev_name] > rev_commit:
                    warnings.append(f"year {year}: revolver draw exceeds commitment; funding shortfall.")
            else:
                cash += free_after_mandatory
                if cash < 0:
                    warnings.append(f"year {year}: no revolver and cash is negative; funding shortfall.")
        else:
            available = free_after_mandatory
            if rev_name is not None and balances[rev_name] > 0:
                repay_rev = min(balances[rev_name], available)
                balances[rev_name] -= repay_rev
                available -= repay_rev
            cash += available
            sweepable = [t for t in tranches if t.sweep and not t.revolver]
            pool = available * sweep_pct
            for t in sweepable:
                if pool <= 0:
                    break
                paid = min(balances[t.name], pool)
                balances[t.name] -= paid
                sweep_paid[t.name] = paid
                pool -= paid
                cash -= paid
        if cfads < 0 or ebitda - capex - cash_tax - nwc < total_interest:
            warnings.append(f"year {year}: cash flow does not cover interest before revolver support.")
        total_debt = sum(balances.values())
        schedule.append({
            "year": year,
            "ebitda": ebitda,
            "interest": total_interest,
            "cash_tax": cash_tax,
            "capex": capex,
            "cfads_after_interest": cfads,
            "mandatory_amortisation": sum(mandatory.values()),
            "cash_sweep": sum(sweep_paid.values()),
            "revolver_draw": draw,
            "revolver_repayment": repay_rev,
            "closing_debt": total_debt,
            "closing_cash": cash,
            "net_leverage_x": (total_debt - cash) / ebitda if ebitda else None,
            "interest_coverage_x": ebitda / total_interest if total_interest > 0 else None,
            "debt_balances": dict(balances),
        })

    exit_ebitda = schedule[-1]["ebitda"]
    exit_ev = exit_ebitda * exit_x
    exit_net_debt = schedule[-1]["closing_debt"] - schedule[-1]["closing_cash"]
    exit_equity = exit_ev - exit_net_debt
    moic = exit_equity / equity_in if equity_in > 0 else None
    irr = None
    if moic is not None and moic > 0:
        irr = moic ** (1.0 / years) - 1.0
    elif moic is not None:
        irr = -1.0
    return {
        "entry_multiple_x": entry_x,
        "exit_multiple_x": exit_x,
        "sources": sources,
        "uses": uses,
        "total_uses": total_uses,
        "sponsor_equity": equity_in,
        "debt_at_close": debt_total,
        "schedule": schedule,
        "exit": {
            "exit_ebitda": exit_ebitda,
            "exit_enterprise_value": exit_ev,
            "net_debt_at_exit": exit_net_debt,
            "exit_equity_value": exit_equity,
        },
        "returns": {"moic_x": moic, "irr": irr, "hold_years": years},
        "warnings": warnings,
    }


def lbo_sensitivity(p: dict[str, Any], entry_multiples: Iterable[float],
                    exit_multiples: Iterable[float]) -> dict[str, Any]:
    """IRR grid over entry (columns) and exit (rows) multiples. Cells that fail are None."""
    entries = [float(x) for x in entry_multiples]
    exits = [float(x) for x in exit_multiples]
    grid: list[list[float | None]] = []
    for ex in exits:
        row: list[float | None] = []
        for en in entries:
            try:
                row.append(lbo(p, entry_multiple=en, exit_multiple=ex)["returns"]["irr"])
            except InputError:
                row.append(None)
        grid.append(row)
    return {"entry_multiples": entries, "exit_multiples": exits, "irr": grid}


# --------------------------------------------------------------------------- #
# Accretion / dilution
# --------------------------------------------------------------------------- #

def accretion_dilution(p: dict[str, Any]) -> dict[str, Any]:
    """Pro forma EPS for a cash / stock / debt-funded deal, with breakeven synergies."""
    acq_price = num(p, "acquirer_price", lo=0.0, allow_zero=False)
    acq_shares = num(p, "acquirer_shares", lo=0.0, allow_zero=False)
    acq_ni = num(p, "acquirer_net_income")
    tgt_ni = num(p, "target_net_income")
    tgt_shares = num(p, "target_shares", lo=0.0, allow_zero=False)
    tgt_price = num(p, "target_unaffected_price", lo=0.0, allow_zero=False)
    offer_price = optional_num(p, "offer_price")
    premium = optional_num(p, "offer_premium_pct")
    if offer_price is None:
        if premium is None:
            raise InputError("give 'offer_price' or 'offer_premium_pct'.")
        offer_price = tgt_price * (1.0 + premium)
    cash_pct = num(p, "cash_pct", lo=0.0, hi=1.0)
    debt_share = num(p, "debt_share_of_cash", lo=0.0, hi=1.0)
    debt_rate = num(p, "debt_rate", lo=0.0, hi=1.0)
    cash_yield = num(p, "cash_yield", lo=0.0, hi=1.0)
    tax = num(p, "tax_rate", lo=0.0, hi=1.0)
    fee_pct = num(p, "transaction_fee_pct", lo=0.0, hi=1.0)
    syn_pre_tax = num(p, "run_rate_synergies")
    phase_in = num(p, "synergy_phase_in_pct", lo=0.0, hi=1.0)
    incr_da = num(p, "incremental_da", lo=0.0)

    equity_value = offer_price * tgt_shares
    fees = equity_value * fee_pct
    cash_consideration = equity_value * cash_pct
    stock_consideration = equity_value - cash_consideration
    new_debt = cash_consideration * debt_share
    cash_used = cash_consideration - new_debt + fees
    new_shares = stock_consideration / acq_price
    pf_shares = acq_shares + new_shares

    standalone_eps = acq_ni / acq_shares
    interest_cost = new_debt * debt_rate * (1 - tax)
    foregone_interest = cash_used * cash_yield * (1 - tax)
    amort_cost = incr_da * (1 - tax)
    synergy_after_tax = syn_pre_tax * phase_in * (1 - tax)
    pf_ni_ex_syn = acq_ni + tgt_ni - interest_cost - foregone_interest - amort_cost
    pf_ni = pf_ni_ex_syn + synergy_after_tax
    pf_eps = pf_ni / pf_shares
    accretion = pf_eps / standalone_eps - 1.0 if standalone_eps else None

    required_pf_ni = standalone_eps * pf_shares
    breakeven_after_tax = required_pf_ni - pf_ni_ex_syn
    breakeven_pre_tax = max(0.0, breakeven_after_tax / (1 - tax)) if tax < 1 else None

    return {
        "offer_price": offer_price,
        "offer_premium_pct": offer_price / tgt_price - 1.0,
        "equity_value": equity_value,
        "fees": fees,
        "consideration": {
            "cash": cash_consideration,
            "stock": stock_consideration,
            "new_debt": new_debt,
            "cash_from_balance_sheet": cash_used,
            "new_shares_issued": new_shares,
        },
        "shares": {"acquirer_standalone": acq_shares, "pro_forma": pf_shares},
        "standalone_eps": standalone_eps,
        "pro_forma_eps": pf_eps,
        "accretion_dilution_pct": accretion,
        "accretive": (accretion > 0) if accretion is not None else None,
        "pro_forma_net_income": pf_ni,
        "pre_tax_effects": {
            "interest_on_new_debt": new_debt * debt_rate,
            "foregone_interest_on_cash": cash_used * cash_yield,
            "incremental_da": incr_da,
            "synergies_phased": syn_pre_tax * phase_in,
        },
        "breakeven_synergies_pre_tax": breakeven_pre_tax,
        "synergies_assumed_pre_tax": syn_pre_tax * phase_in,
    }


def accretion_projection(p: dict[str, Any], years: int) -> list[dict[str, Any]]:
    """Year-by-year accretion using per-year growth and a synergy ramp list."""
    acq_g = num(p, "acquirer_ni_growth", lo=-1.0, hi=5.0)
    tgt_g = num(p, "target_ni_growth", lo=-1.0, hi=5.0)
    ramp_raw = p.get("synergy_ramp") or []
    if not isinstance(ramp_raw, list):
        raise InputError("'synergy_ramp' must be a list of fractions per year.")
    ramp = _ramp_fractions(ramp_raw)
    base = accretion_dilution(p)
    rows: list[dict[str, Any]] = []
    tax = num(p, "tax_rate")
    syn = num(p, "run_rate_synergies")
    # Without an explicit ramp the headline phase-in applies in every year, so year 1
    # of the projection agrees with the headline result instead of assuming 100%.
    phase_in = num(p, "synergy_phase_in_pct", lo=0.0, hi=1.0)
    for y in range(1, years + 1):
        if ramp:
            ramp_y = ramp[y - 1] if y - 1 < len(ramp) else ramp[-1]
        else:
            ramp_y = phase_in
        acq_ni = num(p, "acquirer_net_income") * (1 + acq_g) ** y
        tgt_ni = num(p, "target_net_income") * (1 + tgt_g) ** y
        shares = base["shares"]["pro_forma"]
        acq_shares = base["shares"]["acquirer_standalone"]
        standalone = acq_ni / acq_shares
        ex_syn = (acq_ni + tgt_ni - base["pre_tax_effects"]["interest_on_new_debt"] * (1 - tax)
                  - base["pre_tax_effects"]["foregone_interest_on_cash"] * (1 - tax)
                  - base["pre_tax_effects"]["incremental_da"] * (1 - tax))
        pf_ni = ex_syn + syn * ramp_y * (1 - tax)
        pf_eps = pf_ni / shares
        rows.append({
            "year": y,
            "standalone_eps": standalone,
            "pro_forma_eps": pf_eps,
            "accretion_dilution_pct": pf_eps / standalone - 1.0 if standalone else None,
            "synergy_ramp": ramp_y,
        })
    return rows


# --------------------------------------------------------------------------- #
# Exchange ratio, collars, ownership, contribution, contingent consideration
# --------------------------------------------------------------------------- #

def exchange_ratio(p: dict[str, Any]) -> dict[str, Any]:
    """Fixed, floating-value and collared exchange ratios with a payoff curve."""
    acq_ref = num(p, "acquirer_reference_price", lo=0.0, allow_zero=False)
    structure = str(p.get("structure") or "fixed").strip().lower()
    if structure not in {"fixed", "fixed_value", "fixed_ratio_collar", "fixed_value_collar"}:
        raise InputError("'structure' must be fixed, fixed_value, fixed_ratio_collar or fixed_value_collar.")
    target_price = num(p, "target_unaffected_price", lo=0.0, allow_zero=False)
    band = optional_num(p, "collar_band_pct")
    if structure.endswith("collar") and band is None:
        raise InputError("collar structures need 'collar_band_pct' (e.g. 0.10 for +/-10%).")
    if band is not None and not 0.0 <= band < 1.0:
        raise InputError("'collar_band_pct' must be in [0, 1).")

    offer_value: float | None = None
    if structure.startswith("fixed_value"):
        offer_value = num(p, "offer_value_per_share", lo=0.0, allow_zero=False)
        ratio = offer_value / acq_ref
    else:
        if p.get("exchange_ratio") not in (None, ""):
            ratio = num(p, "exchange_ratio", lo=0.0, allow_zero=False)
        else:
            ratio = num(p, "offer_price", lo=0.0, allow_zero=False) / acq_ref
    low_px = acq_ref * (1 - band) if band is not None else None
    high_px = acq_ref * (1 + band) if band is not None else None

    def value_per_share(acq_px: float) -> float:
        if structure == "fixed":
            return ratio * acq_px
        if structure == "fixed_value":
            assert offer_value is not None
            return offer_value
        if structure == "fixed_ratio_collar":
            # Ratio fixed inside the band; value stops moving outside it.
            clamped = min(max(acq_px, low_px), high_px)  # type: ignore[arg-type]
            return ratio * clamped
        # fixed_value_collar: value fixed inside the band; ratio fixed at the edge outside it.
        assert offer_value is not None
        if acq_px < low_px:  # type: ignore[operator]
            return (offer_value / low_px) * acq_px  # type: ignore[operator]
        if acq_px > high_px:  # type: ignore[operator]
            return (offer_value / high_px) * acq_px  # type: ignore[operator]
        return offer_value

    def shares_for(acq_px: float) -> float:
        return value_per_share(acq_px) / acq_px

    grid = [round(acq_ref * f, 4) for f in np.linspace(0.6, 1.4, 17).tolist()]
    payoff = [{"acquirer_price": px, "value_per_target_share": value_per_share(px),
               "exchange_ratio_effective": shares_for(px)} for px in grid]
    return {
        "structure": structure,
        "exchange_ratio_at_reference": shares_for(acq_ref),
        "value_per_target_share_at_reference": value_per_share(acq_ref),
        "premium_to_target_unaffected_pct": value_per_share(acq_ref) / target_price - 1.0,
        "collar": {"low_acquirer_price": low_px, "high_acquirer_price": high_px, "band_pct": band}
        if band is not None else None,
        "payoff": payoff,
    }


def ownership_split(p: dict[str, Any], ratio: float) -> dict[str, Any]:
    """Pro forma ownership when the target holders receive ``ratio`` acquirer shares each."""
    acq_shares = num(p, "acquirer_shares", lo=0.0, allow_zero=False)
    tgt_shares = num(p, "target_shares", lo=0.0, allow_zero=False)
    new = ratio * tgt_shares
    total = acq_shares + new
    return {
        "new_shares_issued": new,
        "pro_forma_shares": total,
        "acquirer_holders_pct": acq_shares / total,
        "target_holders_pct": new / total,
    }


def contribution(p: dict[str, Any]) -> dict[str, Any]:
    """Share of combined revenue, earnings and equity value each side contributes."""
    rows: dict[str, dict[str, float | None]] = {}
    for metric in ("revenue", "net_income", "equity_value"):
        a = optional_num(p, f"acquirer_{metric}")
        t = optional_num(p, f"target_{metric}")
        if a is None or t is None:
            rows[metric] = {"acquirer_pct": None, "target_pct": None}
            continue
        total = a + t
        if total == 0:
            rows[metric] = {"acquirer_pct": None, "target_pct": None}
            continue
        rows[metric] = {"acquirer_pct": a / total, "target_pct": t / total}
    return rows


def contingent_value(items: Any) -> dict[str, Any]:
    """PV of CVR / earnout tiers: amount x probability discounted at a required rate."""
    if not isinstance(items, list):
        raise InputError("'contingent' must be a list of tiers.")
    total = 0.0
    tiers = []
    for i, row in enumerate(items):
        if not isinstance(row, dict):
            raise InputError(f"contingent tier {i + 1} must be an object.")
        amount = num(row, "amount", lo=0.0)
        prob = num(row, "probability", lo=0.0, hi=1.0)
        years = num(row, "years", lo=0.0)
        rate = num(row, "discount_rate", lo=0.0, hi=1.0)
        pv = amount * prob / (1 + rate) ** years
        total += pv
        tiers.append({"name": str(row.get("name") or f"tier {i + 1}"), "pv": pv,
                      "expected_undiscounted": amount * prob})
    return {"tiers": tiers, "total_pv": total}


# --------------------------------------------------------------------------- #
# Synergies
# --------------------------------------------------------------------------- #

def synergies(p: dict[str, Any]) -> dict[str, Any]:
    """Itemised cost and revenue synergies with ramp, probability, integration cost and NPV."""
    years = int(num(p, "horizon_years", lo=1, hi=15))
    tax = num(p, "tax_rate", lo=0.0, hi=1.0)
    disc = num(p, "discount_rate", lo=0.0, hi=1.0)
    tg = num(p, "terminal_growth", lo=-0.5, hi=disc if disc > 0 else 0.5)
    premium_paid = optional_num(p, "premium_paid")

    def item_flows(items: Any, kind: str) -> tuple[list[float], list[dict[str, Any]]]:
        flows = [0.0] * years
        detail = []
        if items in (None, ""):
            return flows, detail
        if not isinstance(items, list):
            raise InputError(f"'{kind}' must be a list.")
        for i, row in enumerate(items):
            if not isinstance(row, dict):
                raise InputError(f"{kind} item {i + 1} must be an object.")
            name = str(row.get("name") or f"{kind} {i + 1}")
            run_rate = num(row, "run_rate", lo=0.0)
            prob = num(row, "probability", lo=0.0, hi=1.0)
            margin = num(row, "margin", lo=0.0, hi=1.0) if kind == "revenue" else 1.0
            ramp_raw = row.get("ramp")
            if not isinstance(ramp_raw, list) or not ramp_raw:
                raise InputError(f"{kind} item '{name}' needs a 'ramp' list (fraction per year).")
            ramp = _ramp_fractions(ramp_raw, label=f"{kind} item '{name}' ramp")
            contrib = []
            for y in range(years):
                frac = ramp[y] if y < len(ramp) else ramp[-1]
                value = run_rate * margin * frac * prob
                flows[y] += value
                contrib.append(value)
            detail.append({"name": name, "kind": kind, "run_rate": run_rate, "probability": prob,
                           "pre_tax_by_year": contrib})
        return flows, detail

    cost_flows, cost_detail = item_flows(p.get("cost_synergies"), "cost")
    rev_flows, rev_detail = item_flows(p.get("revenue_synergies"), "revenue")
    integ_raw = p.get("integration_costs") or []
    if not isinstance(integ_raw, list):
        raise InputError("'integration_costs' must be a list of yearly amounts.")
    integ = [float(x) for x in integ_raw] + [0.0] * max(0, years - len(integ_raw))
    integ = integ[:years]

    after_tax = []
    for y in range(years):
        pre = cost_flows[y] + rev_flows[y]
        cf = pre * (1 - tax) - integ[y] * (1 - tax)
        after_tax.append(cf)
    discounted = [cf / (1 + disc) ** (y + 1) for y, cf in enumerate(after_tax)]
    npv_explicit = sum(discounted)
    terminal = None
    if disc > tg:
        terminal = after_tax[-1] * (1 + tg) / (disc - tg) / (1 + disc) ** years
    npv = npv_explicit + (terminal or 0.0)
    cumulative = []
    running = 0.0
    for y, pv in enumerate(discounted, start=1):
        running += pv
        cumulative.append({"year": y, "cumulative_pv": running})
    return {
        "horizon_years": years,
        "by_year": [{"year": y + 1, "pre_tax_synergies": cost_flows[y] + rev_flows[y],
                     "integration_costs": integ[y], "after_tax_cash_flow": after_tax[y]}
                    for y in range(years)],
        "cost_items": cost_detail,
        "revenue_items": rev_detail,
        "npv_explicit": npv_explicit,
        "terminal_value_pv": terminal,
        "npv_total": npv,
        "premium_paid": premium_paid,
        "npv_to_premium_ratio": (npv / premium_paid) if premium_paid else None,
        "cumulative_pv": cumulative,
    }


# --------------------------------------------------------------------------- #
# Premium, fairness rule outcome, football field
# --------------------------------------------------------------------------- #

def offer_premium(p: dict[str, Any]) -> dict[str, Any]:
    """Offer premium versus 1-day, 4-week average and 52-week high prices."""
    offer = num(p, "offer_price", lo=0.0, allow_zero=False)

    def ref_price(key: str) -> float | None:
        value = optional_num(p, key)
        if value is not None and value <= 0:
            raise InputError(f"'{key}' must be a positive price when given.")
        return value

    refs = {
        "one_day_prior": ref_price("price_1d"),
        "four_week_average": ref_price("price_4w_avg"),
        "week52_high": ref_price("price_52w_high"),
    }
    premiums = {k: (offer / v - 1.0 if v else None) if v is not None else None for k, v in refs.items()}
    benchmarks = p.get("benchmark_premiums") or []
    bench_vals: list[float] = []
    if not isinstance(benchmarks, list):
        raise InputError("'benchmark_premiums' must be a list of numbers (fractions).")
    for b in benchmarks:
        try:
            bench_vals.append(float(b))
        except (TypeError, ValueError):
            raise InputError("'benchmark_premiums' must contain numbers only.") from None
    bench = None
    if bench_vals:
        qs = np.percentile(bench_vals, [25, 50, 75])
        bench = {"count": len(bench_vals), "p25": float(qs[0]), "median": float(qs[1]),
                 "p75": float(qs[2]), "mean": statistics.fmean(bench_vals)}
    return {"offer_price": offer, "reference_prices": refs, "premiums": premiums,
            "benchmark": bench}


PROCESS_ITEMS = ("market_check", "special_committee", "independent_advisor",
                 "negotiation", "timing")


def process_scorecard(p: dict[str, Any]) -> dict[str, Any]:
    """Checklist outcome. Each item is yes / no / unknown with its evidence text.

    Unknown items are counted as unknown, never as a pass or a fail. The score
    is passes divided by answered items, and it is shown with the unknown count.
    """
    raw = p.get("process") or {}
    if not isinstance(raw, dict):
        raise InputError("'process' must be an object keyed by checklist item.")
    rows = []
    passes = fails = unknowns = 0
    for key in PROCESS_ITEMS:
        entry = raw.get(key) or {}
        if not isinstance(entry, dict):
            raise InputError(f"process item '{key}' must be an object with 'answer' and 'evidence'.")
        answer = str(entry.get("answer", "unknown")).strip().lower()
        if answer not in {"yes", "no", "unknown"}:
            raise InputError(f"process item '{key}' answer must be yes, no or unknown.")
        evidence = str(entry.get("evidence") or "").strip() or None
        if answer == "yes":
            passes += 1
        elif answer == "no":
            fails += 1
        else:
            unknowns += 1
        rows.append({"item": key, "answer": answer, "evidence": evidence})
    answered = passes + fails
    return {"items": rows, "passes": passes, "fails": fails, "unknown": unknowns,
            "score": (passes / answered) if answered else None,
            "rule": "score = passes / answered items; unknown items are excluded and reported."}


FOOTBALL_LBO_IRR_BOUNDS = (0.0, 2.0)  # search range for the entry multiple's IRR
LBO_ENTRY_BRACKET = (0.5, 40.0)  # entry multiples searched for the target IRR


def lbo_price_range(p: dict[str, Any], *, shares: float, net_debt: float,
                    irr_low: float, irr_high: float) -> dict[str, Any]:
    """Per-share price a sponsor can pay for the target IRR band, on the LBO inputs.

    The entry multiple is solved by bisection so that the LBO's sponsor IRR equals
    each target. A higher target IRR needs a lower entry price, so the band's low
    price comes from ``irr_high``. Units follow the LBO: EBITDA and net debt in the
    same currency unit, shares in millions. Returns a gap with a reason when no
    entry multiple in ``LBO_ENTRY_BRACKET`` reaches the target.
    """
    if not (0.0 < irr_low <= irr_high < 5.0):
        raise InputError("LBO target IRRs must satisfy 0 < low <= high.")
    if shares <= 0:
        raise InputError("'shares_outstanding' must be positive for the LBO price range.")
    ebitda0 = num(p, "entry_ebitda", lo=0.0, allow_zero=False)

    def irr_at(entry_x: float) -> float | None:
        try:
            return lbo(p, entry_multiple=entry_x)["returns"]["irr"]
        except InputError:
            return None

    lo, hi = LBO_ENTRY_BRACKET
    # The lowest entry multiple with positive sponsor equity: debt and fees must be funded.
    tranches = parse_tranches(p.get("tranches"), ebitda0)
    debt = sum(t.amount for t in tranches if not t.revolver)
    drawn = sum(t.amount for t in tranches if t.revolver)
    fin_fee = num(p, "financing_fee_pct", lo=0.0, hi=1.0)
    txn_fee = num(p, "transaction_fee_pct", lo=0.0, hi=1.0)
    min_cash = num(p, "min_cash", lo=0.0)
    ev_floor = (debt + drawn - debt * fin_fee - min_cash) / (1.0 + txn_fee)
    lo = max(lo, ev_floor / ebitda0 * 1.001 + 1e-3)
    irr_lo = irr_at(lo)
    irr_hi = irr_at(hi)
    if irr_lo is None:
        return {"status": "insufficient_input",
                "reason": f"the LBO has no sponsor equity at a {lo:.2f}x entry (debt exceeds uses)."}
    if irr_hi is None:
        irr_hi = -1.0

    def solve(target: float) -> float | None:
        if irr_lo < target or irr_hi > target:
            return None
        a, b = lo, hi
        for _ in range(80):
            mid = (a + b) / 2.0
            value = irr_at(mid)
            if value is None:
                value = -1.0
            if value > target:
                a = mid
            else:
                b = mid
            if b - a < 1e-7:
                break
        return (a + b) / 2.0

    entry_low_price = solve(irr_high)
    entry_high_price = solve(irr_low)
    if entry_low_price is None or entry_high_price is None:
        return {"status": "insufficient_input",
                "reason": f"the target IRR band {irr_low:.0%} to {irr_high:.0%} is not reached "
                          f"between {lo:.1f}x and {hi:.1f}x entry EBITDA."}

    def per_share(entry_x: float) -> float:
        return (entry_x * ebitda0 - net_debt) / shares

    low, high = per_share(entry_low_price), per_share(entry_high_price)
    return {"status": "ok", "low": min(low, high), "high": max(low, high),
            "entry_multiple_low": min(entry_low_price, entry_high_price),
            "entry_multiple_high": max(entry_low_price, entry_high_price),
            "target_irr": [irr_low, irr_high]}


def deal_regression(p: dict[str, Any]) -> dict[str, Any]:
    """OLS of a deal term on comparable deals, solved with numpy lstsq.

    ``rows`` are deal records with ``premium`` (fraction), ``multiple`` (x EBITDA or
    revenue) and ``year``. ``target`` picks the dependent term: ``premium`` regresses
    on multiple and year, ``multiple`` regresses on premium and year. A row missing
    the dependent term or a regressor is excluded and counted. Below
    ``REGRESSION_MIN_ROWS`` usable rows the result is ``insufficient_data``, never a fit.
    """
    raw = p.get("rows")
    if not isinstance(raw, list):
        raise InputError("'rows' must be a list of deal records with premium, multiple and year.")
    target = str(p.get("target") or "premium").strip().lower()
    if target not in {"premium", "multiple"}:
        raise InputError("'target' must be premium or multiple.")
    regressors = ("multiple", "year") if target == "premium" else ("premium", "year")
    usable: list[tuple[float, list[float]]] = []
    excluded = 0
    for row in raw:
        if not isinstance(row, dict):
            excluded += 1
            continue
        vals: list[float | None] = []
        for key in (target, *regressors):
            v = row.get(key)
            try:
                f = float(v) if v not in (None, "") else None
            except (TypeError, ValueError):
                f = None
            vals.append(f if f is not None and math.isfinite(f) else None)
        if any(v is None for v in vals):
            excluded += 1
            continue
        usable.append((vals[0], vals[1:]))  # type: ignore[arg-type]
    n = len(usable)
    k = len(regressors) + 1
    base = {"target": target, "regressors": list(regressors), "rows_supplied": len(raw),
            "rows_used": n, "rows_excluded": excluded, "required_rows": REGRESSION_MIN_ROWS,
            "method": "OLS with intercept, numpy.linalg.lstsq"}
    if n < REGRESSION_MIN_ROWS:
        return {**base, "status": "insufficient_data", "coefficients": None, "r_squared": None,
                "reason": f"{n} usable deal rows; at least {REGRESSION_MIN_ROWS} complete rows "
                          "(premium, multiple and year) are needed for a fit."}
    y = np.array([u[0] for u in usable], dtype=float)
    x = np.array([[1.0, *u[1]] for u in usable], dtype=float)
    beta, _, rank, _ = np.linalg.lstsq(x, y, rcond=None)
    if rank < k:
        return {**base, "status": "collinear", "coefficients": None, "r_squared": None,
                "reason": "the regressors are collinear in these rows; no unique fit."}
    fitted = x @ beta
    resid = y - fitted
    ss_res = float(resid @ resid)
    ss_tot = float(((y - y.mean()) ** 2).sum())
    r2 = (1.0 - ss_res / ss_tot) if ss_tot > 0 else None
    dof = n - k
    se = None
    if dof > 0:
        sigma2 = ss_res / dof
        cov = sigma2 * np.linalg.pinv(x.T @ x)
        se = np.sqrt(np.clip(np.diag(cov), 0.0, None))
    names = ["intercept", *regressors]
    coefs = []
    for i, name in enumerate(names):
        s_err = float(se[i]) if se is not None else None
        coefs.append({"term": name, "estimate": float(beta[i]), "std_error": s_err,
                      "t_stat": (float(beta[i]) / s_err) if s_err else None})
    return {**base, "status": "ok", "coefficients": coefs,
            "r_squared": r2, "residual_df": dof,
            "reason": None if dof > 0 else "no residual degrees of freedom; standard errors not shown."}


def _reverse_row(bounds: dict[str, Any]) -> dict[str, Any]:
    low, high = bounds.get("low_value"), bounds.get("high_value")
    name = "Reverse DCF (stage-1 growth -20% to 60%)"
    if low is None or high is None:
        return {"method": name, "low": None, "high": None, "status": "insufficient_input",
                "reason": str(bounds.get("reason") or "reverse DCF bounds not computed.")}
    lo, hi = (min(low, high), max(low, high))
    return {"method": name, "low": lo, "high": hi, "mid": (lo + hi) / 2.0, "status": "ok",
            "reason": None, "source": "dcf_path"}


def football_field(p: dict[str, Any], *, reverse_bounds: dict[str, Any] | None = None,
                   lbo_range: dict[str, Any] | None = None) -> dict[str, Any]:
    """Per-share ranges by method. A method with missing bounds is shown as a gap.

    ``methods`` are user or prefilled ranges. ``reverse_bounds`` (from the DCF path,
    see ``dcf_reverse_bounds``) and ``lbo_range`` (from ``lbo_price_range``) add the
    computed rows. A computed row that cannot be produced is a gap with its reason.
    """
    raw_methods = p.get("methods")
    if raw_methods is None:
        raw_methods = []
    if not isinstance(raw_methods, list):
        raise InputError("'methods' must be a list of {name, low, high} ranges.")
    if not raw_methods and reverse_bounds is None and lbo_range is None:
        raise InputError("'methods' must be a non-empty list of {name, low, high} ranges.")
    current = optional_num(p, "current_price")
    rows: list[dict[str, Any]] = []
    for i, m in enumerate(raw_methods):
        if not isinstance(m, dict):
            raise InputError(f"method {i + 1} must be an object.")
        name = str(m.get("name") or f"method {i + 1}")
        low = optional_num(m, "low")
        high = optional_num(m, "high")
        if low is None or high is None:
            rows.append({"method": name, "low": None, "high": None, "status": "insufficient_input",
                         "reason": str(m.get("reason") or "low and high bounds not supplied.")})
            continue
        if low > high:
            raise InputError(f"method '{name}': low must not exceed high.")
        rows.append({"method": name, "low": low, "high": high, "mid": (low + high) / 2.0,
                     "status": "ok", "reason": None})
    if reverse_bounds is not None:
        rows.append(_reverse_row(reverse_bounds))
    if lbo_range is not None:
        name = "LBO (sponsor IRR band)"
        if lbo_range.get("status") == "ok":
            lo, hi = float(lbo_range["low"]), float(lbo_range["high"])
            rows.append({"method": name, "low": lo, "high": hi, "mid": (lo + hi) / 2.0,
                         "status": "ok", "reason": None, "source": "lbo_inputs"})
        else:
            rows.append({"method": name, "low": None, "high": None,
                         "status": "insufficient_input",
                         "reason": str(lbo_range.get("reason") or "LBO range not computed.")})
    ok = [r for r in rows if r["status"] == "ok"]
    summary = None
    if ok:
        summary = {"low": min(r["low"] for r in ok), "high": max(r["high"] for r in ok),
                   "median_mid": statistics.median(r["mid"] for r in ok)}
    return {"rows": rows, "summary": summary, "current_price": current,
            "methods_used": len(ok), "methods_total": len(rows)}


# --------------------------------------------------------------------------- #
# Seeded Monte Carlo valuation (labelled simulation)
# --------------------------------------------------------------------------- #

def monte_carlo_valuation(p: dict[str, Any]) -> dict[str, Any]:
    """Simulate a DCF under normal distributions for growth and margin.

    Each draw is valued with the DCF engine's per-share path (``fcfe_paths``): the
    starting cash flow is base revenue times margin after tax and reinvestment, grown
    by the drawn growth path. Net debt is then deducted, because this model is
    firm-level. This is a model simulation over user-set distributions, not a forecast.
    The seed and sample size are returned so the result can be reproduced.
    """
    base_rev = num(p, "base_revenue", lo=0.0, allow_zero=False)
    years = int(num(p, "years", lo=1, hi=15))
    g_mu = num(p, "growth_mean", lo=-1.0, hi=2.0)
    g_sd = num(p, "growth_sd", lo=0.0, hi=1.0)
    m_mu = num(p, "margin_mean", lo=-1.0, hi=1.0)
    m_sd = num(p, "margin_sd", lo=0.0, hi=1.0)
    reinv = num(p, "reinvestment_rate", lo=0.0, hi=1.0)
    tax = num(p, "tax_rate", lo=0.0, hi=1.0)
    wacc = num(p, "discount_rate", lo=0.0, hi=1.0)
    tg = num(p, "terminal_growth", lo=-0.5, hi=1.0)
    net_debt = num(p, "net_debt")
    shares = num(p, "shares_outstanding", lo=0.0, allow_zero=False)
    seed = int(num(p, "seed", lo=0))
    n = int(num(p, "samples", lo=100, hi=200_000))
    if wacc <= tg:
        raise InputError("discount_rate must exceed terminal_growth.")

    rng = np.random.default_rng(seed)
    growth = rng.normal(g_mu, g_sd, size=(n, years))
    margin = np.clip(rng.normal(m_mu, m_sd, size=n), -1.0, 1.0)
    # A draw below -100% growth would make revenue negative; revenue cannot go below zero.
    growth = np.maximum(growth, -1.0)
    fcfe0 = base_rev * margin * (1.0 - tax) * (1.0 - reinv)
    res = value_per_share_paths(fcfe0, growth, g_terminal=tg, discount_rate=wacc, shares=shares)
    per_share = (res["equity_value"] - net_debt) / shares
    pct = [5, 25, 50, 75, 95]
    qs = np.percentile(per_share, pct)
    return {
        "seed": seed,
        "samples": n,
        "years": years,
        "valuation_path": "showme.analytical.fcfe_paths.value_per_share_paths (DCF engine path)",
        "per_share_percentiles": {f"p{q}": float(v) for q, v in zip(pct, qs)},
        "per_share_mean": float(per_share.mean()),
        "probability_value_positive": float((per_share > 0).mean()),
        "labelled": "Monte Carlo simulation over user-set distributions; not a forecast.",
    }


__all__ = [
    "InputError",
    "REGRESSION_MIN_ROWS",
    "deal_regression",
    "lbo_price_range",
    "accretion_dilution",
    "accretion_projection",
    "annuity_payment",
    "contingent_value",
    "contribution",
    "exchange_ratio",
    "football_field",
    "lbo",
    "lbo_sensitivity",
    "monte_carlo_valuation",
    "offer_premium",
    "optional_num",
    "num",
    "ownership_split",
    "parse_tranches",
    "process_scorecard",
    "synergies",
    "xirr",
]
