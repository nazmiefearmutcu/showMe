"""Import, validation and export for named portfolios (JSON and CSV).

The import is always a dry run first: :func:`build_preview` returns one entry
per input row with its validation result (ok, warning or error) and the counts
that a commit would write. A commit re-validates the same text and writes only
rows that are not errors. Nothing is priced here, and a row whose currency has
no FX path in ``showme.portfolio_aggregate`` is kept but flagged, so it never
silently counts toward base-currency totals.

Document shape (JSON)::

    {"format": "showme-portfolio", "version": 1, "name": "...", "base_ccy": "USD",
     "positions": [{"symbol": "AAPL", "quantity": 10, "avg_cost": 150.0, ...}],
     "ledger": [{"date": "2024-01-15", "symbol": "AAPL", "side": "buy", ...}]}

A top-level JSON array is read as positions. Keys beginning with ``_`` are
documentation and are ignored.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import re
from datetime import date, datetime, timezone
from typing import Any

from showme.portfolio_aggregate import fx_convertible

FORMAT_TAG = "showme-portfolio"
FORMAT_VERSION = 1
MAX_ROWS = 5000
MAX_TEXT_BYTES = 1_000_000
ASSET_CLASSES = (
    "equity", "etf", "fund", "reit", "crypto", "fx", "commodity", "bond",
    "future", "option", "index",
)
MODES = ("merge", "replace")
KINDS = ("positions", "ledger")
FORMATS = ("json", "csv")
_SYMBOL_RE = re.compile(r"^[A-Z0-9.\-=^:]{1,16}$")
_CCY_RE = re.compile(r"^[A-Z]{3}$")

POSITION_COLUMNS = ("symbol", "quantity", "avg_cost", "currency", "account", "asset_class", "sector", "notes")
LEDGER_COLUMNS = ("date", "symbol", "side", "quantity", "price", "fees", "currency", "account", "notes")
REQUIRED = {"positions": ("symbol", "quantity"), "ledger": ("date", "symbol", "side", "quantity", "price")}

_HELP = {
    "positions": "One object per holding. symbol and quantity are required. avg_cost is optional (null = no cost basis). account defaults to main.",
    "ledger": "One object per trade. date (YYYY-MM-DD), symbol, side (buy or sell), quantity and price are required. fees defaults to 0.",
    "asset_class": "One of: " + ", ".join(ASSET_CLASSES) + ". Leave empty when unsure.",
    "currency": "Three-letter ISO code. Rows in a currency without a USD rate are kept but flagged.",
}


# ------------------------------------------------------------------ templates


def template_document() -> dict[str, Any]:
    """Blank JSON template authored for showMe. It holds no sample holdings."""
    return {
        "format": FORMAT_TAG,
        "version": FORMAT_VERSION,
        "name": "My portfolio",
        "base_ccy": "USD",
        "positions": [],
        "ledger": [],
        "_help": _HELP,
    }


def template_csv(kind: str) -> str:
    """Blank CSV template: a comment block explaining the columns, then the header."""
    kind = _kind(kind)
    cols = POSITION_COLUMNS if kind == "positions" else LEDGER_COLUMNS
    lines = [f"# showMe named portfolio template ({kind}). Lines starting with # are ignored."]
    lines.append("# " + _HELP[kind])
    lines.append("# " + _HELP["asset_class"] if kind == "positions" else "# side must be buy or sell.")
    lines.append(",".join(cols))
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- helpers


def _kind(raw: Any) -> str:
    kind = str(raw or "positions").strip().lower()
    if kind not in KINDS:
        raise ValueError(f"kind must be one of {', '.join(KINDS)}")
    return kind


def _fmt(raw: Any) -> str:
    fmt = str(raw or "json").strip().lower()
    if fmt not in FORMATS:
        raise ValueError(f"format must be one of {', '.join(FORMATS)}")
    return fmt


def _mode(raw: Any) -> str:
    mode = str(raw or "merge").strip().lower()
    if mode not in MODES:
        raise ValueError(f"mode must be one of {', '.join(MODES)}")
    return mode


def _finite(raw: Any) -> float | None:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def _text(raw: Any) -> str:
    return "" if raw is None else str(raw).strip()


def ledger_key(entry: dict[str, Any]) -> str:
    """Stable dedupe key for a ledger row (same trade imported twice is skipped)."""
    parts = [
        entry["date"], entry["symbol"], entry["side"], f"{entry['quantity']:.10g}",
        f"{entry['price']:.10g}", f"{entry.get('fees') or 0.0:.10g}", entry["account"], entry["currency"],
    ]
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()[:32]


# ---------------------------------------------------------------- parsing


def _parse_json(text: str) -> tuple[list[tuple[int, dict[str, Any]]], list[tuple[int, dict[str, Any]]], list[str], dict[str, Any]]:
    try:
        doc = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"JSON could not be parsed: {exc.msg} at line {exc.lineno}") from exc
    meta: dict[str, Any] = {}
    if isinstance(doc, list):
        raw_pos, raw_led = doc, []
    elif isinstance(doc, dict):
        if doc.get("format") not in (None, FORMAT_TAG):
            raise ValueError(f"format {doc.get('format')!r} is not a showMe portfolio document")
        raw_pos = doc.get("positions") or []
        raw_led = doc.get("ledger") or []
        if not isinstance(raw_pos, list) or not isinstance(raw_led, list):
            raise ValueError("'positions' and 'ledger' must be arrays")
        meta = {k: doc[k] for k in ("name", "base_ccy") if k in doc}
    else:
        raise ValueError("the JSON document must be an object or an array of positions")
    pos = [(i + 1, r) for i, r in enumerate(raw_pos)]
    led = [(i + 1, r) for i, r in enumerate(raw_led)]
    return pos, led, [], meta


def _parse_csv(text: str, kind: str) -> tuple[list[tuple[int, dict[str, Any]]], list[str]]:
    lines = [ln for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
    if not lines:
        raise ValueError("the CSV file has no header row")
    reader = csv.DictReader(io.StringIO("\n".join(lines)))
    header = [str(h or "").strip().lower() for h in (reader.fieldnames or [])]
    missing = [c for c in REQUIRED[kind] if c not in header]
    if missing:
        raise ValueError(f"the {kind} CSV is missing column(s): {', '.join(missing)}")
    rows: list[tuple[int, dict[str, Any]]] = []
    for i, raw in enumerate(reader, start=1):
        clean = {str(k or "").strip().lower(): v for k, v in raw.items() if k is not None}
        rows.append((i, clean))
    return rows, []


def parse_document(fmt: str, kind: str, text: str) -> dict[str, Any]:
    """Split an upload into raw position and ledger rows (not yet validated)."""
    if len(text.encode("utf-8")) > MAX_TEXT_BYTES:
        raise ValueError("the import file is larger than 1 MB")
    if fmt == "json":
        pos, led, _, meta = _parse_json(text)
        sections = {"positions": pos, "ledger": led}
    else:
        rows, _ = _parse_csv(text, kind)
        sections = {"positions": rows if kind == "positions" else [], "ledger": rows if kind == "ledger" else []}
        meta = {}
    total = len(sections["positions"]) + len(sections["ledger"])
    if total > MAX_ROWS:
        raise ValueError(f"at most {MAX_ROWS} rows per import")
    return {"sections": sections, "meta": meta}


# ------------------------------------------------------------- validation


def _validate_position(raw: dict[str, Any], base_ccy: str, seen: dict[tuple[str, str], int], row_no: int) -> dict[str, Any]:
    messages: list[str] = []
    symbol = _text(raw.get("symbol")).upper()
    if not _SYMBOL_RE.match(symbol):
        messages.append("symbol is missing or not a valid ticker")
    account = _text(raw.get("account")) or "main"
    quantity = _finite(raw.get("quantity"))
    if quantity is None:
        messages.append("quantity is missing or not a finite number")
    elif quantity == 0:
        messages.append("quantity is zero; a closed position is not imported")
    avg_raw = raw.get("avg_cost")
    avg_cost = _finite(avg_raw)
    if avg_cost is None:
        if _text(avg_raw):
            messages.append("avg_cost is not a finite number")
        else:
            messages.append("no cost basis entered (avg_cost is empty)")
    elif avg_cost <= 0:
        messages.append("avg_cost must be positive")
    currency = _text(raw.get("currency")).upper() or base_ccy
    if not _CCY_RE.match(currency):
        messages.append("currency is not a three-letter ISO code")
    elif not fx_convertible(currency):
        messages.append(f"no {currency} FX rate in showMe; this row stays unconverted in base totals")
    asset_class = _text(raw.get("asset_class")).lower() or None
    if asset_class and asset_class not in ASSET_CLASSES:
        messages.append(f"unknown asset_class {asset_class!r}; stored as unclassified")
        asset_class = None
    key = (symbol, account)
    if symbol and key in seen:
        messages.append(f"duplicate of row {seen[key]}; only the first row is imported")
    value = {
        "symbol": symbol, "account": account, "quantity": quantity, "avg_cost": avg_cost,
        "currency": currency, "asset_class": asset_class,
        "sector": _text(raw.get("sector")) or None, "notes": _text(raw.get("notes")),
    }
    status = _status_for(messages)
    if status != "error" and key not in seen:
        seen[key] = row_no
    return {"status": status, "messages": messages, "value": value if status != "error" else None}


# Messages that only flag a missing cost basis, a missing FX path or an
# unknown asset class. The row is still imported, marked as a warning.
_WARNING_PREFIXES = ("no cost basis", "no ", "unknown asset_class")


def _status_for(messages: list[str]) -> str:
    if not messages:
        return "ok"
    if any(not m.startswith(_WARNING_PREFIXES) for m in messages):
        return "error"
    return "warning"


def _validate_ledger(raw: dict[str, Any], base_ccy: str) -> dict[str, Any]:
    messages: list[str] = []
    raw_date = _text(raw.get("date") or raw.get("trade_date"))
    try:
        trade_day = date.fromisoformat(raw_date)
        iso = trade_day.isoformat()
    except ValueError:
        messages.append("date must be a real calendar date in YYYY-MM-DD")
        iso = ""
    symbol = _text(raw.get("symbol")).upper()
    if not _SYMBOL_RE.match(symbol):
        messages.append("symbol is missing or not a valid ticker")
    side = _text(raw.get("side")).lower()
    if side not in ("buy", "sell"):
        messages.append("side must be buy or sell")
    quantity = _finite(raw.get("quantity"))
    if quantity is None or quantity <= 0:
        messages.append("quantity must be a positive number")
    price = _finite(raw.get("price"))
    if price is None or price <= 0:
        messages.append("price must be a positive number")
    fees_raw = raw.get("fees")
    fees = 0.0 if fees_raw in (None, "") else _finite(fees_raw)
    if fees is None or fees < 0:
        messages.append("fees must be zero or a positive number")
    account = _text(raw.get("account")) or "main"
    currency = _text(raw.get("currency")).upper() or base_ccy
    if not _CCY_RE.match(currency):
        messages.append("currency is not a three-letter ISO code")
    warn_only = []
    if _CCY_RE.match(currency) and not fx_convertible(currency):
        warn_only.append(f"no {currency} FX rate in showMe; this trade stays unconverted in base totals")
    all_msgs = messages + warn_only
    if messages:
        return {"status": "error", "messages": all_msgs, "value": None}
    entry = {
        "date": iso, "symbol": symbol, "side": side, "quantity": quantity, "price": price,
        "fees": fees or 0.0, "currency": currency, "account": account,
        "notes": _text(raw.get("notes")),
    }
    entry["dedupe_key"] = ledger_key(entry)
    return {"status": "warning" if warn_only else "ok", "messages": all_msgs, "value": entry}


def build_preview(
    *,
    fmt: str,
    kind: str,
    text: str,
    mode: str,
    base_ccy: str,
    existing_positions: list[dict[str, Any]],
    existing_ledger: list[dict[str, Any]],
) -> dict[str, Any]:
    """Dry-run an import. Returns one entry per input row plus the write plan."""
    fmt, kind, mode = _fmt(fmt), _kind(kind), _mode(mode)
    base = (base_ccy or "USD").upper()
    doc = parse_document(fmt, kind, text)
    sections = doc["sections"]
    if fmt == "json" and doc["meta"].get("base_ccy"):
        base = str(doc["meta"]["base_ccy"]).upper()

    preview_rows: list[dict[str, Any]] = []
    seen: dict[tuple[str, str], int] = {}
    accepted_positions: list[dict[str, Any]] = []
    for row_no, raw in sections["positions"]:
        if not isinstance(raw, dict):
            preview_rows.append({"kind": "position", "row": row_no, "symbol": None, "status": "error",
                                 "messages": ["row is not an object"], "value": None})
            continue
        result = _validate_position(raw, base, seen, row_no)
        symbol = _text(raw.get("symbol")).upper() or None
        preview_rows.append({"kind": "position", "row": row_no, "symbol": symbol, **result})
        if result["status"] != "error":
            accepted_positions.append(result["value"])

    existing_keys = {ledger_key(_ledger_fields(e)) for e in existing_ledger} if mode == "merge" else set()
    accepted_ledger: list[dict[str, Any]] = []
    batch_keys: set[str] = set()
    for row_no, raw in sections["ledger"]:
        if not isinstance(raw, dict):
            preview_rows.append({"kind": "ledger", "row": row_no, "symbol": None, "status": "error",
                                 "messages": ["row is not an object"], "value": None})
            continue
        result = _validate_ledger(raw, base)
        symbol = _text(raw.get("symbol")).upper() or None
        if result["status"] != "error":
            key = result["value"]["dedupe_key"]
            if key in batch_keys:
                result = {"status": "warning", "messages": result["messages"] + ["duplicate trade in this file; skipped"], "value": None}
            elif key in existing_keys:
                result = {"status": "warning", "messages": result["messages"] + ["already in the ledger; skipped"], "value": None}
            else:
                batch_keys.add(key)
                accepted_ledger.append(result["value"])
        preview_rows.append({"kind": "ledger", "row": row_no, "symbol": symbol, **result})

    counts = {"ok": 0, "warning": 0, "error": 0}
    for r in preview_rows:
        counts[r["status"]] += 1
    fx_rows = [r for r in preview_rows if any("FX rate" in m for m in r["messages"])]
    return {
        "mode": mode,
        "format": fmt,
        "kind": kind,
        "base_ccy": base,
        "rows": preview_rows,
        "counts": counts,
        "would_write": {
            "positions": len(accepted_positions),
            "ledger": len(accepted_ledger),
            "replaces_existing_positions": len(existing_positions) if mode == "replace" else 0,
            "replaces_existing_ledger": len(existing_ledger) if mode == "replace" else 0,
        },
        "fx_unconverted_rows": len(fx_rows),
        "warnings": _summary_warnings(counts, mode, len(fx_rows)),
        "_accepted_positions": accepted_positions,
        "_accepted_ledger": accepted_ledger,
    }


def _ledger_fields(entry: dict[str, Any]) -> dict[str, Any]:
    return {
        "date": entry["date"], "symbol": entry["symbol"], "side": entry["side"],
        "quantity": entry["quantity"], "price": entry["price"], "fees": entry.get("fees") or 0.0,
        "currency": entry["currency"], "account": entry.get("account") or "main",
    }


def _summary_warnings(counts: dict[str, int], mode: str, fx_rows: int) -> list[str]:
    out: list[str] = []
    if counts["error"]:
        out.append(f"{counts['error']} row(s) have errors and will not be imported.")
    if counts["warning"]:
        out.append(f"{counts['warning']} row(s) have warnings; they are imported as shown.")
    if fx_rows:
        out.append(f"{fx_rows} row(s) are in a currency with no USD rate and stay unconverted in base totals.")
    if mode == "replace":
        out.append("Replace mode clears this portfolio's positions and ledger before writing.")
    return out


def commit_payload(preview: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Positions and ledger rows a commit writes, from a preview built by :func:`build_preview`."""
    return list(preview["_accepted_positions"]), list(preview["_accepted_ledger"])


def public_preview(preview: dict[str, Any]) -> dict[str, Any]:
    """The preview without the internal write buffers."""
    return {k: v for k, v in preview.items() if not k.startswith("_")}


# ------------------------------------------------------------------ export


def export_document(portfolio: dict[str, Any], positions: list[dict[str, Any]], ledger: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "format": FORMAT_TAG,
        "version": FORMAT_VERSION,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "name": portfolio["name"],
        "base_ccy": portfolio["base_ccy"],
        "positions": positions,
        "ledger": ledger,
        "note": "Positions carry cost basis only. Prices are not stored; values are marked live by PORT.",
    }


def export_csv(kind: str, rows: list[dict[str, Any]]) -> str:
    kind = _kind(kind)
    cols = POSITION_COLUMNS if kind == "positions" else LEDGER_COLUMNS
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(cols)
    for row in rows:
        writer.writerow(["" if row.get(c) is None else row.get(c) for c in cols])
    return buf.getvalue()
