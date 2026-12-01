"""RPT - Report Builder document store.

Saves, lists, opens and deletes report documents as JSON files under
``<app_home>/runtime/reports``. The canvas, blocks, templates and exports live in
the UI; this handler only persists the document the user built, so a report saved
on one day opens unchanged later.

Every saved file is written atomically (temp file, then replace) and carries a
``saved_at`` stamp. Ids are slugs, so a report id can never reach outside the
reports folder. Documents above ``MAX_DOCUMENT_BYTES`` are refused, not truncated.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.app_paths import runtime_path
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument

ACTIONS = ("list", "save", "load", "delete")
ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
ID_RULE = "id must be 1-64 characters: lowercase letters, digits, a hyphen or an underscore"
MAX_DOCUMENT_BYTES = 2_000_000
MAX_LIST = 200
TITLE_MAX = 120


def _reports_dir() -> Path:
    # runtime_path creates the parent folder; the sentinel name is never written.
    return runtime_path("reports/.keep").parent


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug[:48].strip("-") or "report"


def _valid_id(report_id: str) -> bool:
    return bool(ID_PATTERN.match(report_id))


def _document_from(value: Any) -> dict[str, Any] | None:
    """Accept a JSON object, or a JSON string holding one (GET query params)."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return None
    if not isinstance(value, dict) or not isinstance(value.get("blocks"), list):
        return None
    return value


def _path_for(report_id: str) -> Path:
    return _reports_dir() / f"{report_id}.json"


def _write_atomic(path: Path, payload: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(payload, encoding="utf-8")
    os.replace(tmp, path)


def list_reports() -> tuple[list[dict[str, Any]], int]:
    """Return (newest-first metadata rows, number of unreadable files skipped)."""
    folder = _reports_dir()
    rows: list[dict[str, Any]] = []
    skipped = 0
    if not folder.exists():
        return rows, skipped
    for path in folder.glob("*.json"):
        try:
            body = json.loads(path.read_text(encoding="utf-8"))
            report_id = str(body["id"])
            if report_id != path.stem or not _valid_id(report_id):
                raise ValueError("id does not match file")
            rows.append(
                {
                    "id": report_id,
                    "title": str(body.get("title") or report_id)[:TITLE_MAX],
                    "saved_at": body.get("saved_at"),
                    "blocks": len(body["document"].get("blocks", [])),
                }
            )
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            skipped += 1
    rows.sort(key=lambda r: str(r.get("saved_at") or ""), reverse=True)
    return rows[:MAX_LIST], skipped


def save_report(report_id: str, title: str, document: dict[str, Any]) -> dict[str, Any]:
    """Write a report. An empty id derives one from the title; an existing id is replaced."""
    cleaned_title = (title or "").strip()[:TITLE_MAX] or "Untitled report"
    rid = report_id.strip() or f"{_slugify(cleaned_title)}-{datetime.now(timezone.utc):%Y%m%d%H%M%S}"
    if not _valid_id(rid):
        raise ValueError(ID_RULE)
    saved_at = _utc_now_iso()
    envelope = {"id": rid, "title": cleaned_title, "saved_at": saved_at, "document": document}
    payload = json.dumps(envelope, ensure_ascii=False, indent=2)
    if len(payload.encode("utf-8")) > MAX_DOCUMENT_BYTES:
        raise OverflowError(
            f"report is larger than {MAX_DOCUMENT_BYTES // 1_000_000} MB; remove blocks or shrink tables"
        )
    _write_atomic(_path_for(rid), payload)
    return {"id": rid, "title": cleaned_title, "saved_at": saved_at, "blocks": len(document["blocks"])}


def load_report(report_id: str) -> dict[str, Any] | None:
    path = _path_for(report_id)
    if not _valid_id(report_id) or not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def delete_report(report_id: str) -> bool:
    path = _path_for(report_id)
    if not _valid_id(report_id) or not path.exists():
        return False
    path.unlink()
    return True


def _result(data: dict[str, Any], warnings: list[str] | None = None) -> FunctionResult:
    return FunctionResult(
        code="RPT",
        instrument=None,
        data=data,
        sources=["local_report_store"],
        warnings=warnings or [],
    )


@FunctionRegistry.register
class RPTFunction(BaseFunction):
    DATA_MODE = "user_supplied"

    code = "RPT"
    name = "Report Builder"
    category = "misc"
    description = (
        "Report Builder document store: list, save, open and delete report JSON documents "
        "kept in the app data folder."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "list").strip().lower()
        if action not in ACTIONS:
            return _result({"status": "input_error", "action": action,
                            "reason": f"action must be one of {', '.join(ACTIONS)}"})
        report_id = str(params.get("id") or "").strip().lower()

        if action == "list":
            rows, skipped = list_reports()
            warnings = [f"{skipped} unreadable report file(s) skipped"] if skipped else []
            return _result({"status": "ok", "action": "list", "reports": rows,
                            "count": len(rows), "skipped": skipped}, warnings)

        if action == "save":
            document = _document_from(params.get("document"))
            if document is None:
                return _result({"status": "input_error", "action": "save",
                                "reason": "document must be a report object with a blocks list"})
            if report_id and not _valid_id(report_id):
                return _result({"status": "input_error", "action": "save", "reason": ID_RULE})
            try:
                meta = save_report(report_id, str(params.get("title") or ""), document)
            except (OverflowError, ValueError) as exc:
                return _result({"status": "input_error", "action": "save", "reason": str(exc)})
            return _result({"status": "ok", "action": "save", "report": meta})

        if not _valid_id(report_id):
            return _result({"status": "input_error", "action": action,
                            "reason": "id must be the id of a saved report"})

        if action == "load":
            try:
                body = load_report(report_id)
                if body is None:
                    return _result({"status": "empty", "action": "load",
                                    "reason": f"no saved report '{report_id}'"})
                loaded = {
                    "id": body["id"], "title": body["title"], "saved_at": body["saved_at"],
                    "document": body["document"]}
            except (OSError, ValueError, KeyError, TypeError) as exc:
                # A damaged file is reported as such; it never escapes as an exception.
                return _result({"status": "error", "action": "load",
                                "reason": f"saved report '{report_id}' is unreadable ({type(exc).__name__})"})
            return _result({"status": "ok", "action": "load", "report": loaded})

        removed = delete_report(report_id)
        return _result({"status": "ok" if removed else "empty", "action": "delete",
                        "id": report_id, "deleted": removed})
