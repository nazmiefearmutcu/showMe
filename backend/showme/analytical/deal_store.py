"""Local deal store for the M&A deal scanner, and the statistics computed from it.

The store is a JSON file under the app state directory (``<app_home>/state/mna/``).
It is written only by a deal scan that read filing text, and every deal keeps the
per-field status and source link produced by ``deal_parser``. Nothing here fills a
missing term: a deal without a stated premium is left out of the premium median and
counted as ``not_stated`` in the consideration mix.

Deal identity: the normalised target name when the filing states one, otherwise the
filing accession. Several filings of one deal (announcement, merger agreement,
press release) therefore merge into one record.
"""

from __future__ import annotations

import json
import os
import re
import statistics
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from showme.analytical.deal_parser import FIELDS, merge_field_sets

STORE_VERSION = 1
UNCLASSIFIED = "unclassified"
_CONSIDERATION_TYPES = ("cash", "stock", "mixed")


def store_path() -> Path:
    """The deal store file. The parent directory is created on first use."""
    from showme.app_paths import state_path

    return state_path("mna/deal_store.json")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def empty_store() -> dict[str, Any]:
    return {"version": STORE_VERSION, "deals": {}}


def load_store(path: Path) -> dict[str, Any]:
    """The stored deals. A missing or unreadable file reads as an empty store, with the reason kept."""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return empty_store()
    except (OSError, ValueError) as exc:
        store = empty_store()
        store["load_error"] = f"deal store could not be read: {str(exc) or type(exc).__name__}"
        return store
    if not isinstance(raw, dict) or not isinstance(raw.get("deals"), dict):
        store = empty_store()
        store["load_error"] = "deal store has an unexpected layout and was not used"
        return store
    return {"version": STORE_VERSION, "deals": raw["deals"]}


def save_store(path: Path, store: dict[str, Any]) -> None:
    """Atomic write: a temporary file is written and then moved into place."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {"version": STORE_VERSION, "deals": store.get("deals", {})}
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1, sort_keys=True), encoding="utf-8")
    os.replace(tmp, target)


def _norm_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", name.lower()).strip()


def deal_key(target: str | None, accession: str | None) -> str:
    if target:
        return f"target:{_norm_name(target)}"
    return f"filing:{accession or 'unknown'}"


def _key_for_accession(deals: dict[str, Any], accession: str | None) -> str | None:
    """A filing already stored under some deal key: its documents belong to that deal."""
    if not accession:
        return None
    for key, deal in deals.items():
        for filing in deal.get("filings", []) if isinstance(deal, dict) else []:
            if isinstance(filing, dict) and filing.get("accession") == accession:
                return key
    return None


def upsert_deal(
    store: dict[str, Any],
    *,
    target: str | None,
    accession: str | None,
    fields: dict[str, dict[str, Any]],
    filing: dict[str, Any],
    industry: str,
    industry_basis: str,
    now: str | None = None,
) -> str:
    """Merge one scanned document into the store and return the deal key."""
    stamp = now or _now()
    deals = store.setdefault("deals", {})
    key = _key_for_accession(deals, accession) or deal_key(target, accession)
    existing = deals.get(key)
    if existing is None:
        existing = {
            "key": key,
            "fields": {f: {"status": "not_stated", "value": None, "source_url": None,
                           "document": None, "quote": None} for f in FIELDS},
            "industry": industry,
            "industry_basis": industry_basis,
            "filings": [],
            "first_seen": stamp,
        }
        deals[key] = existing
    existing["fields"] = merge_field_sets([existing.get("fields") or {}, fields])
    if target and existing["fields"].get("target", {}).get("status") != "parsed":
        existing["fields"]["target"] = {"status": "parsed", "value": target, "source_url": filing.get("document_url"),
                                        "document": filing.get("file_type"), "quote": None}
    if industry != UNCLASSIFIED or existing.get("industry") in (None, ""):
        existing["industry"] = industry
        existing["industry_basis"] = industry_basis
    known = {f.get("accession") for f in existing["filings"] if isinstance(f, dict)}
    if filing.get("accession") not in known:
        existing["filings"].append(filing)
    existing["last_scanned"] = stamp
    return key


def median(values: Iterable[float]) -> float | None:
    data = [float(v) for v in values if v is not None]
    if not data:
        return None
    return round(float(statistics.median(data)), 6)


def _consideration_type(deal: dict[str, Any]) -> str:
    value = (deal.get("fields", {}).get("consideration") or {}).get("value")
    kind = value.get("type") if isinstance(value, dict) else None
    return kind if kind in _CONSIDERATION_TYPES else "not_stated"


def _premium(deal: dict[str, Any]) -> float | None:
    field = (deal.get("fields") or {}).get("premium") or {}
    value = field.get("value")
    return float(value) if field.get("status") == "parsed" and isinstance(value, (int, float)) else None


def _stated_number(deal: dict[str, Any], name: str) -> float | None:
    field = (deal.get("fields") or {}).get(name) or {}
    value = field.get("value")
    if field.get("status") == "parsed" and isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    return None


def _deal_year(deal: dict[str, Any]) -> int | None:
    """Year of the earliest filing that carries a date, else the year the deal was first seen."""
    dates = sorted(str(f.get("filing_date") or "") for f in deal.get("filings") or [] if isinstance(f, dict))
    stamp = next((d for d in dates if re.match(r"^\d{4}-\d{2}-\d{2}", d)), None) or str(deal.get("first_seen") or "")
    match = re.match(r"^(\d{4})", stamp)
    return int(match.group(1)) if match else None


def _regression_row(deal: dict[str, Any]) -> dict[str, Any]:
    """Premium, EV/EBITDA multiple and year of one stored deal, each only as the filing states it.

    A term the filing does not state is None, so the regression counts the deal as
    excluded (and says why) rather than leaving it out of the count unseen.
    """
    return {
        "key": deal.get("key"),
        "premium": _premium(deal),
        "multiple": _stated_number(deal, "ev_multiple"),
        "year": _deal_year(deal),
    }


def summarise(deals: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Premium median, consideration mix and industry medians over the stored deals."""
    rows = [d for d in deals if isinstance(d, dict)]
    premiums = [p for p in (_premium(d) for d in rows) if p is not None]
    mix = {k: 0 for k in (*_CONSIDERATION_TYPES, "not_stated")}
    groups: dict[str, dict[str, Any]] = {}
    for deal in rows:
        kind = _consideration_type(deal)
        mix[kind] += 1
        industry = str(deal.get("industry") or UNCLASSIFIED)
        group = groups.setdefault(industry, {"industry": industry, "deal_count": 0, "premiums": [],
                                             "consideration": {k: 0 for k in mix}})
        group["deal_count"] += 1
        group["consideration"][kind] += 1
        premium = _premium(deal)
        if premium is not None:
            group["premiums"].append(premium)
    by_industry = []
    for group in groups.values():
        prem = group.pop("premiums")
        by_industry.append({
            **group,
            "premium_n": len(prem),
            "premium_median": median(prem),
        })
    by_industry.sort(key=lambda g: (-g["deal_count"], g["industry"]))
    return {
        "regression_rows": [_regression_row(d) for d in rows],
        "deal_count": len(rows),
        "premium": {
            "n": len(premiums),
            "median": median(premiums),
            "min": round(min(premiums), 6) if premiums else None,
            "max": round(max(premiums), 6) if premiums else None,
        },
        "consideration_mix": mix,
        "by_industry": by_industry,
    }
