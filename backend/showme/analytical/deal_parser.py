"""Deterministic merger-term extractor for SEC filing text.

Reads the text of one filing document (a current report, its merger agreement
exhibit, or an earnings-style press release) and returns, for each deal field,
either the value the text states or ``not_stated``. Nothing is inferred:

  * a per-share price is taken only from a dollar figure tied to "in cash" or
    "per share" in a merger-consideration context (par value is excluded);
  * a premium is taken only from a percentage stated next to a price reference
    (unaffected, closing, per share, share price). It is never computed from prices;
  * an unaffected price is taken only from a dollar figure in the same sentence
    as the word "unaffected";
  * consideration is "cash" or "stock" only when the text says all-cash or all-stock,
    or gives percentages; "mixed" when it names both without percentages;
  * advisors, breakup fee and expected close are the phrases the text states.

Every parsed field keeps a short quote of the sentence it came from, so a reader can
check it against the filing. Pure functions: no network, no clock.
"""

from __future__ import annotations

import html
import re
from typing import Any, Iterable

FIELDS: tuple[str, ...] = (
    "target",
    "acquirer",
    "per_share_price",
    "unaffected_price",
    "premium",
    "consideration",
    "advisors",
    "breakup_fee",
    "expected_close",
    "ev_multiple",
)

_QUOTE_CHARS = 220


def html_to_text(raw: str) -> str:
    """Visible text of an EDGAR HTML document. Plain text passes through unchanged."""
    s = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1\s*>", " ", raw or "")
    s = re.sub(r"(?i)<br\s*/?>|</(?:p|div|tr|li|h[1-6]|table)\s*>", "\n", s)
    s = re.sub(r"(?s)<[^>]+>", " ", s)
    s = html.unescape(s)
    s = (
        s.replace("\xa0", " ")
        .replace("’", "'")
        .replace("‘", "'")
        .replace("“", '"')
        .replace("”", '"')
    )
    s = re.sub(r"[ \t\r\f\v]+", " ", s)
    s = re.sub(r"\n\s*\n+", "\n", s)
    return s.strip()


def _flat(text: str) -> str:
    """One line of text with straight quotes and collapsed whitespace, for matching."""
    s = (text or "").replace("“", '"').replace("”", '"').replace("’", "'")
    return re.sub(r"\s+", " ", s).strip()


def _quote(flat: str, start: int, end: int) -> str:
    left = max(0, start - 90)
    right = min(len(flat), end + 90)
    snippet = flat[left:right].strip()
    if len(snippet) > _QUOTE_CHARS:
        snippet = snippet[:_QUOTE_CHARS].rstrip() + "..."
    return snippet


def _not_stated() -> dict[str, Any]:
    return {"status": "not_stated", "value": None, "source_url": None, "document": None, "quote": None}


def _parsed(value: Any, flat: str, start: int, end: int, url: str, label: str) -> dict[str, Any]:
    return {
        "status": "parsed",
        "value": value,
        "source_url": url,
        "document": label,
        "quote": _quote(flat, start, end),
    }


def _money(number: str, multiplier: str | None) -> float:
    base = float(number.replace(",", ""))
    scale = {"million": 1e6, "billion": 1e9}.get((multiplier or "").lower(), 1.0)
    return base * scale


# ---------------------------------------------------------------- parties

_TERM_RE = re.compile(
    r'\(\s*(?:the\s+)?["\']?\s*(Company|Target|Parent|Buyer|Acquirer|Acquiror)\s*["\']?\s*\)',
    re.IGNORECASE,
)
_TARGET_TERMS = {"company", "target"}
_CONNECTOR_RE = re.compile(
    r"(?:,\s*and\s+|\band\s+|\bwith\s+|\bbetween\s+|\bamong\s+|\bby\s+|\bfrom\s+|\binto\s+)",
    re.IGNORECASE,
)


def _entity_before(flat: str, start: int) -> str | None:
    """The party name written just before a defined term such as (the "Company")."""
    window = flat[max(0, start - 220):start]
    cut = 0
    for match in _CONNECTOR_RE.finditer(window):
        cut = match.end()
    name = window[cut:].strip()
    name = re.split(r",\s+(?:a|an)\s+", name, maxsplit=1)[0]
    name = name.strip(" ,;:")
    if not (2 <= len(name) <= 120) or not name[0].isupper():
        return None
    return name


def _party(flat: str, url: str, label: str, terms: set[str]) -> dict[str, Any]:
    for match in _TERM_RE.finditer(flat):
        if match.group(1).lower() not in terms:
            continue
        name = _entity_before(flat, match.start())
        if name:
            return _parsed(name, flat, match.start() - len(name), match.end(), url, label)
    return _not_stated()


# ---------------------------------------------------------------- prices

_PRICE_RE = re.compile(
    r"\$\s?(\d{1,4}(?:\.\d{1,4})?)\s+(?:in\s+cash|per\s+(?:outstanding\s+|issued\s+and\s+outstanding\s+)?share"
    r"|for\s+each\s+(?:outstanding\s+)?share|a\s+share)",
    re.IGNORECASE,
)
_CONSIDERATION_CONTEXT = ("cash", "consideration", "receive", "merger", "acqui", "converted")


def _per_share_price(flat: str, url: str, label: str) -> dict[str, Any]:
    for match in _PRICE_RE.finditer(flat):
        context = flat[max(0, match.start() - 160):match.end() + 160].lower()
        if "par value" in flat[max(0, match.start() - 40):match.start()].lower():
            continue
        if not any(word in context for word in _CONSIDERATION_CONTEXT):
            continue
        return _parsed(float(match.group(1)), flat, match.start(), match.end(), url, label)
    return _not_stated()


_UNAFFECTED_PRICE_RE = re.compile(
    r"unaffected\s+(?:closing\s+|trading\s+)?(?:share\s+|stock\s+)?price[^$.;]{0,80}?\$\s?(\d{1,4}(?:\.\d{1,4})?)"
    r"|\$\s?(\d{1,4}(?:\.\d{1,4})?)\s+(?:per\s+share\s+)?(?:unaffected|undisturbed)",
    re.IGNORECASE,
)


def _unaffected_price(flat: str, url: str, label: str) -> dict[str, Any]:
    for match in _UNAFFECTED_PRICE_RE.finditer(flat):
        number = match.group(1) or match.group(2)
        if number:
            return _parsed(float(number), flat, match.start(), match.end(), url, label)
    return _not_stated()


_PREMIUM_RE = re.compile(
    r"premium\s+(?:of\s+)?(?:approximately\s+|about\s+|roughly\s+)?(\d{1,3}(?:\.\d{1,2})?)\s?%"
    r"|(\d{1,3}(?:\.\d{1,2})?)\s?%\s+(?:premium|over\s+the|to\s+the)",
    re.IGNORECASE,
)
_PREMIUM_CONTEXT = ("unaffected", "closing", "per share", "share price", "stock price", "trading price")


# ---------------------------------------------------------------- EV / EBITDA multiple

_EV_MULTIPLE_RE = re.compile(
    r"(\d{1,3}(?:\.\d+)?)\s*(?:x|times)\s+(?:the\s+)?"
    r"(?:(?:adjusted|forward|last|next|trailing|ltm|ntm|ttm|calendar|fiscal|twelve[-\s]months?|12[-\s]months?)\s+)*"
    r"EBITDA\b",
    re.IGNORECASE,
)
_EV_CONTEXT = ("enterprise value", "transaction value", "implied", "purchase price")


def _ev_multiple(flat: str, url: str, label: str) -> dict[str, Any]:
    """A stated EV/EBITDA multiple ("8.5x EBITDA", "8.5 times adjusted EBITDA") in deal language.

    Only a multiple the text states is returned; it is never computed from prices or EBITDA.
    """
    for match in _EV_MULTIPLE_RE.finditer(flat):
        context = flat[max(0, match.start() - 200):match.end() + 120].lower()
        if not any(word in context for word in _EV_CONTEXT):
            continue
        value = float(match.group(1))
        if not 0 < value < 100:
            continue
        return _parsed(round(value, 2), flat, match.start(), match.end(), url, label)
    return _not_stated()


def _premium(flat: str, url: str, label: str) -> dict[str, Any]:
    for match in _PREMIUM_RE.finditer(flat):
        pct_text = match.group(1) or match.group(2)
        context = flat[max(0, match.start() - 200):match.end() + 200].lower()
        if not any(word in context for word in _PREMIUM_CONTEXT):
            continue
        pct = float(pct_text)
        if not 0 < pct < 500:
            continue
        return _parsed(round(pct / 100.0, 6), flat, match.start(), match.end(), url, label)
    return _not_stated()


# ---------------------------------------------------------------- consideration

_CASH_PCT_RE = re.compile(r"(\d{1,3}(?:\.\d+)?)\s?%\s+(?:of\s+[^.]{0,60}?\s+)?in\s+cash", re.IGNORECASE)
_STOCK_PCT_RE = re.compile(
    r"(\d{1,3}(?:\.\d+)?)\s?%\s+(?:of\s+[^.]{0,60}?\s+)?in\s+(?:shares|stock|common\s+stock|parent\s+shares)",
    re.IGNORECASE,
)
_ALL_CASH_RE = re.compile(r"\ball[-\s]cash\b", re.IGNORECASE)
_ALL_STOCK_RE = re.compile(r"\ball[-\s](?:stock|share|equity)\b", re.IGNORECASE)
_MIXED_RE = re.compile(
    r"\bcash\s+and\s+(?:shares|stock)\b|\b(?:shares|stock)\s+and\s+cash\b|\bcombination\s+of\s+cash\s+and\b",
    re.IGNORECASE,
)


_DEAL_CONTEXT_RE = re.compile(r"consideration|merger|per share|transaction|offer|acqui|tender", re.IGNORECASE)


def _deal_context_match(pattern: re.Pattern[str], flat: str) -> re.Match[str] | None:
    """First match of an all-cash / all-stock phrase that sits in deal language.

    "all-cash buyer" or "all-cash on hand" describe financing, not the consideration
    paid to holders, so the phrase must appear near a deal word (merger, offer...).
    """
    for match in pattern.finditer(flat):
        window = flat[max(0, match.start() - 160):match.end() + 160]
        if _DEAL_CONTEXT_RE.search(window):
            return match
    return None


def _consideration(flat: str, url: str, label: str) -> dict[str, Any]:
    cash = _CASH_PCT_RE.search(flat)
    stock = _STOCK_PCT_RE.search(flat)
    if cash and stock:
        value = {"type": "mixed", "cash_pct": float(cash.group(1)) / 100.0,
                 "stock_pct": float(stock.group(1)) / 100.0}
        return _parsed(value, flat, min(cash.start(), stock.start()), max(cash.end(), stock.end()), url, label)
    all_cash = _deal_context_match(_ALL_CASH_RE, flat)
    if all_cash:
        return _parsed({"type": "cash", "cash_pct": 1.0, "stock_pct": 0.0},
                       flat, all_cash.start(), all_cash.end(), url, label)
    all_stock = _deal_context_match(_ALL_STOCK_RE, flat)
    if all_stock:
        return _parsed({"type": "stock", "cash_pct": 0.0, "stock_pct": 1.0},
                       flat, all_stock.start(), all_stock.end(), url, label)
    mixed = _MIXED_RE.search(flat)
    if mixed:
        return _parsed({"type": "mixed", "cash_pct": None, "stock_pct": None},
                       flat, mixed.start(), mixed.end(), url, label)
    return _not_stated()


# ---------------------------------------------------------------- advisors

_ADVISOR_RE = re.compile(r"financial\s+advisors?\b", re.IGNORECASE)
_VERB_TAIL_RE = re.compile(
    r"\s(?:is|are|was|were|has\s+been|have\s+been|acted\s+as|acting\s+as|serving\s+as|serves\s+as|served\s+as"
    r"|serving|acts\s+as|act\s+as)\s+(?:(?:the|its|a|an|lead|exclusive|joint|independent|strategic)\s+)*$",
    re.IGNORECASE,
)
_ADVISOR_STOP_WORDS = ("advisors", "advisor", "financial", "legal", "counsel", "exclusive", "the", "financing",
                       "advisors:", "and")
_ADVISES_RE = re.compile(r"^\s*(?:to|for)\s+([A-Z][\w&.,'\- ]{2,60}?)(?=[,.;:]|\s+and\s|\s+as\s|$)")


def _strip_lead_words(name: str) -> str:
    words = name.split()
    while words and words[0].lower().rstrip(":") in _ADVISOR_STOP_WORDS:
        words.pop(0)
    return " ".join(words)


def _advisors(flat: str, url: str, label: str) -> dict[str, Any]:
    found: list[dict[str, Any]] = []
    seen: set[str] = set()
    first: tuple[int, int] | None = None
    for match in _ADVISOR_RE.finditer(flat):
        before = flat[max(0, match.start() - 200):match.start()]
        sentence = re.split(r"(?<=[A-Za-z]{3})\.\s+(?=[A-Z])|;\s", before)[-1]
        tail = _VERB_TAIL_RE.search(sentence)
        if not tail:
            continue
        names_text = sentence[: tail.start()]
        lead = list(re.finditer(r"(?:by|between|among)\s+", names_text, re.IGNORECASE))
        if lead:
            names_text = names_text[lead[-1].end():]
        names_text = re.sub(r"(?:\s+(?:is|are|was|were|being|been|has|have))+\s*$", "", names_text.strip())
        advises_match = _ADVISES_RE.search(flat[match.end():match.end() + 90])
        advises = advises_match.group(1).strip() if advises_match else None
        for raw_name in re.split(r",\s*(?:and\s+)?|\s+and\s+", names_text):
            name = _strip_lead_words(raw_name.strip(" ,;:"))
            if not (3 <= len(name) <= 80) or not name[:1].isupper():
                continue
            key = name.lower()
            if key in seen:
                continue
            seen.add(key)
            found.append({"name": name, "advises": advises})
            if first is None:
                first = (match.start() - len(names_text), match.end())
        if len(found) >= 8:
            break
    if not found or first is None:
        return _not_stated()
    return _parsed(found, flat, first[0], first[1], url, label)


# ---------------------------------------------------------------- fees and timing

_FEE_RE = re.compile(
    r"(?:termination|break[-\s]?up)\s+fee[^$]{0,90}?\$\s?(\d[\d,]*(?:\.\d+)?)\s*(million|billion)?",
    re.IGNORECASE,
)
_FEE_BEFORE_RE = re.compile(
    r"\$\s?(\d[\d,]*(?:\.\d+)?)\s*(million|billion)?\s+(?:termination|break[-\s]?up)\s+fee",
    re.IGNORECASE,
)


def _breakup_fee(flat: str, url: str, label: str) -> dict[str, Any]:
    candidates: list[tuple[int, int, float]] = []
    for match in _FEE_RE.finditer(flat):
        candidates.append((match.start(), match.end(), _money(match.group(1), match.group(2))))
    for match in _FEE_BEFORE_RE.finditer(flat):
        candidates.append((match.start(), match.end(), _money(match.group(1), match.group(2))))
    for start, end, amount in sorted(candidates):
        # Reverse termination fees are payable by the buyer; the target-paid fee is what is reported.
        if "reverse" in flat[max(0, start - 30):start].lower():
            continue
        if 0 < amount < 1e12:
            return _parsed(round(amount, 2), flat, start, end, url, label)
    return _not_stated()


_CLOSE_RE = re.compile(
    r"(?:expected|anticipated|targeted)\s+to\s+(?:close|be\s+completed|complete)\b[^.;]{0,60}?"
    r"\b((?:in|by|during|before)\s+(?:the\s+)?(?:(?:early|mid|late|end\s+of|first|second|third|fourth)\s+)?"
    r"(?:(?:quarter|half)\s+of\s+)?(?:(?:January|February|March|April|May|June|July|August|September|October"
    r"|November|December)\s+)?(?:(?:calendar|fiscal)\s+)?20\d{2})\b",
    re.IGNORECASE,
)


def _expected_close(flat: str, url: str, label: str) -> dict[str, Any]:
    match = _CLOSE_RE.search(flat)
    if not match:
        return _not_stated()
    return _parsed(match.group(1).strip(), flat, match.start(1), match.end(1), url, label)


# ---------------------------------------------------------------- public API

def parse_deal_document(text: str, *, url: str, label: str) -> dict[str, dict[str, Any]]:
    """Per-field extraction for one document. Every field is present, parsed or not."""
    flat = _flat(text)
    return {
        "target": _party(flat, url, label, _TARGET_TERMS),
        "acquirer": _party(flat, url, label, {"parent", "buyer", "acquirer", "acquiror"}),
        "per_share_price": _per_share_price(flat, url, label),
        "unaffected_price": _unaffected_price(flat, url, label),
        "premium": _premium(flat, url, label),
        "consideration": _consideration(flat, url, label),
        "advisors": _advisors(flat, url, label),
        "breakup_fee": _breakup_fee(flat, url, label),
        "expected_close": _expected_close(flat, url, label),
        "ev_multiple": _ev_multiple(flat, url, label),
    }


def merge_field_sets(sets: Iterable[dict[str, dict[str, Any]]]) -> dict[str, dict[str, Any]]:
    """Combine per-document results. The first document that states a field wins."""
    merged: dict[str, dict[str, Any]] = {f: _not_stated() for f in FIELDS}
    for fields in sets:
        for name in FIELDS:
            current = merged[name]
            candidate = fields.get(name) or {}
            if current["status"] != "parsed" and candidate.get("status") == "parsed":
                merged[name] = dict(candidate)
    return merged


def field_summary(fields: dict[str, dict[str, Any]]) -> str:
    """'parsed' when any field is stated, 'not_stated' when none is."""
    return "parsed" if any(f.get("status") == "parsed" for f in fields.values()) else "not_stated"
