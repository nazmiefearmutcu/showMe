"""Pure, network-free parser for a user's gamma-exposure ladder CSV (GEX user import).

A user file lists one row per strike: ``strike`` and the net dealer GEX at that strike.
The parser keeps every finite row, names each rejected line by number, and never turns a
missing or non-numeric GEX into zero: that strike is left out and reported.

Only what the file states is computed here (sorted strikes, the running cumulative sum and
the net total). The gamma flip and the call and put walls need the option chain, which a
strike-level file does not carry, so they are not derived.
"""

from __future__ import annotations

import csv
import math
from typing import Any

MAX_ROWS = 5000
MAX_ERRORS = 50
PREVIEW_ROWS = 20

STRIKE_ALIASES: tuple[str, ...] = ("strike", "strike_price", "k")
GEX_ALIASES: tuple[str, ...] = ("gex", "net_gex", "gamma_exposure", "gamma", "value")


def _finite(value: Any) -> float | None:
    """A finite float, or None for gaps, blanks and non-numbers."""
    text = str(value if value is not None else "").strip()
    if not text:
        return None
    try:
        out = float(text)
    except ValueError:
        return None
    return out if math.isfinite(out) else None


def _detect_delimiter(header: str) -> str:
    counts = {d: header.count(d) for d in (",", ";", "\t")}
    best = max(counts, key=lambda d: counts[d])
    return best if counts[best] else ","


def _split(line: str, delim: str) -> list[str]:
    return next(csv.reader([line], delimiter=delim))


def _find(header: list[str], aliases: tuple[str, ...]) -> int | None:
    for alias in aliases:
        if alias in header:
            return header.index(alias)
    return None


def parse_gex_csv(text: str) -> dict[str, Any]:
    """Validate a strike-level GEX file.

    Returns ``status`` (``ok`` or ``input_error``), ``reason``, ``rows`` (strike-ascending
    dicts with ``strike``, ``gex`` and ``cumulative_gex``), ``net_gex`` (the sum of the
    listed GEX values), ``n_strikes``, ``preview`` (the first rows) and ``errors`` (each
    rejected line with its 1-based line number).
    """
    result: dict[str, Any] = {
        "status": "ok",
        "reason": None,
        "rows": [],
        "net_gex": None,
        "n_strikes": 0,
        "preview": [],
        "errors": [],
    }
    # Kept lines carry their physical 1-based line number (blank lines are skipped but still
    # counted), so every message names the line the user sees in their editor.
    numbered = [
        (number, line)
        for number, line in enumerate((text or "").lstrip("﻿").splitlines(), start=1)
        if line.strip()
    ]
    if not numbered:
        return _input_error(result, "The file is empty.", line=0)

    header_no, header_line = numbered[0]
    delim = _detect_delimiter(header_line)
    header = [field.strip().lower().replace(" ", "_") for field in _split(header_line, delim)]
    strike_idx = _find(header, STRIKE_ALIASES)
    gex_idx = _find(header, GEX_ALIASES)
    missing = [
        name
        for name, idx in (("strike", strike_idx), ("gex", gex_idx))
        if idx is None
    ]
    if missing:
        return _input_error(
            result,
            f"Missing column(s): {', '.join(missing)}. The GEX ladder needs: strike, gex "
            f"(accepted: strike, strike_price, k; gex, net_gex, gamma_exposure, gamma, value).",
            line=header_no,
        )

    assert strike_idx is not None and gex_idx is not None
    need = max(strike_idx, gex_idx)
    errors: list[dict[str, Any]] = []
    cells: dict[float, float] = {}
    data_rows = 0
    for line_no, raw in numbered[1:]:
        data_rows += 1
        if data_rows > MAX_ROWS:
            errors.append({"line": line_no, "message": f"More than {MAX_ROWS} data rows; the rest are ignored."})
            break
        fields = _split(raw, delim)
        if len(fields) <= need:
            errors.append({"line": line_no, "message": "Row has fewer columns than the header."})
            continue
        strike = _finite(fields[strike_idx])
        if strike is None or strike <= 0:
            errors.append({"line": line_no, "message": f"strike is not a positive finite number: {fields[strike_idx].strip()!r}."})
            continue
        gex = _finite(fields[gex_idx])
        if gex is None:
            errors.append({"line": line_no, "message": f"gex is not a finite number: {fields[gex_idx].strip()!r}. The strike is left out, not read as zero."})
            continue
        if strike in cells:
            errors.append({"line": line_no, "message": f"Duplicate strike {strike:g}; the first row is used."})
            continue
        cells[strike] = gex

    result["errors"] = errors[:MAX_ERRORS]
    if not cells:
        return _input_error(result, "No strike in the file has a usable GEX value.", line=0, keep_errors=True)

    running = 0.0
    rows: list[dict[str, Any]] = []
    for strike in sorted(cells):
        running += cells[strike]
        rows.append({"strike": strike, "gex": cells[strike], "cumulative_gex": running})
    result["rows"] = rows
    result["net_gex"] = running
    result["n_strikes"] = len(rows)
    result["preview"] = rows[:PREVIEW_ROWS]
    return result


def _input_error(result: dict[str, Any], reason: str, *, line: int, keep_errors: bool = False) -> dict[str, Any]:
    result["status"] = "input_error"
    result["reason"] = reason
    if not keep_errors:
        result["errors"] = [{"line": line, "message": reason}]
    return result


__all__ = ["parse_gex_csv", "MAX_ROWS", "PREVIEW_ROWS"]
