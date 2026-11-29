"""Form 4 XML parsing for FORM4: per-trade rows, shares owned after, and the Rule 10b5-1 flag.

The SEC submissions index only gives filing metadata. The per-trade facts live in the
Form 4 ownership XML document. This module reads that document (stdlib ElementTree on
text the SEC adapter already fetched) and never guesses a missing field:

* ``aff_10b5_1`` is True or False only when the ``aff10b5One`` element is present with a
  boolean value; an absent element is None (unknown), not False.
* ``shares_owned_after`` is the ``sharesOwnedFollowingTransaction`` value, or None.
* The plan share of sales is computed only when every sale carries a known flag.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from typing import Any

# Open-market and other transaction codes, labelled for the table. Anything not
# listed is kept under its raw code with type "other".
CODE_LABELS: dict[str, tuple[str, str]] = {
    "P": ("buy", "Open-market purchase"),
    "S": ("sell", "Open-market sale"),
    "A": ("grant", "Grant or award"),
    "M": ("option_exercise", "Derivative exercise or conversion"),
    "G": ("gift", "Gift"),
    "F": ("other", "Tax withholding"),
    # Disposition to the issuer is not an open-market sale: it is not a "sell" for the
    # buy/sell tallies and never enters the Rule 10b5-1 sales share.
    "D": ("other", "Disposition to issuer"),
    "C": ("other", "Conversion of derivative"),
    "J": ("other", "Other acquisition or disposition"),
}

_TRUE = {"1", "true", "yes"}
_FALSE = {"0", "false", "no"}


def _text_of(node: ET.Element | None, path: str) -> str | None:
    """Text of ``path`` under ``node``; a ``value`` child is preferred when present."""
    if node is None:
        return None
    target = node.find(path)
    if target is None:
        return None
    value = target.find("value")
    raw = value.text if value is not None else target.text
    text = (raw or "").strip()
    return text or None


def _number(node: ET.Element | None, path: str) -> float | None:
    text = _text_of(node, path)
    if text is None:
        return None
    try:
        return float(text.replace(",", ""))
    except ValueError:
        return None


def _flag(node: ET.Element | None) -> bool | None:
    """Boolean for an ``aff10b5One`` element; None when the element is absent or not boolean."""
    if node is None:
        return None
    element = node.find("aff10b5One")
    if element is None:
        return None
    text = (element.text or "").strip().lower()
    if text in _TRUE:
        return True
    if text in _FALSE:
        return False
    return None


def parse_form4_xml(xml_text: str) -> dict[str, Any]:
    """Parse one Form 4 ownership document.

    Returns ``{"reporting_owner", "officer_title", "issuer_symbol", "document_flag",
    "transactions"}``. Raises ``ValueError`` when the text is not an ownership document.
    """
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as exc:
        raise ValueError(f"not a Form 4 XML document: {exc}") from exc
    if root.tag.split("}")[-1] != "ownershipDocument":
        raise ValueError("not a Form 4 ownership document")

    owner = root.find("reportingOwner")
    reporting_owner = _text_of(owner, "reportingOwnerId/rptOwnerName")
    officer_title = _text_of(owner, "reportingOwnerRelationship/officerTitle")
    issuer_symbol = _text_of(root, "issuer/issuerTradingSymbol")
    document_flag = _flag(root)

    transactions: list[dict[str, Any]] = []
    table = root.find("nonDerivativeTable")
    for txn in (table.findall("nonDerivativeTransaction") if table is not None else []):
        code = (_text_of(txn, "transactionCoding/transactionCode") or "").upper() or None
        side, label = CODE_LABELS.get(code or "", ("other", "Other transaction"))
        acquired = _text_of(txn, "transactionAmounts/transactionAcquiredDisposedCode")
        shares = _number(txn, "transactionAmounts/transactionShares")
        price = _number(txn, "transactionAmounts/transactionPricePerShare")
        owned_after = _number(txn, "postTransactionAmounts/sharesOwnedFollowingTransaction")
        flag = _flag(txn)
        if flag is None:
            flag = document_flag
        value = shares * price if shares is not None and price is not None else None
        transactions.append({
            "security": _text_of(txn, "securityTitle"),
            "transaction_date": _text_of(txn, "transactionDate"),
            "code": code,
            "transaction_type": side,
            "transaction": label,
            "acquired_disposed": acquired.upper() if acquired else None,
            "shares": shares,
            "price": price,
            "value": value,
            "shares_owned_after": owned_after,
            "aff_10b5_1": flag,
        })
    return {
        "reporting_owner": reporting_owner,
        "officer_title": officer_title,
        "issuer_symbol": issuer_symbol,
        "document_flag": document_flag,
        "transactions": transactions,
    }


def plan_sales_summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Share of sold value executed under a Rule 10b5-1 plan.

    Only priced sales enter the sold value. ``plan_share_pct`` is None unless every
    sale carries a known flag AND a price: an unpriced sale cannot be weighted, and
    dropping it silently would change the denominator, so it withholds the share too.
    An unknown flag never reads as discretionary.
    """
    # Only open-market sales (code S). A disposition to the issuer (code D) or a tax
    # withholding (F) is not a sale, so it must not change the plan-share denominator.
    all_sales = [
        r for r in rows
        if r.get("transaction_type") == "sell" and str(r.get("code") or "").upper() == "S"
    ]
    sales = [r for r in all_sales if r.get("value") is not None]
    unpriced = len(all_sales) - len(sales)
    sold_total = sum(abs(r["value"]) for r in sales)
    flagged_value = sum(abs(r["value"]) for r in sales if r.get("aff_10b5_1") is True)
    unknown = sum(1 for r in sales if r.get("aff_10b5_1") is None)
    flagged_count = sum(1 for r in sales if r.get("aff_10b5_1") is True)
    share = None
    if sold_total > 0 and unknown == 0 and unpriced == 0:
        share = round(100.0 * flagged_value / sold_total, 1)
    return {
        "sales_count": len(sales),
        "sales_value": round(sold_total, 2) if sales else None,
        "sales_value_10b5_1": round(flagged_value, 2) if sales else None,
        "flagged_sales_count": flagged_count,
        "flag_unknown_count": unknown,
        "unpriced_sales_count": unpriced,
        "plan_share_pct": share,
        "note": (
            "Share of sold value (shares x price) under a Rule 10b5-1 plan, from the aff10b5One "
            "element of each Form 4. Null when any sale has no flag or no price."
        ),
    }
