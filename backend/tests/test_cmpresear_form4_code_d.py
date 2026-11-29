"""FORM4: a disposition to the issuer (code D) is not an open-market sale (research-form4-10b5-owned-after).

Code D must not be typed as a sell, and must not change the Rule 10b5-1 sales share; only
open-market sales (code S) form the denominator. Fixtures only, no network.
"""

from __future__ import annotations

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.equity import form4 as _form4_module  # noqa: F401  (registers FORM4)
from showme.engine.functions.equity.form4_xml import parse_form4_xml, plan_sales_summary


def _txn(code: str, shares: str, price: str, flag: str | None) -> str:
    flag_xml = f"<aff10b5One>{flag}</aff10b5One>" if flag is not None else ""
    return (
        "<nonDerivativeTransaction>"
        "<securityTitle><value>Common Stock</value></securityTitle>"
        "<transactionDate><value>2026-09-28</value></transactionDate>"
        f"<transactionCoding><transactionCode>{code}</transactionCode></transactionCoding>"
        "<transactionAmounts>"
        f"<transactionShares><value>{shares}</value></transactionShares>"
        f"<transactionPricePerShare><value>{price}</value></transactionPricePerShare>"
        "<transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>"
        "</transactionAmounts>"
        "<postTransactionAmounts><sharesOwnedFollowingTransaction><value>1000</value>"
        "</sharesOwnedFollowingTransaction></postTransactionAmounts>"
        f"{flag_xml}"
        "</nonDerivativeTransaction>"
    )


def _doc(*transactions: str) -> str:
    return (
        '<?xml version="1.0"?><ownershipDocument>'
        "<issuer><issuerTradingSymbol>AAPL</issuerTradingSymbol></issuer>"
        "<reportingOwner><reportingOwnerId><rptOwnerName>DOE JANE</rptOwnerName></reportingOwnerId>"
        "</reportingOwner>"
        "<nonDerivativeTable>" + "".join(transactions) + "</nonDerivativeTable></ownershipDocument>"
    )


def test_form4_is_registered() -> None:
    assert FunctionRegistry.get("FORM4") is not None


def test_code_d_is_not_typed_as_a_sell() -> None:
    rows = parse_form4_xml(_doc(_txn("D", "500", "100", "1")))["transactions"]
    assert rows[0]["code"] == "D"
    assert rows[0]["transaction_type"] == "other"


def test_code_d_does_not_enter_the_plan_share_denominator() -> None:
    rows = parse_form4_xml(_doc(
        _txn("S", "1000", "200", "1"),   # open-market sale, under a plan
        _txn("D", "9000", "100", "0"),   # disposition to issuer, not a sale
    ))["transactions"]
    summary = plan_sales_summary(rows)
    assert summary["sales_count"] == 1
    assert summary["sales_value"] == 200000.0
    assert summary["plan_share_pct"] == 100.0


def test_code_d_with_no_flag_does_not_withhold_the_share() -> None:
    # A disposition that carries no 10b5-1 element is outside the sales set, so it cannot
    # make the share unknown.
    rows = parse_form4_xml(_doc(
        _txn("S", "1000", "200", "0"),
        _txn("D", "9000", "100", None),
    ))["transactions"]
    summary = plan_sales_summary(rows)
    assert summary["flag_unknown_count"] == 0
    assert summary["plan_share_pct"] == 0.0
