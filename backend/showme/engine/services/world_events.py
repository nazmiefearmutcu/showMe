"""World-events tracker helpers for the MEET pane.

Pure, deterministic helpers with no I/O. The MEET function owns provider
calls (the keyless ForexFactory weekly calendar reused from ECO + the
keyless news path) and hands the normalized rows here for:

  * country attribution      — ISO codes, multi-country, currency→ISO,
  * UTC anchoring            — ``when_utc`` parsed from the provider's
                               offset-aware timestamp (never guessed),
  * affected FX pairs        — country → currency → majors (TR→USDTRY/EURTRY),
  * countdown math           — ``seconds_to_event`` / ``age_minutes`` are
                               computed server-side for UI parity,
  * window split             — upcoming ascending / past descending,
  * country index            — every country that appeared on the calendar
                               with its next event + local state,
  * spot flags + alerts      — rate decisions / wars are spot-tracked.

Honesty rules:
  * nothing is invented; rows come from real provider payloads,
  * a row we cannot place in time (unparseable timestamp) is dropped and
    counted, never shown at a guessed time,
  * world headlines carry their actually matched terms in ``matched_terms``
    so a country tag is auditable.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta, timezone
from typing import Any

# ---------------------------------------------------------------------------
# Country catalog (ISO 3166-1 alpha-2 -> English name).
#
# Curated "significant" universe: every country the keyless calendar can
# tag plus every country the headline gazetteer knows. Used to build the
# UI's filter index even when the calendar provider is down (the catalog
# itself is static reference data, not an event claim).
# ---------------------------------------------------------------------------

COUNTRY_CATALOG: tuple[tuple[str, str], ...] = (
    ("US", "United States"), ("CA", "Canada"), ("MX", "Mexico"),
    ("BR", "Brazil"), ("AR", "Argentina"), ("CL", "Chile"), ("CO", "Colombia"),
    ("PE", "Peru"), ("VE", "Venezuela"), ("CU", "Cuba"),
    ("GB", "United Kingdom"), ("IE", "Ireland"), ("FR", "France"),
    ("DE", "Germany"), ("IT", "Italy"), ("ES", "Spain"), ("PT", "Portugal"),
    ("NL", "Netherlands"), ("BE", "Belgium"), ("LU", "Luxembourg"),
    ("AT", "Austria"), ("CH", "Switzerland"), ("SE", "Sweden"),
    ("NO", "Norway"), ("DK", "Denmark"), ("FI", "Finland"), ("IS", "Iceland"),
    ("PL", "Poland"), ("CZ", "Czechia"), ("SK", "Slovakia"), ("HU", "Hungary"),
    ("RO", "Romania"), ("BG", "Bulgaria"), ("GR", "Greece"), ("CY", "Cyprus"),
    ("RS", "Serbia"), ("HR", "Croatia"), ("SI", "Slovenia"), ("BA", "Bosnia and Herzegovina"),
    ("AL", "Albania"), ("MK", "North Macedonia"), ("EE", "Estonia"),
    ("LV", "Latvia"), ("LT", "Lithuania"), ("MD", "Moldova"), ("UA", "Ukraine"),
    ("BY", "Belarus"), ("RU", "Russia"), ("GE", "Georgia"), ("AM", "Armenia"),
    ("AZ", "Azerbaijan"), ("TR", "Turkey"), ("IL", "Israel"), ("PS", "Palestine"),
    ("LB", "Lebanon"), ("JO", "Jordan"), ("SY", "Syria"), ("IQ", "Iraq"),
    ("IR", "Iran"), ("SA", "Saudi Arabia"), ("AE", "United Arab Emirates"),
    ("QA", "Qatar"), ("KW", "Kuwait"), ("BH", "Bahrain"), ("OM", "Oman"),
    ("YE", "Yemen"), ("EG", "Egypt"), ("LY", "Libya"), ("TN", "Tunisia"),
    ("DZ", "Algeria"), ("MA", "Morocco"), ("SD", "Sudan"), ("ET", "Ethiopia"),
    ("KE", "Kenya"), ("NG", "Nigeria"), ("GH", "Ghana"), ("ZA", "South Africa"),
    ("IN", "India"), ("PK", "Pakistan"), ("BD", "Bangladesh"), ("LK", "Sri Lanka"),
    ("CN", "China"), ("HK", "Hong Kong"), ("TW", "Taiwan"), ("JP", "Japan"),
    ("KR", "South Korea"), ("KP", "North Korea"), ("MN", "Mongolia"),
    ("KZ", "Kazakhstan"), ("UZ", "Uzbekistan"), ("AF", "Afghanistan"),
    ("TH", "Thailand"), ("VN", "Vietnam"), ("MY", "Malaysia"), ("SG", "Singapore"),
    ("ID", "Indonesia"), ("PH", "Philippines"), ("MM", "Myanmar"),
    ("AU", "Australia"), ("NZ", "New Zealand"),
)

ISO_NAMES: dict[str, str] = dict(COUNTRY_CATALOG)

# The calendar's synthetic euro-area token (not an ISO country but a
# first-class calendar region).
REGION_NAMES: dict[str, str] = {"EU": "Euro Area"}

# ---------------------------------------------------------------------------
# Currency <-> country mapping.
#
# ForexFactory tags its rows by CURRENCY (USD, HUF, ...). The world-events
# layer canonicalizes to ISO codes so country filters are stable.
# ---------------------------------------------------------------------------

CURRENCY_TO_ISO: dict[str, str] = {
    "USD": "US", "EUR": "EU", "GBP": "GB", "JPY": "JP", "CHF": "CH",
    "CAD": "CA", "AUD": "AU", "NZD": "NZ", "CNY": "CN", "CNH": "CN",
    "TRY": "TR", "RUB": "RU", "UAH": "UA", "PLN": "PL", "CZK": "CZ",
    "HUF": "HU", "RON": "RO", "BGN": "BG", "RSD": "RS", "HRK": "HR",
    "SEK": "SE", "NOK": "NO", "DKK": "DK", "ISK": "IS", "GEL": "GE",
    "AMD": "AM", "AZN": "AZ", "ILS": "IL", "SAR": "SA", "AED": "AE",
    "QAR": "QA", "KWD": "KW", "BHD": "BH", "OMR": "OM", "JOD": "JO",
    "EGP": "EG", "TND": "TN", "DZD": "DZ", "MAD": "MA", "ZAR": "ZA",
    "NGN": "NG", "KES": "KE", "GHS": "GH", "ETB": "ET", "INR": "IN",
    "PKR": "PK", "BDT": "BD", "LKR": "LK", "HKD": "HK", "TWD": "TW",
    "KRW": "KR", "MNT": "MN", "KZT": "KZ", "UZS": "UZ", "THB": "TH",
    "VND": "VN", "MYR": "MY", "SGD": "SG", "IDR": "ID", "PHP": "PH",
    "MMK": "MM", "BRL": "BR", "ARS": "AR", "CLP": "CL", "COP": "CO",
    "PEN": "PE", "MXN": "MX",
}

# Currencies whose country mapping is ambiguous in a calendar feed are
# explicitly collapsed onto the region token.
_REGION_CURRENCIES = {"EUR": "EU"}

# Provider aliases that are neither currency codes nor ISO codes.
# ForexFactory (and ECO's own convention) tags United Kingdom rows "UK"
# while this catalog is ISO-based ("GB") — without this fold every UK
# row loses its country, pairs, follow-filtering and spot alerts.
_ISO_ALIASES = {"UK": "GB"}

# ---------------------------------------------------------------------------
# Affected instruments: currency -> quoted majors / index.
# ---------------------------------------------------------------------------

PAIR_MAP: dict[str, tuple[str, ...]] = {
    "USD": ("DXY", "EURUSD", "USDJPY", "GBPUSD", "USDCAD", "AUDUSD", "NZDUSD", "USDCHF", "USDCNH"),
    "EUR": ("EURUSD", "EURGBP", "EURJPY", "EURCHF"),
    "GBP": ("GBPUSD", "EURGBP", "GBPJPY"),
    "JPY": ("USDJPY", "EURJPY", "GBPJPY", "AUDJPY"),
    "CHF": ("USDCHF", "EURCHF"),
    "CAD": ("USDCAD",),
    "AUD": ("AUDUSD", "AUDJPY"),
    "NZD": ("NZDUSD",),
    "CNY": ("USDCNH",),
    "TRY": ("USDTRY", "EURTRY"),
    "INR": ("USDINR",),
    "BRL": ("USDBRL",),
    "MXN": ("USDMXN",),
    "ZAR": ("USDZAR",),
    "SEK": ("USDSEK",),
    "NOK": ("USDNOK",),
    "PLN": ("USDPLN",),
    "HUF": ("USDHUF",),
    "CZK": ("USDCZK",),
    "ILS": ("USDILS",),
    "KRW": ("USDKRW",),
    "SGD": ("USDSGD",),
    "THB": ("USDTHB",),
    "RUB": ("USDRUB",),
    "UAH": ("USDUAH",),
    "HKD": ("USDHKD",),
    "SAR": ("USDSAR",),
    "AED": ("USDAED",),
    "QAR": ("USDQAR",),
    "RON": ("USDRON",),
    "BGN": ("USDBGN",),
    "HRK": ("USDHRK",),
    "DKK": ("USDDKK",),
    # D2 Task B.4: kalan USD çaprazları (CNH yok — CNY ile aynı ülke).
    "RSD": ("USDRSD",),
    "ISK": ("USDISK",),
    "GEL": ("USDGEL",),
    "AMD": ("USDAMD",),
    "AZN": ("USDAZN",),
    "KWD": ("USDKWD",),
    "BHD": ("USDBHD",),
    "OMR": ("USDOMR",),
    "JOD": ("USDJOD",),
    "EGP": ("USDEGP",),
    "TND": ("USDTND",),
    "DZD": ("USDDZD",),
    "MAD": ("USDMAD",),
    "NGN": ("USDNGN",),
    "KES": ("USDKES",),
    "GHS": ("USDGHS",),
    "ETB": ("USDETB",),
    "PKR": ("USDPKR",),
    "BDT": ("USDBDT",),
    "LKR": ("USDLKR",),
    "TWD": ("USDTWD",),
    "MNT": ("USDMNT",),
    "KZT": ("USDKZT",),
    "UZS": ("USDUZS",),
    "VND": ("USDVND",),
    "MYR": ("USDMYR",),
    "IDR": ("USDIDR",),
    "PHP": ("USDPHP",),
    "MMK": ("USDMMK",),
    "ARS": ("USDARS",),
    "CLP": ("USDCLP",),
    "COP": ("USDCOP",),
    "PEN": ("USDPEN",),
}

# Countries whose high-impact prints are pinned by default (major markets).
MAJOR_MARKET_ISO: frozenset[str] = frozenset(
    {"US", "EU", "GB", "JP", "CH", "CA", "AU", "NZ", "CN"}
)

# Default lead times (minutes) a spot alert can fire at; the UI lets the
# user toggle these per pane.
DEFAULT_ALERT_LEAD_MINUTES: tuple[int, ...] = (1440, 60, 5)

_IMPACT_ORDER = {"high": 3, "medium": 2, "low": 1, "holiday": 0}

_IMPACT_MAP = {"high": "high", "medium": "medium", "low": "low", "holiday": "holiday"}

# Central-bank / market-moving scheduled decisions (spot-tracked).
# D2 Task B.3 (Türkçe minimal): faiz + para politikası kalıpları.
_RATE_DECISION_RE = re.compile(
    r"\b(?:interest rate decision|rate decision|rate statement|rate announcement"
    r"|fomc statement|fomc economic projections|fomc press conference"
    r"|monetary policy (?:decision|statement|summary)"
    r"|official (?:cash|bank) rate|bank rate|main refinancing|deposit facility"
    r"|interest rate|press conference"
    r"|faiz kararı|faiz indirimi|faiz artırımı|faiz artirimi|para politikas\w*)",
    re.IGNORECASE,
)

# War / conflict / escalation terms (world headlines are spot-tracked).
_WAR_RE = re.compile(
    r"\b(war|warfare|invasion|invade|airstrikes?|air strikes?|missiles?|drone strikes?"
    r"|offensive|ceasefire|cease-fire|truce|military|troops|soldiers|shelling"
    r"|bombing|bombardment|conflict|escalation|sanctions?|mobilization"
    r"|mobilisation|coup|martial law|frontline|front line)\b",
    re.IGNORECASE,
)

_MILITARY_NUCLEAR_RE = re.compile(
    r"\b(?:nuclear\s+(?:weapons?|warheads?|bombs?|missiles?|attacks?|strikes?|threats?|arsenals?|tests?)"
    r"|(?:military|weapons?|warheads?|missiles?)\s+nuclear)\b",
    re.IGNORECASE,
)

_DRONE_ATTACK_RE = re.compile(
    r"\b(?:drone\s+(?:attacks?|strikes?)|drones\s+(?:attack|strike|target|hit|kill)\w*)\b",
    re.IGNORECASE,
)
_ARMED_GROUP_RE = re.compile(r"\b(?:houthis?|al[ -]qaeda|hamas|hezbollah)\b", re.IGNORECASE)
_ARMED_ACTION_RE = re.compile(r"\b(?:attacks?|strikes?|bombs?|bombings?)\b", re.IGNORECASE)

# Political / diplomatic terms (world headlines, medium impact).
_POLITICAL_RE = re.compile(
    r"\b(election|elections|referendum|summit|treaty|parliament|president|prime minister"
    r"|sanctions|embargo|protest|protests|diplomat|diplomatic|border|talks|accord)\b",
    re.IGNORECASE,
)

# Crypto / macro impact backstops (Faz 2): a headline the asset/topic
# gazetteers tag is never "low" impact — the war rule above still wins.
_CRYPTO_RE = re.compile(
    r"\b(bitcoin|btc|xbt|btcusd|ethereum|eth|ethusd|crypto\w*|etf|etp"
    r"|halving|stablecoins?|usdt|usdc|on-?chain|inflows?|outflows?"
    r"|grayscale|ibit|fbtc|gbtc)\b",
    re.IGNORECASE,
)

_FINANCIAL_RE = re.compile(
    r"\b(fed|federal reserve|fomc|powell|dot plot|ecb|lagarde|boj|ueda"
    r"|cpi|ppi|pce|inflation|nfp|payrolls?|unemployment"
    r"|rate decision|interest rate"
    r"|faiz|enflasyon|işsizlik|tüfe)\b",
    re.IGNORECASE,
)

# Event-type classifiers (Faz 2 — details.event_type).
_ETF_FLOW_RE = re.compile(r"\b(inflows?|outflows?)\b", re.IGNORECASE)
_EMPLOYMENT_RE = re.compile(
    r"\b(nfp|non[\s-]?farm|payrolls?|unemployment|jobs report|employment|jobless claims|initial claims|continuing claims)\b",
    re.IGNORECASE,
)
_INFLATION_RE = re.compile(r"\b(cpi|ppi|pce|inflation)\b", re.IGNORECASE)
_REGULATION_RE = re.compile(
    r"\b(sec|regulat\w*|lawsuit|lawsuits|sues?|suing|charges?|ban|bans|banned"
    r"|approval|approve[sd]?|reject\w*|court|ruling)\b",
    re.IGNORECASE,
)
_HACK_RE = re.compile(
    r"\b(hack\w*|exploit\w*|security breach|stolen|bridge attack)\b",
    re.IGNORECASE,
)
_HALVING_RE = re.compile(r"\bhalving\b", re.IGNORECASE)
_RATE_MACRO_RE = re.compile(
    r"\b(rates?|rate decision|decision|hike|hikes|cut|cuts|pause|holds?|steady|dot plot)\b",
    re.IGNORECASE,
)

_EVENT_ASSET_MACRO_TOPICS = frozenset({"FED", "ECB", "BOJ"})


def _classify_event_type(
    text: str,
    *,
    asset_tags: list[str],
    topic_tags: list[str],
    war: bool,
    political: bool,
) -> str:
    """Deterministic rule tagger for ``details.event_type``."""
    blob = str(text or "")
    tags = set(asset_tags or [])
    topics = set(topic_tags or [])
    if war:
        return "geopolitics"
    if "ETF" in tags and _ETF_FLOW_RE.search(blob):
        return "etf_flow"
    if _RATE_DECISION_RE.search(blob) or (
        topics & _EVENT_ASSET_MACRO_TOPICS and _RATE_MACRO_RE.search(blob)
    ):
        return "rate_decision"
    if _EMPLOYMENT_RE.search(blob):
        return "employment_print"
    if _INFLATION_RE.search(blob):
        return "inflation_print"
    if _REGULATION_RE.search(blob):
        return "regulation"
    if _HACK_RE.search(blob):
        return "hack"
    if _HALVING_RE.search(blob):
        return "halving"
    if political:
        return "geopolitics"
    return "other"


def _provider_tag_blob(item: dict[str, Any]) -> str:
    """Join provider-carried tag fields (CoinTelegraph category, ...)."""
    bits: list[str] = []
    for key in ("asset_tags", "topic_tags", "tags", "category", "categories"):
        value = item.get(key)
        if isinstance(value, (list, tuple, set)):
            bits.extend(str(v).strip() for v in value if str(v).strip())
        elif value is not None and str(value).strip():
            bits.append(str(value).strip())
    return " ".join(bits)


def _provider_raw_tags(item: dict[str, Any]) -> list[str]:
    """Raw provider tag strings, for audit (never invented)."""
    out: list[str] = []
    for key in ("asset_tags", "topic_tags", "tags", "category", "categories"):
        value = item.get(key)
        if isinstance(value, (list, tuple, set)):
            candidates = [str(v).strip() for v in value if str(v).strip()]
        elif value is not None and str(value).strip():
            candidates = [str(value).strip()]
        else:
            continue
        for candidate in candidates:
            if candidate not in out:
                out.append(candidate)
    return out

_WORLD_QUERY = (
    "(war OR conflict OR ceasefire OR invasion OR missile OR airstrike OR sanctions"
    " OR election OR summit OR treaty OR coup OR protest OR nuclear OR mobilization"
    " OR shelling OR offensive"
    " OR bitcoin OR ethereum OR crypto OR ETF OR FOMC OR Fed OR rate decision OR CPI OR inflation)"
)


# ---------------------------------------------------------------------------
# Canonicalization helpers
# ---------------------------------------------------------------------------


def canonical_iso(token: Any) -> str:
    """Fold a currency code, ISO code, or region token onto its ISO key."""
    raw = str(token or "").strip().upper()
    if not raw:
        return ""
    if raw in _REGION_CURRENCIES:
        return _REGION_CURRENCIES[raw]
    if raw in _ISO_ALIASES:
        return _ISO_ALIASES[raw]
    if raw in ISO_NAMES or raw in REGION_NAMES:
        return raw
    return CURRENCY_TO_ISO.get(raw, "")


def country_name(iso: str) -> str:
    return ISO_NAMES.get(iso) or REGION_NAMES.get(iso) or iso


def currency_for(iso: str) -> str:
    for currency, mapped in CURRENCY_TO_ISO.items():
        if mapped == iso:
            return currency
    return ""


def pairs_for(currencies: Iterable[str]) -> list[str]:
    out: list[str] = []
    for currency in currencies:
        for pair in PAIR_MAP.get(currency, ()):
            if pair not in out:
                out.append(pair)
    return out


def normalize_impact(value: Any) -> str:
    raw = str(value or "").strip().lower()
    return _IMPACT_MAP.get(raw, "low")


def parse_when_utc(value: Any) -> datetime | None:
    """Parse the provider timestamp (offset-aware ISO) into UTC.

    Naive timestamps are treated as UTC (the keyless weekly feed always
    publishes an offset; a naive value would be an upstream anomaly and
    UTC is the least-wrong documented assumption).
    """
    if isinstance(value, datetime):
        dt = value
    else:
        raw = str(value or "").strip()
        if not raw:
            return None
        try:
            dt = datetime.fromisoformat(raw)
        except ValueError:
            # GDELT's DOC API uses a compact "20260914T120000Z" stamp.
            try:
                dt = datetime.strptime(raw, "%Y%m%dT%H%M%S%z")
            except ValueError:
                return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")[:64]


def _row_id(kind: str, when: datetime, isos: list[str], title: str) -> str:
    stamp = when.strftime("%Y%m%dT%H%M%SZ")
    who = "-".join(isos) if isos else "zz"
    return f"{kind}:{stamp}:{who}:{_slug(title)}"


# ---------------------------------------------------------------------------
# Economic rows (ForexFactory weekly calendar, reused from ECO)
# ---------------------------------------------------------------------------


# Awareness v2 economic-row fields that ride into ``details`` when a calendar row states them.
_ECON_V2_DETAIL_KEYS = (
    "status", "actual_state", "actual_note", "is_past", "surprise_z", "consensus_source", "market_implied", "stale",
)


def economic_rows(
    calendar_rows: Iterable[Any],
    *,
    now: datetime,
    source: str = "forex_factory",
    stats: dict[str, int] | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Normalize calendar rows into world-event rows.

    Returns ``(rows, dropped_no_time)`` — rows without a parseable
    timestamp are dropped and counted (never shown at a guessed time).
    """
    rows: list[dict[str, Any]] = []
    dropped = 0
    seen: dict[str, dict[str, Any]] = {}
    for item in calendar_rows:
        if not isinstance(item, dict):
            continue
        title = str(item.get("event") or item.get("title") or "").strip()
        if not title:
            continue
        raw_when = item.get("date") or item.get("when_utc") or item.get("datetime")
        when = parse_when_utc(raw_when)
        if when is None:
            dropped += 1
            continue
        provider_tz = _provider_tz_offset(raw_when)
        provider_token = str(item.get("country") or item.get("currency") or "").strip().upper()
        # D2 Task B.1: the calendar's synthetic "ALL" token is a GLOBAL row
        # (every-country releases). No ISO, renders as "Global", touches no
        # single FX pair; country filters bypass it, the index skips it.
        is_global = provider_token == "ALL"
        iso = canonical_iso(provider_token)
        isos = [] if is_global else ([iso] if iso else [])
        impact = normalize_impact(item.get("importance") or item.get("impact"))
        currency = currency_for(iso) or (provider_token if provider_token in PAIR_MAP else "")
        currencies = [] if is_global else ([currency] if currency else [])
        seconds = (when - now).total_seconds()
        spot = impact == "high" and bool(_RATE_DECISION_RE.search(title))
        row_id = _row_id("economic", when, isos, title)
        if row_id in seen:
            if stats is not None:
                stats["duplicate_rows_dropped"] = stats.get("duplicate_rows_dropped", 0) + 1
            # Same-snapshot revision: a row carrying a released Actual wins
            # over one without; a differing Actual marks the row revised.
            # (Cross-poll revision tracking is out of scope — the function
            # is stateless; only same-snapshot collisions resolve here.)
            prev = seen[row_id]
            prev_actual = (prev.get("details") or {}).get("actual")
            new_actual = item.get("actual")
            if _has_cell_value(new_actual) and str(new_actual) != str(prev_actual):
                prev["details"]["actual"] = new_actual
                prev["details"]["revised"] = True
                # actual_state/actual_note were computed from the first row; a released Actual supersedes them.
                if "actual_state" in prev["details"]:
                    prev["details"]["actual_state"] = "released"
                    prev["details"]["actual_note"] = None
                # The Awareness status of the first row (scheduled / actual_unavailable) is stale now too.
                if "status" in prev["details"]:
                    prev["details"]["status"] = "released"
            continue
        row_source = str(item.get("provider") or source).strip() or source
        row = {
            "id": row_id,
            "kind": "economic",
            "title": title,
            "countries": isos,
            "country_names": ["Global"] if is_global else [country_name(i) for i in isos],
            "when_utc": when.isoformat(),
            "impact": impact,
            "currencies": currencies,
            "pairs": [] if is_global else pairs_for(currencies),
            "source": row_source,
            "spot": spot,
            "pinned": spot or (impact == "high" and iso in MAJOR_MARKET_ISO),
            "details": {
                "actual": item.get("actual"),
                "forecast": item.get("forecast"),
                "previous": item.get("previous"),
                "unit": item.get("unit") or "",
                "provider_country": provider_token or None,
                "provider_tz_offset": provider_tz,
                "is_global": is_global,
                "provider": row_source,
                "provider_event_url": item.get("provider_event_url"),
                "country_basis": item.get("country_basis"),
                "provider_country_raw": item.get("provider_country_raw"),
                # Awareness v2 economic fields: carried only when the calendar row states them.
                **{key: item[key] for key in _ECON_V2_DETAIL_KEYS if key in item},
            },
            "seconds_to_event": round(seconds, 1),
            "age_minutes": round(-seconds / 60, 1) if seconds < 0 else None,
        }
        seen[row_id] = row
        rows.append(row)
    return rows, dropped


def _has_cell_value(value: Any) -> bool:
    """A calendar cell counts as present when it is not empty."""
    if value is None:
        return False
    if isinstance(value, bool):
        return True
    return str(value).strip() != ""


def _provider_tz_offset(value: Any) -> str:
    """Keep the provider timestamp's own UTC offset for audit.

    ``when_utc`` is always normalized to +00:00; the original offset
    (e.g. ``-04:00``) records which market clock the provider spoke in.
    """
    text = value.isoformat() if isinstance(value, datetime) else str(value or "").strip()
    if not text:
        return ""
    if text.endswith(("Z", "z")):
        return "Z"
    tail = text[-6:]
    if (
        len(tail) == 6 and tail[0] in "+-"
        and tail[3] == ":" and tail[1:3].isdigit() and tail[4:].isdigit()
    ):
        return tail
    return ""


# ---------------------------------------------------------------------------
# World rows (keyless headlines tagged with a country gazetteer)
# ---------------------------------------------------------------------------

# Country headline terms. Every catalog name is matched automatically;
# this table adds adjectives, capitals, and short codes for the countries
# that actually dominate wire copy. Terms with <= 3 characters are matched
# case-sensitively (so the English pronoun "us" never tags United States).
COUNTRY_TERMS: dict[str, tuple[str, ...]] = {
    "US": ("US", "U.S.", "united states", "usa", "america", "american", "washington", "white house", "pentagon", "trump"),
    "GB": ("UK", "U.K.", "united kingdom", "britain", "british", "england", "london", "westminster"),
    "EU": ("EU", "european union", "eurozone", "euro area", "brussels", "ecb", "ECB", "EUR"),
    "TR": ("turkey", "türkiye", "turkiye", "turkish", "ankara", "istanbul", "tcmb"),
    "RU": ("russia", "russian", "moscow", "kremlin", "putin"),
    "UA": ("ukraine", "ukrainian", "kyiv", "kiev", "zelensky"),
    "CN": ("china", "chinese", "beijing", "xi jinping"),
    "TW": ("taiwan", "taipei"),
    "JP": ("japan", "japanese", "tokyo", "boj"),
    "KR": ("south korea", "south korean", "korean", "seoul"),
    "KP": ("north korea", "north korean", "pyongyang", "kim jong"),
    "IN": ("india", "indian", "delhi", "modi"),
    "PK": ("pakistan", "pakistani", "islamabad"),
    "IL": ("israel", "israeli", "jerusalem", "tel aviv", "netanyahu"),
    "PS": ("palestinian", "gaza", "west bank", "ramallah"),
    "IR": ("iran", "iranian", "tehran"),
    "SA": ("saudi", "riyadh"),
    "AE": ("emirates", "abu dhabi", "dubai"),
    "QA": ("qatar", "doha"),
    "EG": ("egypt", "egyptian", "cairo"),
    "ZA": ("south africa", "johannesburg", "pretoria"),
    "NG": ("nigeria", "nigerian", "lagos", "abuja"),
    "KE": ("kenya", "nairobi"),
    "BR": ("brazil", "brazilian", "brasilia", "sao paulo"),
    "AR": ("argentina", "argentine", "buenos aires"),
    "MX": ("mexico", "mexican", "mexico city"),
    "CA": ("canada", "canadian", "ottawa", "toronto"),
    "AU": ("australia", "australian", "canberra", "sydney"),
    "NZ": ("new zealand", "wellington", "auckland"),
    "DE": ("germany", "german", "berlin", "bundesbank"),
    "FR": ("france", "french", "paris", "macron"),
    "IT": ("italy", "italian", "rome", "milan"),
    "ES": ("spain", "spanish", "madrid"),
    "NL": ("netherlands", "dutch", "amsterdam", "the hague"),
    "PL": ("poland", "polish", "warsaw"),
    "SE": ("sweden", "swedish", "stockholm"),
    "NO": ("norway", "norwegian", "oslo"),
    "FI": ("finland", "finnish", "helsinki"),
    "CH": ("switzerland", "swiss", "zurich", "geneva"),
    "AT": ("austria", "austrian", "vienna"),
    "BE": ("belgium", "belgian", "brussels", "brussels summit"),
    "IE": ("ireland", "irish", "dublin"),
    "GR": ("greece", "greek", "athens"),
    "CZ": ("czech", "prague"),
    "HU": ("hungary", "hungarian", "budapest", "orban"),
    "RO": ("romania", "romanian", "bucharest"),
    "RS": ("serbia", "serbian", "belgrade"),
    "BY": ("belarus", "minsk", "lukashenko"),
    "KZ": ("kazakhstan", "astana", "almaty"),
    "AF": ("afghanistan", "afghan", "kabul", "taliban"),
    "SY": ("syria", "syrian", "damascus"),
    "LB": ("lebanon", "lebanese", "beirut"),
    "IQ": ("iraq", "iraqi", "baghdad"),
    "YE": ("yemen", "houthi", "sanaa"),
    "JO": ("jordan", "amman"),
    "TH": ("thailand", "thai", "bangkok"),
    "VN": ("vietnam", "vietnamese", "hanoi"),
    "PH": ("philippines", "filipino", "manila"),
    "ID": ("indonesia", "indonesian", "jakarta"),
    "MY": ("malaysia", "kuala lumpur"),
    "SG": ("singapore",),
    "HK": ("hong kong",),
    "MM": ("myanmar", "burma", "naypyidaw"),
    "ET": ("ethiopia", "ethiopian", "addis ababa"),
    "SD": ("sudan", "khartoum"),
    "LY": ("libya", "libyan", "tripoli"),
    "DZ": ("algeria", "algerian", "algiers"),
    "MA": ("morocco", "moroccan", "rabat"),
    "TN": ("tunisia", "tunisian", "tunis"),
}


def _term_pattern(term: str) -> re.Pattern[str]:
    # BOJ is routinely styled BOJ/BoJ/boj. Other short terms stay
    # case-sensitive so words such as the English pronoun "us" remain safe.
    flags = re.IGNORECASE if len(term) >= 4 or term.casefold() == "boj" else 0
    return re.compile(r"(?<![A-Za-z0-9])" + re.escape(term) + r"(?![A-Za-z0-9])", flags)


_TERM_PATTERNS: dict[str, list[re.Pattern[str]]] = {}
for _iso, _name in COUNTRY_CATALOG:
    terms = list(COUNTRY_TERMS.get(_iso, ())) + [_name]
    _TERM_PATTERNS[_iso] = [_term_pattern(t) for t in terms]
for _iso, _name in REGION_NAMES.items():
    terms = list(COUNTRY_TERMS.get(_iso, ())) + [_name]
    _TERM_PATTERNS[_iso] = [_term_pattern(t) for t in terms]


# ---------------------------------------------------------------------------
# Asset / topic gazetteers (MEET Bloomberg Faz 2 — BTC+makro çekirdek).
#
# Country gazetteer ile aynı desen disiplini: <= 3 karakterli terimler
# case-sensitive kelime-sınırı ile eşleşir ("US" kuralıyla aynı).
# Bilinçli karar: "satoshi" BTC aliası DEĞİL (gürültü riski).
# ---------------------------------------------------------------------------

ASSET_TERMS: dict[str, tuple[str, ...]] = {
    "BTC": ("BTC", "bitcoin", "XBT", "BTCUSD", "IBIT"),
    "ETH": ("ETH", "ethereum", "ether", "ETHUSD"),
    "ETF": ("ETF", "ETP", "GBTC", "IBIT", "FBTC"),
    "CRYPTO": ("crypto", "cryptocurrency", "stablecoin", "USDT", "USDC", "halving", "onchain", "on-chain"),
}

TOPIC_TERMS: dict[str, tuple[str, ...]] = {
    "FED": ("Fed", "Federal Reserve", "FOMC", "Powell", "dot plot"),
    "ECB": ("ECB", "Lagarde"),
    "BOJ": ("BOJ", "Ueda"),
    "INFLATION": ("CPI", "PPI", "PCE", "inflation"),
    "EMPLOYMENT": ("NFP", "nonfarm", "non-farm", "payrolls", "unemployment", "employment", "jobless claims", "initial claims", "continuing claims"),
}

_ASSET_PATTERNS: dict[str, list[tuple[str, re.Pattern[str]]]] = {
    asset: [(term, _term_pattern(term)) for term in terms]
    for asset, terms in ASSET_TERMS.items()
}

_TOPIC_PATTERNS: dict[str, list[tuple[str, re.Pattern[str]]]] = {
    topic: [(term, _term_pattern(term)) for term in terms]
    for topic, terms in TOPIC_TERMS.items()
}


def match_assets(text: str) -> tuple[list[str], list[str]]:
    """Return ``(asset_tags, matched_assets)`` for a headline.

    Same pattern discipline as :func:`match_countries`: terms with
    <= 3 characters match case-sensitively on word boundaries. One
    headline may tag several assets (e.g. ``Bitcoin ETF inflows`` tags
    both ``BTC`` and ``ETF``); each tag records the exact term that
    matched.
    """
    haystack = str(text or "")
    if not haystack:
        return [], []
    tags: list[str] = []
    matched: list[str] = []
    for asset, term_patterns in _ASSET_PATTERNS.items():
        for term, pattern in term_patterns:
            hit = pattern.search(haystack)
            if hit:
                if asset not in tags:
                    tags.append(asset)
                term_hit = hit.group(0)
                if term_hit not in matched:
                    matched.append(term_hit)
                break
    return tags, matched


def match_topics(text: str) -> tuple[list[str], list[str]]:
    """Return ``(topic_tags, matched_topics)`` for a headline."""
    haystack = str(text or "")
    if not haystack:
        return [], []
    tags: list[str] = []
    matched: list[str] = []
    for topic, term_patterns in _TOPIC_PATTERNS.items():
        for term, pattern in term_patterns:
            hit = pattern.search(haystack)
            if hit:
                if topic not in tags:
                    tags.append(topic)
                term_hit = hit.group(0)
                if term_hit not in matched:
                    matched.append(term_hit)
                break
    return tags, matched


def match_countries(text: str) -> tuple[list[str], list[str]]:
    """Return ``(isos, matched_terms)`` for a headline.

    Multi-country headlines are supported: one article can legally concern
    several countries, and each one is listed with the exact term that
    matched (auditable attribution).
    """
    haystack = str(text or "")
    if not haystack:
        return [], []
    hits: list[tuple[str, str]] = []
    for iso, patterns in _TERM_PATTERNS.items():
        for pattern in patterns:
            hit = pattern.search(haystack)
            if hit:
                hits.append((iso, hit.group(0)))
                break
    # "North Korean" contains the generic South-Korea alias "Korean".
    # Keep KR only when it has its own unambiguous match (South Korea/Seoul).
    if any(iso == "KP" for iso, _ in hits):
        hits = [
            (iso, term) for iso, term in hits
            if not (iso == "KR" and term.casefold() == "korean")
        ]
    return [iso for iso, _ in hits], [term for _, term in hits]


def _provider_canonical_tags(
    item: dict[str, Any], key: str, known: dict[str, tuple[str, ...]]
) -> list[str]:
    """Canonicalize explicit provider tag fields through a strict allowlist."""
    value = item.get(key)
    values = value if isinstance(value, (list, tuple, set)) else [value]
    out: list[str] = []
    for candidate in values:
        canonical = str(candidate or "").strip().upper()
        if canonical in known and canonical not in out:
            out.append(canonical)
    return out


def _clean_text(value: Any, limit: int = 240) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:limit]


def world_rows(
    articles: Iterable[Any],
    *,
    now: datetime,
    source: str = "gdelt",
    limit: int = 60,
    stats: dict[str, int] | None = None,
) -> list[dict[str, Any]]:
    """Normalize headlines into country-tagged world-event rows."""
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    items = list(articles) if stats is not None else articles
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        title = _clean_text(item.get("title") or item.get("headline") or item.get("name"))
        if not title:
            continue
        summary = _clean_text(item.get("summary") or item.get("description"), 400)
        isos, matched = match_countries(f"{title} {summary}")
        # Faz 2 tag hibriti: asset/topic gazetteers + provider-carried tags
        # (CoinTelegraph category, symbol_feed tags, ...). Provider tags are
        # unioned in — never overwritten — so provider ground truth survives.
        provider_blob = _provider_tag_blob(item)
        provider_raw = _provider_raw_tags(item)
        asset_tags, matched_assets = match_assets(f"{title} {summary} {provider_blob}".strip())
        topic_tags, _matched_topics = match_topics(f"{title} {summary} {provider_blob}".strip())
        for tag in _provider_canonical_tags(item, "asset_tags", ASSET_TERMS):
            if tag not in asset_tags:
                asset_tags.append(tag)
        for tag in _provider_canonical_tags(item, "topic_tags", TOPIC_TERMS):
            if tag not in topic_tags:
                topic_tags.append(tag)
        war = bool(
            _WAR_RE.search(title) or _MILITARY_NUCLEAR_RE.search(title)
            or _DRONE_ATTACK_RE.search(title)
            or (_ARMED_GROUP_RE.search(title) and _ARMED_ACTION_RE.search(title))
        )
        political = bool(_POLITICAL_RE.search(title))
        event_type = _classify_event_type(
            f"{title} {summary}",
            asset_tags=asset_tags,
            topic_tags=topic_tags,
            war=war,
            political=political,
        )
        # Impact: the war rule wins; crypto/macro headlines are at least
        # medium (never low/ülkesiz/kayıp); a hack event is medium too.
        crypto_hit = bool(asset_tags) or bool(_CRYPTO_RE.search(f"{title} {summary}"))
        macro_hit = bool(topic_tags) or bool(_FINANCIAL_RE.search(f"{title} {summary}"))
        if war:
            impact = "high"
        elif event_type == "hack" or political or crypto_hit or macro_hit:
            impact = "medium"
        else:
            impact = "low"
        # Asset pairs ride alongside FX pairs (pairs_for is untouched — FX
        # behaviour is preserved).
        pairs: list[str] = []
        if "BTC" in asset_tags and "BTCUSD" not in pairs:
            pairs.append("BTCUSD")
        if "ETH" in asset_tags and "ETHUSD" not in pairs:
            pairs.append("ETHUSD")
        when = parse_when_utc(
            item.get("published_at") or item.get("seendate") or item.get("date")
            or item.get("published") or item.get("datetime")
        )
        undated = when is None
        ordering_when = when or now
        url = str(item.get("url") or item.get("link") or "").strip()
        if undated:
            # Undated wire copy is anchored at now for ordering, but the id
            # must not carry the second-resolution stamp — every poll would
            # otherwise mint fresh ids and churn the delta hash.
            stable = hashlib.sha1(f"{url}|{title}".encode("utf-8")).hexdigest()[:12]
            row_id = f"world:undated:{_slug(title)}:{stable}"
        else:
            row_id = _row_id("world", ordering_when, isos, title)
        if row_id in seen:
            if stats is not None:
                stats["duplicate_rows_dropped"] = stats.get("duplicate_rows_dropped", 0) + 1
            continue
        seen.add(row_id)
        seconds = (ordering_when - now).total_seconds()
        article_url = str(item.get("url") or item.get("link") or "").strip()
        publisher = str(item.get("publisher") or item.get("feed") or "").strip()
        feed_url = str(item.get("feed_url") or "").strip()
        rows.append({
            "id": row_id,
            "kind": "world",
            "title": title,
            "countries": isos,
            "country_names": [country_name(i) for i in isos],
            "when_utc": when.isoformat() if when is not None else None,
            "undated": undated,
            "impact": impact,
            "currencies": [],
            "pairs": pairs,
            "source": item.get("source") if item.get("source") in {"gdelt", "gdelt_gal", "rss"} else source,
            "spot": war,
            # Crypto+macro headlines pin alongside wars (Faz 2).
            "pinned": war or (crypto_hit and macro_hit),
            "details": {
                "url": url or None,
                "article_url": article_url or None,
                "publisher": publisher or None,
                "feed_url": feed_url or None,
                "matched_terms": matched,
                "asset_tags": asset_tags,
                "topic_tags": topic_tags,
                "event_type": event_type,
                "matched_assets": matched_assets,
                **({"provider_tags": provider_raw} if provider_raw else {}),
                "impact_basis": "headline_keywords",
                **({"language_basis": item["language_basis"]} if item.get("language_basis") else {}),
                **({"timestamp_basis": item["timestamp_basis"]} if item.get("timestamp_basis") else {}),
                # The row expands in-place on click (owner 2026-09-16:
                # "haberlere basınca haber büyüsün haber özeti gelsin").
                "summary": summary or None,
            },
            "summary": summary or None,
            "seconds_to_event": round(seconds, 1),
            "age_minutes": round(-seconds / 60, 1) if seconds < 0 else None,
        })
        if len(rows) >= limit:
            if stats is not None:
                remaining = 0
                for rest in items[idx + 1:]:
                    if not isinstance(rest, dict):
                        continue
                    rest_title = _clean_text(
                        rest.get("title") or rest.get("headline") or rest.get("name")
                    )
                    if not rest_title:
                        continue
                    remaining += 1
                if remaining:
                    stats["rows_capped_at_limit"] = stats.get("rows_capped_at_limit", 0) + remaining
            break
    return rows


# ---------------------------------------------------------------------------
# Windows, filtering, index, alerts
# ---------------------------------------------------------------------------


def split_window(
    rows: list[dict[str, Any]],
    *,
    days_ahead: float = 90.0,
    days_back: float = 7.0,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split rows into upcoming (ascending) and past (descending).

    Undated headlines (no parseable provider timestamp) land at the top of
    the past list as freshly-arrived wire copy — their publish time is
    unknown and they are flagged ``undated`` instead of being given one.
    """
    ahead_s = days_ahead * 86400
    back_s = days_back * 86400
    upcoming = [
        r for r in rows
        if not r.get("undated") and 0 <= float(r.get("seconds_to_event") or 0) <= ahead_s
    ]
    past = [
        r for r in rows
        if r.get("undated")
        or (
            float(r.get("seconds_to_event") or 0) < 0
            and -float(r.get("seconds_to_event") or 0) <= back_s
        )
    ]
    upcoming.sort(key=lambda r: (str(r.get("when_utc")), -_IMPACT_ORDER.get(str(r.get("impact")), 0)))
    # Past: undated wire copy first (newest arrivals), then dated rows
    # newest -> oldest.
    dated = [r for r in past if not r.get("undated")]
    dated.sort(key=lambda r: str(r.get("when_utc")), reverse=True)
    past = [r for r in past if r.get("undated")] + dated
    return upcoming, past


def _csv(value: Any) -> list[str]:
    if value is None or isinstance(value, (list, tuple, set)):
        parts = list(value or [])
    else:
        parts = str(value).split(",")
    return [str(p).strip() for p in parts if str(p).strip()]


def apply_filters(
    rows: list[dict[str, Any]],
    *,
    countries: Iterable[str] = (),
    kind: str = "all",
    impacts: Iterable[str] = (),
    query: str = "",
    limit: int = 250,
    tags: Iterable[str] = (),
    assets: Iterable[str] = (),
    topics: Iterable[str] = (),
    data_filter: str = "all",
) -> list[dict[str, Any]]:
    wanted_iso = {canonical_iso(c) or c.upper() for c in countries}
    wanted_impact = {str(i).strip().lower() for i in impacts if str(i).strip()}
    kind_key = str(kind or "all").strip().lower() or "all"
    q = str(query or "").strip().lower()
    wanted_tags = [str(t).strip() for t in _csv(tags) if str(t).strip()]
    wanted_assets = {str(a).strip().upper() for a in _csv(assets) if str(a).strip()}
    wanted_topics = {str(t).strip().upper() for t in _csv(topics) if str(t).strip()}
    data_key = str(data_filter or "all").strip().lower() or "all"
    if kind_key not in {"all", "economic", "world"}:
        kind_key = "all"
    out: list[dict[str, Any]] = []
    for row in rows:
        if kind_key != "all" and row.get("kind") != kind_key:
            continue
        if wanted_iso:
            # D2 Task B.1: is_global satırlar ülke filtresini bypass eder.
            if not bool((row.get("details") or {}).get("is_global")):
                row_iso = {str(c).upper() for c in (row.get("countries") or [])}
                if not (row_iso & wanted_iso):
                    continue
        if wanted_impact and str(row.get("impact") or "").lower() not in wanted_impact:
            continue
        if q:
            hay = " ".join([
                str(row.get("title") or ""),
                " ".join(str(c) for c in (row.get("country_names") or [])),
                " ".join(str(p) for p in (row.get("pairs") or [])),
            ]).lower()
            if q not in hay:
                continue
        details = row.get("details") or {}
        if wanted_assets:
            row_assets = {str(t).strip().upper() for t in (details.get("asset_tags") or []) if str(t).strip()}
            if not (row_assets & wanted_assets):
                continue
        if wanted_topics:
            row_topics = {str(t).strip().upper() for t in (details.get("topic_tags") or []) if str(t).strip()}
            if not (row_topics & wanted_topics):
                continue
        if wanted_tags:
            title_l = str(row.get("title") or "").lower()
            summary_l = " ".join([
                str(row.get("summary") or ""),
                str(details.get("summary") or ""),
            ]).lower()
            terms_l = " ".join(
                str(t) for t in ((details.get("matched_terms") or []) + (details.get("matched_assets") or []))
            ).lower()
            tagged_upper = {
                str(t).strip().upper()
                for t in (
                    (details.get("matched_assets") or [])
                    + (details.get("asset_tags") or [])
                    + (details.get("topic_tags") or [])
                    + (row.get("pairs") or [])
                )
                if str(t).strip()
            }
            tag_hit = False
            for tag in wanted_tags:
                if (
                    tag.lower() in title_l
                    or tag.lower() in summary_l
                    or tag.lower() in terms_l
                    or tag.upper() in tagged_upper
                ):
                    tag_hit = True
                    break
            if not tag_hit:
                continue
        if data_key == "spot" and not row.get("spot"):
            continue
        if data_key == "pinned" and not row.get("pinned"):
            continue
        # D2 Task B.2 (opt-in noise cut; default all değişmez): spot, pinned
        # ve high kalır; medium ancak ülke veya asset/topic tag'iyle
        # topraklanmışsa kalır; geri kalan her satır (tüm low dahil) düşer.
        if data_key == "major_only":
            impact_v = str(row.get("impact") or "").lower()
            grounded = bool(row.get("countries")) or bool(details.get("asset_tags")) or bool(details.get("topic_tags"))
            if not (
                row.get("spot")
                or row.get("pinned")
                or impact_v == "high"
                or (impact_v == "medium" and grounded)
            ):
                continue
        out.append(row)
        if len(out) >= limit:
            break
    return out


def build_country_index(rows: list[dict[str, Any]], *, now: datetime) -> list[dict[str, Any]]:
    """Aggregate every country that appears in the unfiltered row set."""
    buckets: dict[str, dict[str, Any]] = {}
    for row in rows:
        # D2 Task B.1: is_global satırların ISO'su yok — index'e girmez.
        if (row.get("details") or {}).get("is_global"):
            continue
        for iso in row.get("countries") or []:
            bucket = buckets.setdefault(iso, {
                "iso": iso,
                "name": country_name(iso),
                "upcoming_count": 0,
                "past_count": 0,
                "next_event": None,
            })
            seconds = float(row.get("seconds_to_event") or 0)
            is_past = bool(row.get("undated")) or seconds < 0
            if not is_past:
                bucket["upcoming_count"] += 1
                candidate = bucket["next_event"]
                if candidate is None or seconds < float(candidate.get("seconds_to_event") or 0):
                    bucket["next_event"] = {
                        "id": row.get("id"),
                        "title": row.get("title"),
                        "when_utc": row.get("when_utc"),
                        "impact": row.get("impact"),
                        "seconds_to_event": seconds,
                        "spot": bool(row.get("spot")),
                        "kind": row.get("kind"),
                    }
            else:
                bucket["past_count"] += 1
    index: list[dict[str, Any]] = []
    for bucket in buckets.values():
        next_event = bucket["next_event"]
        if next_event is None:
            state = "quiet"
        else:
            seconds = float(next_event.get("seconds_to_event") or 0)
            if seconds <= 900:
                state = "live"
            elif seconds <= 6 * 3600:
                state = "imminent"
            elif seconds <= 48 * 3600:
                state = "soon"
            else:
                state = "scheduled"
        bucket["state"] = state
        index.append(bucket)
    index.sort(key=lambda b: (
        _STATE_ORDER.get(str(b.get("state")), 9),
        float(((b.get("next_event") or {}).get("seconds_to_event")) or 1e18),
        str(b.get("name")),
    ))
    return index


_STATE_ORDER = {"live": 0, "imminent": 1, "soon": 2, "scheduled": 3, "quiet": 4}


def build_alerts(
    rows: list[dict[str, Any]],
    *,
    lead_minutes: Iterable[int] = DEFAULT_ALERT_LEAD_MINUTES,
) -> list[dict[str, Any]]:
    """Upcoming spot-tracked events the UI can alarm on."""
    leads = sorted({int(m) for m in lead_minutes if int(m) > 0})
    alerts: list[dict[str, Any]] = []
    for row in rows:
        seconds = float(row.get("seconds_to_event") or 0)
        if seconds < 0:
            continue
        is_spot = bool(row.get("spot"))
        is_pinned = bool(row.get("pinned")) and str(row.get("impact")) == "high"
        if not (is_spot or is_pinned):
            continue
        alerts.append({
            "id": row.get("id"),
            "kind": row.get("kind"),
            "title": row.get("title"),
            "when_utc": row.get("when_utc"),
            "seconds_to_event": seconds,
            "countries": row.get("countries") or [],
            "country_names": row.get("country_names") or [],
            "pairs": row.get("pairs") or [],
            "impact": row.get("impact"),
            "spot": is_spot,
            "pinned": is_pinned,
            "source": row.get("source"),
            "lead_minutes": leads,
        })
    alerts.sort(key=lambda a: float(a.get("seconds_to_event") or 0))
    return alerts


def next_high_impact(
    upcoming: list[dict[str, Any]],
    *,
    now: datetime,
) -> dict[str, Any] | None:
    """The nearest upcoming high-impact row — the event the tracker leads to."""
    for row in upcoming:
        if str(row.get("impact")) == "high" and float(row.get("seconds_to_event") or 0) >= 0:
            return {
                "id": row.get("id"),
                "title": row.get("title"),
                "when_utc": row.get("when_utc"),
                "countries": row.get("countries") or [],
                "country_names": row.get("country_names") or [],
                "seconds_to_event": row.get("seconds_to_event"),
                "spot": bool(row.get("spot")),
            }
    return None


# 7-day lookback: the pane's floor is 20 events per followed country per
# 7-day window — a 2-day GDELT slice starved small-country wires.
MEET_GDELT_LOOKBACK_DAYS = 7
MEET_GDELT_LIMIT = 75
MEET_GDELT_TIMEOUT_SECONDS = 5.0


def world_query() -> str:
    """GDELT query covering the world-events stream.

    Restricted to English-language wire copy so the country gazetteer can
    tag headlines reliably (the keyless gazetteer is English).
    """
    return _WORLD_QUERY + " sourcelang:english"


def window_meta(
    rows: list[dict[str, Any]],
    *,
    now: datetime,
    days_ahead: float,
    days_back: float,
) -> dict[str, Any]:
    upcoming, past = split_window(rows, days_ahead=days_ahead, days_back=days_back)
    # HNT-19: undated wire copy leads the past list with when_utc=None —
    # skip it so a single undated headline doesn't null out the window's
    # newest_past_utc while dated, newer rows exist behind it.
    newest_past = next(
        (r["when_utc"] for r in past if not r.get("undated")), None
    )
    return {
        "days_ahead": days_ahead,
        "days_back": days_back,
        "upcoming_count": len(upcoming),
        "past_count": len(past),
        "earliest_upcoming_utc": upcoming[0]["when_utc"] if upcoming else None,
        "newest_past_utc": newest_past,
        "next_high_impact": next_high_impact(upcoming, now=now),
        "as_of": now.isoformat(),
    }


__all__ = [
    "ASSET_TERMS",
    "TOPIC_TERMS",
    "COUNTRY_CATALOG",
    "COUNTRY_TERMS",
    "CURRENCY_TO_ISO",
    "DEFAULT_ALERT_LEAD_MINUTES",
    "ISO_NAMES",
    "MAJOR_MARKET_ISO",
    "PAIR_MAP",
    "REGION_NAMES",
    "apply_filters",
    "build_alerts",
    "build_country_index",
    "canonical_iso",
    "country_name",
    "currency_for",
    "economic_rows",
    "match_assets",
    "match_countries",
    "match_topics",
    "next_high_impact",
    "normalize_impact",
    "pairs_for",
    "parse_when_utc",
    "split_window",
    "window_meta",
    "world_query",
    "world_rows",
]
