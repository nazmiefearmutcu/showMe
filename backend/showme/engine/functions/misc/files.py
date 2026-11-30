"""FILES — managed file store under ``<app_home>/state/files``.

The store holds the files showMe itself writes (Markdown note exports, Save As
copies, uploads). Every producer records its ``source`` at write time, so the
Source column is exact rather than guessed. Deletes are recoverable: a deleted
file moves into ``<app_home>/state/files_trash`` and can be restored from there.

Writes go to a temporary ``.part`` file first and are renamed into place, so an
interrupted write never leaves a half-written file under the final name.
"""

from __future__ import annotations

import base64
import binascii
import errno
import json
import os
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.app_paths import app_home, state_path
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.misc._local_store import mark_local

PREVIEW_CAP_CHARS = 65_536
PREVIEW_SNIFF_BYTES = 8_192
MAX_WRITE_BYTES = 20 * 1024 * 1024
MAX_NAME_CHARS = 160
WRITE_SOURCES = ("UPLOAD", "SAVE_AS", "NOTE", "SHEET")

# One lock covers index and trash mutations so concurrent requests cannot drop an entry.
_STORE_LOCK = threading.RLock()
_BAD_NAME_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _iso_from_ts(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


def managed_root() -> Path:
    root = app_home() / "state" / "files"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _trash_root() -> Path:
    root = app_home() / "state" / "files_trash"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _index_file() -> Path:
    return state_path("files_index.json")


def _trash_index_file() -> Path:
    return state_path("files_trash.json")


WRITE_CATEGORY_TEXT: dict[str, str] = {
    "permission_denied": "the app data folder is not writable (permission denied); fix its permissions or retry later",
    "file_locked": "the file is locked or open in another program; close it there and retry",
    "folder_missing": "the app data folder does not exist and could not be found",
    "disk_full": "the disk is full; free some space and retry",
    "incomplete_write": "the write did not finish; the existing file was left unchanged",
    "index_unreadable": "the file index is unreadable, so the write was refused to protect it",
    "write_failed": "the file could not be written",
}
"""Save-failure categories. Each cause gets its own reason so the UI can say what to fix."""

_WRITE_NEXT_ACTION: dict[str, str] = {
    "permission_denied": "Check the app data folder permissions, then retry.",
    "file_locked": "Close the file in the other program, then retry.",
    "folder_missing": "Restart the app so it recreates its data folder, then retry.",
    "disk_full": "Free disk space, then retry.",
    "incomplete_write": "Retry the save; the previous file is intact.",
    "index_unreadable": "Repair or move the unreadable files index, then retry.",
    "write_failed": "Check that the app data folder is writable and not locked, then retry.",
}


class FileWriteError(OSError):
    """An OSError that already knows which save-failure category it belongs to."""

    def __init__(self, category: str, detail: str = "") -> None:
        self.category = category if category in WRITE_CATEGORY_TEXT else "write_failed"
        message = WRITE_CATEGORY_TEXT[self.category]
        super().__init__(f"{message} ({detail})" if detail else message)


def classify_write_error(exc: OSError, stage: str = "") -> str:
    """Map an OSError from a write step to one save-failure category."""
    if isinstance(exc, FileWriteError):
        return exc.category
    if isinstance(exc, FileNotFoundError):
        return "folder_missing"
    if getattr(exc, "winerror", None) in (32, 33):  # sharing / lock violation on Windows
        return "file_locked"
    if exc.errno == errno.ENOSPC:
        return "disk_full"
    if stage == "replace" and isinstance(exc, PermissionError):
        return "file_locked"  # the target is held open by another program
    if isinstance(exc, PermissionError) or exc.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
        return "permission_denied"
    if stage in ("write", "sync"):
        return "incomplete_write"
    return "write_failed"


def _atomic_write_bytes(target: Path, data: bytes) -> None:
    """Write ``data`` to a temporary sibling, then rename it over ``target``."""
    tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex[:8]}.part")
    stage = "open"
    try:
        with open(tmp, "wb") as handle:
            stage = "write"
            handle.write(data)
            handle.flush()
            stage = "sync"
            os.fsync(handle.fileno())
        stage = "replace"
        os.replace(tmp, target)
    except OSError as exc:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise FileWriteError(classify_write_error(exc, stage), f"{stage}: {exc.strerror or exc}") from exc
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _read_json(path: Path, default: Any) -> tuple[Any, str | None]:
    """Return (value, warning). A missing store is empty; an unreadable one is flagged."""
    if not path.exists():
        return default, None
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except (OSError, ValueError) as exc:
        return default, f"{path.name} unreadable ({type(exc).__name__}); review {path}"


def _write_json(path: Path, value: Any) -> None:
    _atomic_write_bytes(path, json.dumps(value, indent=2, ensure_ascii=False).encode("utf-8"))


def safe_name(raw: Any) -> str:
    """Validate a managed file name. Raises ValueError with the user-facing reason."""
    if not isinstance(raw, str):
        raise ValueError("file name must be text")
    name = raw.strip()
    if not name:
        raise ValueError("file name is empty")
    if len(name) > MAX_NAME_CHARS:
        raise ValueError(f"file name is longer than {MAX_NAME_CHARS} characters")
    if _BAD_NAME_CHARS.search(name):
        raise ValueError('file name contains a character that is not allowed: \\ / : * ? " < > |')
    if name.startswith("."):
        raise ValueError("file name cannot start with a dot")
    return name


def _unique_target(root: Path, name: str) -> str:
    """Return ``name`` or ``stem (n).ext`` so an existing file is never replaced silently."""
    if not (root / name).exists():
        return name
    path = Path(name)
    for n in range(2, 10_000):
        candidate = f"{path.stem} ({n}){path.suffix}"
        if not (root / candidate).exists():
            return candidate
    raise ValueError("no free file name could be found")


def write_managed_file(name: str, data: bytes, *, source: str, overwrite: bool = False) -> dict[str, Any]:
    """Write ``data`` into the managed store and record its source. Returns the file row.

    Producers (NOTE export, Save As, uploads) call this so every stored file
    carries the source it was written by. Raises ValueError for a bad name or
    size, and OSError with the failing step for an unwritable folder.
    """
    if source not in WRITE_SOURCES:
        raise ValueError(f"unknown write source {source!r}")
    if len(data) > MAX_WRITE_BYTES:
        raise ValueError(f"file is larger than the {MAX_WRITE_BYTES // (1024 * 1024)} MB limit")
    clean = safe_name(name)
    with _STORE_LOCK:
        root = managed_root()
        index, warning = _read_json(_index_file(), {})
        if warning or not isinstance(index, dict):
            raise FileWriteError("index_unreadable", str(warning or "bad shape"))
        final = clean if overwrite else _unique_target(root, clean)
        _atomic_write_bytes(root / final, data)
        index[final] = {"source": source, "added": _now_iso()}
        _write_json(_index_file(), index)
        return _row(root / final, index)


def _row(path: Path, index: dict[str, Any]) -> dict[str, Any]:
    st = path.stat()
    meta = index.get(path.name) or {}
    suffix = path.suffix.lower().lstrip(".")
    return {
        "name": path.name,
        "type": suffix or "file",
        "source": meta.get("source") or "UNKNOWN",
        "source_recorded": bool(meta),
        "size_bytes": st.st_size,
        "added": meta.get("added") or _iso_from_ts(st.st_mtime),
        "modified": _iso_from_ts(st.st_mtime),
    }


def _looks_binary(sample: bytes) -> bool:
    return b"\x00" in sample


def _as_name_list(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        parts = raw.split(",")
    elif isinstance(raw, (list, tuple)):
        parts = list(raw)
    else:
        return []
    out: list[str] = []
    for part in parts:
        if isinstance(part, str) and part.strip() and part.strip() not in out:
            out.append(part.strip())
    return out


def _as_budget_bytes(raw: Any) -> tuple[int | None, str | None]:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, None
    try:
        mb = float(raw)
    except (TypeError, ValueError):
        return None, f"budget_mb {raw!r} is not a number; no budget applied."
    if not (mb == mb) or mb <= 0 or mb > 1_000_000:
        return None, f"budget_mb {raw!r} is outside 0 to 1000000 MB; no budget applied."
    return int(mb * 1024 * 1024), None


def _input_error(code: str, reason: str, action: str, warnings: list[str] | None = None) -> FunctionResult:
    return FunctionResult(
        code=code,
        instrument=None,
        data={
            "status": "input_error",
            "reason": reason,
            "rows": [],
            "next_actions": [action],
        },
        warnings=[reason, *(warnings or [])],
    )


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _source_counts(files: list[Path], index: dict[str, Any]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for path in files:
        meta = index.get(path.name) or {}
        key = meta.get("source") or "UNKNOWN"
        counts[key] = counts.get(key, 0) + 1
    return counts


@FunctionRegistry.register
class FILESFunction(BaseFunction):
    """FILES — managed file store: list, preview, upload, save as, rename, trash, restore."""

    code = "FILES"
    name = "File Manager"
    category = "misc"
    description = (
        "Managed files under the app data folder: list, preview, upload, rename, "
        "recoverable delete and storage use."
    )

    _ACTIONS = (
        "list",
        "preview",
        "upload",
        "save_as",
        "sheet_export",
        "rename",
        "delete",
        "restore",
        "resolve",
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # A local store on this machine, never a market feed.
        return mark_local(await self._run(instrument, **params))

    async def _run(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "list").strip().lower()
        if action not in self._ACTIONS:
            return _input_error(
                self.code,
                f"unknown FILES action {action!r}",
                "Use one of: " + ", ".join(self._ACTIONS) + ".",
            )
        try:
            if action == "list":
                return self._list(params)
            if action == "preview":
                return self._preview(params)
            if action in ("upload", "save_as", "sheet_export"):
                return self._write(action, params)
            if action == "rename":
                return self._rename(params)
            if action == "delete":
                return self._delete(params)
            if action == "resolve":
                return self._resolve(params)
            return self._restore(params)
        except ValueError as exc:
            return _input_error(self.code, str(exc), "Correct the input and retry.")
        except OSError as exc:
            category = classify_write_error(exc)
            if isinstance(exc, FileWriteError):
                reason = str(exc)
            else:
                reason = f"file operation failed: {exc.strerror or exc}"
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "write_error",
                    "category": category,
                    "reason": reason,
                    "rows": [],
                    "next_actions": [_WRITE_NEXT_ACTION.get(category, _WRITE_NEXT_ACTION["write_failed"])],
                },
                warnings=[reason],
            )

    # ------------------------------------------------------------------ list
    def _list(self, params: dict[str, Any]) -> FunctionResult:
        root = managed_root()
        index, idx_warning = _read_json(_index_file(), {})
        trash, trash_warning = _read_json(_trash_index_file(), [])
        index = index if isinstance(index, dict) else {}
        trash_list = trash if isinstance(trash, list) else []
        warnings = [w for w in (idx_warning, trash_warning) if w]
        query = str(params.get("q") or "").strip().lower()
        type_filter = str(params.get("type") or "all").strip().lower()
        source_filter = str(params.get("source") or "all").strip().upper()
        budget_bytes, budget_warning = _as_budget_bytes(params.get("budget_mb"))
        if budget_warning:
            warnings.append(budget_warning)

        all_files = sorted(
            (p for p in root.iterdir() if p.is_file() and not p.name.startswith(".")),
            key=lambda p: p.name.lower(),
        )
        rows: list[dict[str, Any]] = []
        for path in all_files:
            row = _row(path, index)
            if query and query not in row["name"].lower():
                continue
            if type_filter not in ("", "all") and row["type"] != type_filter:
                continue
            if source_filter not in ("", "ALL") and row["source"] != source_filter:
                continue
            rows.append(row)

        used_total = sum(p.stat().st_size for p in all_files)
        used_pct = round(used_total / budget_bytes * 100, 2) if budget_bytes else None
        unrecorded = sum(1 for p in all_files if p.name not in index)
        status = "empty" if not all_files else "ok"
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "rows": rows,
                "count": len(rows),
                "total_files": len(all_files),
                "as_of": _now_iso(),
                "storage": {
                    "used_bytes": used_total,
                    "budget_bytes": budget_bytes,
                    "used_pct": used_pct,
                    "over_budget": bool(budget_bytes and used_total > budget_bytes),
                    "budget_is_guideline": True,
                },
                "trash": {"count": len(trash_list), "items": trash_list[-50:]},
                "source_counts": _source_counts(all_files, index),
                "unrecorded_files": unrecorded,
                "types": sorted({p.suffix.lower().lstrip(".") or "file" for p in all_files}),
                "filters": {"q": query, "type": type_filter, "source": source_filter},
                "cards": [
                    {"label": "Files", "value": len(all_files)},
                    {"label": "Used", "value": used_total},
                    {"label": "Budget", "value": budget_bytes if budget_bytes else "not set"},
                ],
                "methodology": (
                    "FILES lists the managed store under the app data folder. Source is the value each "
                    "producer recorded at write time (NOTE, SAVE_AS, UPLOAD); files without a record show "
                    "UNKNOWN. The budget is an operator guideline, not a hard quota. Deletes move files to a "
                    "recoverable trash folder."
                ),
                "field_dictionary": {
                    "source": "Producer recorded at write time, or UNKNOWN when no record exists.",
                    "size_bytes": "On-disk size in bytes.",
                    "added": "When showMe stored the file, or the modified time for unrecorded files.",
                    "modified": "Filesystem modified time.",
                },
                "next_actions": ["Select a file to preview it, or upload a new file."],
            },
            sources=["managed_file_store"],
            warnings=warnings,
        )

    # --------------------------------------------------------------- resolve
    def _resolve(self, params: dict[str, Any]) -> FunctionResult:
        """Return the on-disk path of one managed file, for Open, Show in folder and copy in the desktop app.

        The name goes through the same validation as every other action, so no path can leave the
        managed folder: a name cannot hold a separator or start with a dot.
        """
        name = safe_name(params.get("name"))
        path = managed_root() / name
        if not path.is_file():
            return _input_error(
                self.code,
                f"{name} is not in the managed store (it may have been moved).",
                "Refresh the list and pick another file.",
            )
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ok",
                "name": name,
                "path": str(path.resolve()),
                "size_bytes": path.stat().st_size,
                "as_of": _now_iso(),
                "next_actions": ["Open the file with its default application, or show it in the folder."],
            },
            sources=["managed_file_store"],
        )

    # --------------------------------------------------------------- preview
    def _preview(self, params: dict[str, Any]) -> FunctionResult:
        name = safe_name(params.get("name"))
        path = managed_root() / name
        if not path.is_file():
            return _input_error(
                self.code,
                f"{name} is not in the managed store (it may have been moved).",
                "Refresh the list and pick another file.",
            )
        size = path.stat().st_size
        # `full` reads the whole file (used by BQUANT to open a saved .ipynb). It is
        # bounded by the same write limit, so a larger file is refused, not cut.
        full = _truthy(params.get("full"))
        if full and size > MAX_WRITE_BYTES:
            return _input_error(
                self.code,
                f"{name} is {size:,} bytes, above the {MAX_WRITE_BYTES // (1024 * 1024)} MB limit for a full read.",
                "Open a smaller file, or open it from the file folder.",
            )
        with open(path, "rb") as handle:
            head = handle.read(PREVIEW_SNIFF_BYTES)
        binary = _looks_binary(head)
        text: str | None = None
        truncated = False
        if not binary and size > 0:
            read_limit = MAX_WRITE_BYTES if full else PREVIEW_CAP_CHARS * 4
            with open(path, "rb") as handle:
                raw = handle.read(read_limit)
            text = raw.decode("utf-8", errors="replace")
            if not full and len(text) > PREVIEW_CAP_CHARS:
                text = text[:PREVIEW_CAP_CHARS]
                truncated = True
            elif size > len(raw):
                truncated = True
        index, _ = _read_json(_index_file(), {})
        row = _row(path, index if isinstance(index, dict) else {})
        if binary:
            notice = "Binary file: content is not shown. Open it with the default application instead."
        elif size == 0:
            notice = "This file is empty."
        elif truncated:
            notice = (
                f"Showing the first {PREVIEW_CAP_CHARS:,} characters of a file that is {size:,} bytes. "
                "The rest is not shown."
            )
        else:
            notice = None
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ok",
                "row": row,
                "binary": binary,
                "empty": size == 0,
                "truncated": truncated,
                "text": text,
                "shown_chars": len(text) if text else 0,
                "total_bytes": size,
                "cap_chars": PREVIEW_CAP_CHARS,
                "notice": notice,
                "as_of": _now_iso(),
            },
            sources=["managed_file_store"],
        )

    # ---------------------------------------------------------- write paths
    def _write(self, action: str, params: dict[str, Any]) -> FunctionResult:
        name = safe_name(params.get("name"))
        content = params.get("content")
        if content is None:
            content = ""
        if not isinstance(content, str):
            raise ValueError("content must be text")
        encoding = str(params.get("encoding") or "text").strip().lower()
        if encoding == "base64":
            # Refuse oversize payloads before decoding them: base64 is 4 chars per 3 bytes.
            if len(content) > (MAX_WRITE_BYTES * 4) // 3 + 4:
                raise ValueError(f"file is larger than the {MAX_WRITE_BYTES // (1024 * 1024)} MB limit")
            try:
                data = base64.b64decode(content, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ValueError("base64 content is not valid") from exc
        elif encoding == "text":
            data = content.encode("utf-8")
        else:
            raise ValueError("encoding must be text or base64")
        overwrite = _truthy(params.get("overwrite"))
        # The producer is recorded at write time: uploads, Save As copies and SHEET workbook exports.
        source = {"upload": "UPLOAD", "sheet_export": "SHEET"}.get(action, "SAVE_AS")
        row = write_managed_file(name, data, source=source, overwrite=overwrite)
        renamed = row["name"] != name
        warnings = [f"{name} already existed, so it was saved as {row['name']}."] if renamed else []
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "saved",
                "row": row,
                "saved_as": row["name"],
                "renamed_to_avoid_overwrite": renamed,
                "size_bytes": row["size_bytes"],
                "source": source,
                "next_actions": ["Preview the file, or open the file folder to see it on disk."],
            },
            sources=["managed_file_store"],
            warnings=warnings,
        )

    # ------------------------------------------------------ rename / delete
    def _rename(self, params: dict[str, Any]) -> FunctionResult:
        old = safe_name(params.get("name"))
        new = safe_name(params.get("new_name"))
        with _STORE_LOCK:
            root = managed_root()
            src = root / old
            if not src.is_file():
                return _input_error(self.code, f"{old} is not in the managed store.", "Refresh the list.")
            if new == old:
                return _input_error(self.code, "The new name is the same as the old name.",
                                    "Choose a different name.")
            if (root / new).exists():
                return _input_error(self.code, f"{new} already exists.", "Choose a name that is not taken.")
            index, warning = _read_json(_index_file(), {})
            if warning or not isinstance(index, dict):
                raise OSError(f"file index unreadable; rename refused to protect it ({warning or 'bad shape'})")
            os.replace(src, root / new)
            if old in index:
                index[new] = index.pop(old)
                try:
                    _write_json(_index_file(), index)
                except OSError:
                    # Put the file back so the index (which still names it `old`) stays true.
                    os.replace(root / new, src)
                    raise
            row = _row(root / new, index)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "renamed", "old_name": old, "new_name": new, "row": row},
            sources=["managed_file_store"],
        )

    def _delete(self, params: dict[str, Any]) -> FunctionResult:
        raw_names = params.get("names") if params.get("names") is not None else params.get("name")
        names = _as_name_list(raw_names)
        if not names:
            return _input_error(self.code, "delete needs at least one file name.",
                                "Select one or more files, then delete.")
        deleted: list[str] = []
        failed: list[dict[str, str]] = []
        with _STORE_LOCK:
            root = managed_root()
            index, warning = _read_json(_index_file(), {})
            trash, trash_warning = _read_json(_trash_index_file(), [])
            if warning or trash_warning or not isinstance(index, dict) or not isinstance(trash, list):
                raise OSError("file index unreadable or malformed; delete refused to protect it")
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
            for raw in names:
                try:
                    name = safe_name(raw)
                except ValueError as exc:
                    failed.append({"name": raw, "reason": str(exc)})
                    continue
                src = root / name
                if not src.is_file():
                    failed.append({"name": name, "reason": "not found in the managed store"})
                    continue
                trash_name = f"{stamp}__{uuid.uuid4().hex[:6]}__{name}"
                try:
                    os.replace(src, _trash_root() / trash_name)
                except OSError as exc:
                    failed.append({"name": name, "reason": f"could not move to trash ({exc.strerror or exc})"})
                    continue
                meta = index.pop(name, None) or {}
                trash.append({
                    "trash_name": trash_name,
                    "name": name,
                    "source": meta.get("source") or "UNKNOWN",
                    "added": meta.get("added"),
                    "trashed_at": _now_iso(),
                })
                deleted.append(name)
            _write_json(_index_file(), index)
            _write_json(_trash_index_file(), trash)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "deleted" if deleted else "nothing_deleted",
                "deleted": deleted,
                "count": len(deleted),
                "failed": failed,
                "recoverable": True,
                "next_actions": ["Restore a file from the trash with action=restore and its trash_name."],
            },
            sources=["managed_file_store"],
            warnings=[f"{f['name']}: {f['reason']}" for f in failed],
        )

    def _restore(self, params: dict[str, Any]) -> FunctionResult:
        trash_name = str(params.get("trash_name") or "").strip()
        if not trash_name or "/" in trash_name or "\\" in trash_name or trash_name.startswith("."):
            raise ValueError("restore needs a trash_name from the trash list")
        with _STORE_LOCK:
            root = managed_root()
            index, warning = _read_json(_index_file(), {})
            trash, trash_warning = _read_json(_trash_index_file(), [])
            if warning or trash_warning or not isinstance(trash, list) or not isinstance(index, dict):
                raise OSError("file index unreadable or malformed; restore refused to protect it")
            entry = next((t for t in trash if t.get("trash_name") == trash_name), None)
            if entry is None or not (_trash_root() / trash_name).is_file():
                return _input_error(self.code, "That item is no longer in the trash.", "Refresh the trash list.")
            restored = _unique_target(root, str(entry.get("name") or trash_name))
            os.replace(_trash_root() / trash_name, root / restored)
            index[restored] = {
                "source": entry.get("source") or "UNKNOWN",
                "added": entry.get("added") or _now_iso(),
            }
            _write_json(_index_file(), index)
            _write_json(_trash_index_file(), [t for t in trash if t.get("trash_name") != trash_name])
            row = _row(root / restored, index)
        original = str(entry.get("name"))
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "restored", "restored_as": restored, "row": row},
            sources=["managed_file_store"],
            warnings=[] if restored == original else [f"{original} existed, so it was restored as {restored}."],
        )


__all__ = ["FILESFunction", "managed_root", "safe_name", "write_managed_file"]
