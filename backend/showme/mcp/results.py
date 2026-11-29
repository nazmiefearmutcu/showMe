"""Large-result store for MCP tool outputs.

A tool result that serialises above ``inline_limit`` bytes is written to
``<root>/<result_id>.json`` (atomic replace), and the caller receives a
bounded preview plus the id. ``read`` returns the full JSON text in pages
so a UI or an LLM can walk a large result without loading it inline.

Bounds: results above ``max_bytes`` are not stored (only the preview is
returned, with ``result_id`` None and ``stored`` False), and at most
``max_files`` results are kept (oldest removed first).
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Any

_ID_RE = re.compile(r"^[0-9a-f]{32}$")


class ResultStore:
    def __init__(
        self,
        root: Path,
        *,
        inline_limit: int = 20_000,
        max_bytes: int = 5_000_000,
        max_files: int = 200,
    ) -> None:
        self.root = Path(root)
        self.inline_limit = int(inline_limit)
        self.max_bytes = int(max_bytes)
        self.max_files = int(max_files)
        self._lock = threading.Lock()

    def put(self, payload: Any, *, new_id: str | None = None) -> dict[str, Any]:
        """Serialise ``payload`` and decide inline vs stored.

        Returns ``{"truncated", "bytes", "result_id", "stored", "preview"}``.
        ``preview`` is only present when ``truncated`` is True.
        """
        text = json.dumps(payload, ensure_ascii=False, default=str)
        size = len(text.encode("utf-8"))
        if size <= self.inline_limit:
            return {"truncated": False, "bytes": size, "result_id": None, "stored": False}

        preview = text[: self.inline_limit]
        if size > self.max_bytes:
            return {"truncated": True, "bytes": size, "result_id": None, "stored": False, "preview": preview}

        result_id = new_id or os.urandom(16).hex()
        if not _ID_RE.match(result_id):
            raise ValueError("invalid result id")
        with self._lock:
            self._write(result_id, text)
            self._prune()
        return {"truncated": True, "bytes": size, "result_id": result_id, "stored": True, "preview": preview}

    def read(self, result_id: str, *, offset: int = 0, limit: int = 20_000) -> dict[str, Any] | None:
        """Return one page of a stored result's JSON text, or None if unknown."""
        if not isinstance(result_id, str) or not _ID_RE.match(result_id):
            return None
        path = self.root / f"{result_id}.json"
        if not path.is_file():
            return None
        text = path.read_text(encoding="utf-8")
        start = max(0, int(offset))
        size = max(1, min(int(limit), 100_000))
        chunk = text[start : start + size]
        return {
            "result_id": result_id,
            "total_chars": len(text),
            "offset": start,
            "limit": size,
            "text": chunk,
            "has_more": start + size < len(text),
        }

    def _write(self, result_id: str, text: str) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        target = self.root / f"{result_id}.json"
        fd, tmp_name = tempfile.mkstemp(prefix=f"{result_id}.", suffix=".tmp", dir=str(self.root))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.replace(tmp_name, target)
        except Exception:
            Path(tmp_name).unlink(missing_ok=True)
            raise

    def _prune(self) -> None:
        files = sorted(
            (p for p in self.root.glob("*.json") if _ID_RE.match(p.stem)),
            key=lambda p: p.stat().st_mtime,
        )
        for old in files[: max(0, len(files) - self.max_files)]:
            old.unlink(missing_ok=True)


__all__ = ["ResultStore"]
