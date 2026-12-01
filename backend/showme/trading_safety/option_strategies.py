"""Saved option strategies (OSA), kept server-side in the app home.

The library lives in ``trading_safety/option_strategies.json`` beside the other
safety state, written with the same atomic helpers. A corrupt file raises
:class:`SafetyStoreCorrupt` and is never silently replaced.

Legs are stored as the user entered them. Nothing is filled in: a strike,
expiry, implied vol or premium the user left blank stays ``None``, and the
expiry date must be a real ``YYYY-MM-DD`` calendar date.
"""

from __future__ import annotations

import math
import re
from datetime import date, datetime, timezone
from typing import Any

from showme.trading_safety.store import LOCK, SafetyStoreCorrupt, read_json, write_json

FILE_NAME = "option_strategies.json"
MAX_STRATEGIES = 50
MAX_LEGS = 4
NAME_MAX = 60
PRESET_MAX = 32
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class StrategyInvalid(ValueError):
    """A strategy or leg fails validation; the message names the problem."""


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _optional_positive(value: Any, field: str) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise StrategyInvalid(f"{field} must be a number")
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise StrategyInvalid(f"{field} must be a number") from exc
    if not math.isfinite(number) or number <= 0:
        raise StrategyInvalid(f"{field} must be positive when entered")
    return number


def normalise_leg(raw: Any) -> dict[str, Any]:
    """Validate one leg. Blank inputs stay null; nothing is guessed."""
    if not isinstance(raw, dict):
        raise StrategyInvalid("each leg must be an object")
    qty = raw.get("qty")
    if isinstance(qty, bool) or not isinstance(qty, (int, float)) or not math.isfinite(qty):
        raise StrategyInvalid("qty must be a whole number")
    if float(qty) != int(qty) or int(qty) == 0:
        raise StrategyInvalid("qty must be a non-zero whole number of contracts")
    leg_type = str(raw.get("type") or "").strip().upper()
    if leg_type not in ("CALL", "PUT"):
        raise StrategyInvalid("type must be CALL or PUT")
    expiry_date = raw.get("expiry_date")
    if expiry_date in (None, ""):
        expiry_date = None
    else:
        expiry_date = str(expiry_date).strip()
        if not _DATE_RE.match(expiry_date):
            raise StrategyInvalid("expiry_date must be YYYY-MM-DD")
        try:
            date.fromisoformat(expiry_date)
        except ValueError as exc:
            raise StrategyInvalid("expiry_date is not a real calendar date") from exc
    return {
        "qty": int(qty),
        "type": leg_type,
        "strike": _optional_positive(raw.get("strike"), "strike"),
        "expiry_date": expiry_date,
        "expiry": _optional_positive(raw.get("expiry"), "expiry"),
        "vol": _optional_positive(raw.get("vol"), "vol"),
    }


def _clean_name(name: Any) -> str:
    text = str(name or "").strip()
    if not text:
        raise StrategyInvalid("a strategy needs a name")
    if len(text) > NAME_MAX:
        raise StrategyInvalid(f"name is longer than {NAME_MAX} characters")
    if _CONTROL_RE.search(text):
        raise StrategyInvalid("name contains control characters")
    return text


def _read_items() -> list[dict[str, Any]]:
    raw = read_json(FILE_NAME, {"strategies": []})
    items = raw.get("strategies") if isinstance(raw, dict) else None
    if not isinstance(items, list):
        raise SafetyStoreCorrupt(f"{FILE_NAME} has no strategies list")
    return [item for item in items if isinstance(item, dict)]


def list_strategies() -> list[dict[str, Any]]:
    """Every saved strategy in save order. Raises SafetyStoreCorrupt when unreadable."""
    with LOCK:
        return _read_items()


def save_strategy(name: Any, preset: Any, legs: Any) -> dict[str, Any]:
    """Save a strategy; a name that already exists is replaced, not duplicated."""
    clean_name = _clean_name(name)
    preset_text = str(preset or "custom").strip()[:PRESET_MAX] or "custom"
    if not isinstance(legs, list) or not 1 <= len(legs) <= MAX_LEGS:
        raise StrategyInvalid(f"a strategy has between 1 and {MAX_LEGS} legs")
    row = {
        "name": clean_name,
        "preset": preset_text,
        "legs": [normalise_leg(leg) for leg in legs],
        "saved_at": _now(),
    }
    with LOCK:
        items = _read_items()
        index = next((i for i, item in enumerate(items) if item.get("name") == clean_name), None)
        if index is None:
            if len(items) >= MAX_STRATEGIES:
                raise StrategyInvalid(f"the library is full ({MAX_STRATEGIES} strategies); delete one first")
            items.append(row)
        else:
            items[index] = row
        write_json(FILE_NAME, {"strategies": items})
    return row


def delete_strategy(name: Any) -> bool:
    """Delete by exact name. Returns False when no strategy has that name."""
    clean_name = str(name or "").strip()
    with LOCK:
        items = _read_items()
        kept = [item for item in items if item.get("name") != clean_name]
        if len(kept) == len(items):
            return False
        write_json(FILE_NAME, {"strategies": kept})
    return True
