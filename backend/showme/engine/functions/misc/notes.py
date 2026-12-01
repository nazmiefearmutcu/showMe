"""NOTE — local Markdown notes with categories, priority, sentiment, tags and tickers.

Notes live in ``<app_home>/state/notes.json`` (durable user data, written
atomically). No network provider is involved, so no note carries a provider
value; each note records its own ``updated_at`` and the list reports ``as_of``.

Ticker mentions come from two places: the explicit ``tickers`` field and
``$TICKER`` tokens in the body. Both are returned as ``symbols`` so the pane
can link each one to a function pane.
"""

from __future__ import annotations

import asyncio
import json
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.app_paths import state_path
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.alt.granola_adapter import GranolaAdapter, to_meeting_note
from showme.engine.data_sources.alt.notion_adapter import NotionAdapter
from showme.engine.functions.misc.files import write_managed_file
from showme.engine.functions.misc._local_store import mark_local

MAX_TITLE_CHARS = 200
MAX_BODY_CHARS = 200_000
MAX_CATEGORY_CHARS = 40
MAX_TAGS = 20
MAX_TAG_CHARS = 32
MAX_TICKERS = 20
PRIORITIES = ("low", "normal", "high")
SENTIMENTS = ("bullish", "neutral", "bearish")
DEFAULT_CATEGORY = "General"
VIEWS = ("active", "favourites", "archived", "all")
SORTS = ("updated", "title", "priority")

_STORE_LOCK = threading.RLock()
_TICKER_RE = re.compile(r"^[A-Z0-9][A-Z0-9.\-^=]{0,14}$")
_BODY_MENTION_RE = re.compile(r"(?<![A-Za-z0-9_])\$([A-Za-z][A-Za-z0-9.\-^=]{0,14})")
_PRIORITY_RANK = {"high": 0, "normal": 1, "low": 2}
_SENTIMENT_CACHE: dict[tuple[str, str, int], dict[str, Any] | None] = {}
DIGEST_MAX_NOTES = 20
DIGEST_NOTE_CHARS = 3000
DIGEST_TIMEOUT_S = 45.0
PULL_SOURCES = ("all", "granola", "notion")
PULL_DEFAULT_LIMIT = 25
PULL_MAX_LIMIT = 100
PULL_CATEGORY = "Meetings"
NOTION_MAX_PAGES = 10
NOTION_BLOCKS_PER_PAGE = 50
_NOTION_TEXT_BLOCKS = (
    "paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item",
    "numbered_list_item", "to_do", "quote", "callout", "toggle",
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _store() -> Path:
    return state_path("notes.json")


def _load_notes() -> tuple[list[dict[str, Any]], str | None]:
    """Return (notes, warning). An unreadable store is flagged so mutations can be refused."""
    path = _store()
    if not path.exists():
        return [], None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return [], f"notes.json unreadable ({type(exc).__name__}); review {path}"
    if not isinstance(raw, list) or not all(isinstance(n, dict) for n in raw):
        return [], f"notes.json has an unexpected shape; review {path}"
    return raw, None


def _save_notes(notes: list[dict[str, Any]]) -> None:
    """Atomic write: temp file then ``os.replace`` so a crash never leaves a half-written store."""
    path = _store()
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_text(json.dumps(notes, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def _as_list(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        parts = raw.split(",")
    elif isinstance(raw, (list, tuple)):
        parts = [str(p) for p in raw]
    else:
        return []
    return [p.strip() for p in parts if p and p.strip()]


def _normalize_tags(raw: Any) -> tuple[list[str], list[str]]:
    tags: list[str] = []
    warnings: list[str] = []
    for part in _as_list(raw):
        tag = re.sub(r"\s+", "-", part.lower()).strip("-#")
        if not tag:
            continue
        if len(tag) > MAX_TAG_CHARS:
            warnings.append(f"tag {part!r} is longer than {MAX_TAG_CHARS} characters and was dropped.")
            continue
        if tag not in tags:
            tags.append(tag)
    if len(tags) > MAX_TAGS:
        warnings.append(f"only the first {MAX_TAGS} tags are kept.")
        tags = tags[:MAX_TAGS]
    return tags, warnings


def _normalize_tickers(raw: Any) -> tuple[list[str], list[str]]:
    tickers: list[str] = []
    warnings: list[str] = []
    for part in _as_list(raw):
        symbol = part.upper().lstrip("$")
        if not symbol:
            continue
        if not _TICKER_RE.match(symbol):
            warnings.append(f"ticker {part!r} is not a valid symbol and was dropped.")
            continue
        if symbol not in tickers:
            tickers.append(symbol)
    if len(tickers) > MAX_TICKERS:
        warnings.append(f"only the first {MAX_TICKERS} tickers are kept.")
        tickers = tickers[:MAX_TICKERS]
    return tickers, warnings


def body_mentions(body: str) -> list[str]:
    """Return the ``$TICKER`` tokens in ``body``, upper-cased, in first-seen order."""
    found: list[str] = []
    for match in _BODY_MENTION_RE.finditer(body or ""):
        symbol = match.group(1).rstrip(".-").upper()
        if symbol and _TICKER_RE.match(symbol) and symbol not in found:
            found.append(symbol)
    return found


def _symbols(note: dict[str, Any]) -> list[str]:
    merged = list(note.get("tickers") or [])
    for symbol in body_mentions(note.get("body") or ""):
        if symbol not in merged:
            merged.append(symbol)
    return merged


def auto_sentiment_tag(note: dict[str, Any]) -> dict[str, Any] | None:
    """Machine sentiment for the note text, from the shared news sentiment scorer.

    It is kept apart from the user's own ``sentiment`` field and names the model that
    scored it. A note with no text, or a scorer that fails, has no tag (never a zero).
    Results are cached per note version so list calls do not rescore unchanged notes.
    """
    text = f"{note.get('title') or ''}. {note.get('body') or ''}".strip(" .")
    if not text:
        return None
    key = (str(note.get("id")), str(note.get("updated_at")), len(text))
    if key in _SENTIMENT_CACHE:
        return _SENTIMENT_CACHE[key]
    try:
        from showme.engine.services import sentiment as sentiment_service

        scored = sentiment_service.score_text(text[:1500])
        score = scored.get("score")
        if score is None:
            # No number from the scorer: no tag, and not cached, so a later call retries it.
            return None
        tag: dict[str, Any] | None = {
            "label": str(scored.get("label") or "neutral"),
            "score": round(float(score), 3),
            "model": str(scored.get("model") or "unknown"),
        }
    except Exception:
        # A failing scorer is not pinned for the note's lifetime: the next list call retries it.
        return None
    if len(_SENTIMENT_CACHE) > 2000:
        _SENTIMENT_CACHE.clear()
    _SENTIMENT_CACHE[key] = tag
    return tag


def _public(note: dict[str, Any]) -> dict[str, Any]:
    body = note.get("body") or ""
    return {
        **note,
        "symbols": _symbols(note),
        "sentiment_tag": auto_sentiment_tag(note),
        "body_mentions": body_mentions(body),
        "body_chars": len(body),
        "preview": " ".join(body.split())[:180],
    }


def _normalize_fields(params: dict[str, Any], existing: dict[str, Any] | None) -> tuple[dict[str, Any], list[str]]:
    warnings: list[str] = []
    base = dict(existing or {})
    title = params.get("title", base.get("title", ""))
    title = str(title or "").strip()
    if not title:
        raise ValueError("a note needs a title")
    if len(title) > MAX_TITLE_CHARS:
        raise ValueError(f"title is longer than {MAX_TITLE_CHARS} characters")
    body = params.get("body", base.get("body", ""))
    body = "" if body is None else str(body)
    if len(body) > MAX_BODY_CHARS:
        raise ValueError(f"body is longer than {MAX_BODY_CHARS:,} characters")
    category = str(params.get("category", base.get("category", DEFAULT_CATEGORY)) or "").strip()
    category = category[:MAX_CATEGORY_CHARS] or DEFAULT_CATEGORY
    priority = str(params.get("priority", base.get("priority", "normal")) or "normal").strip().lower()
    if priority not in PRIORITIES:
        warnings.append(f"priority {priority!r} is not one of {', '.join(PRIORITIES)}; using normal.")
        priority = "normal"
    sentiment = str(params.get("sentiment", base.get("sentiment", "")) or "").strip().lower()
    if sentiment and sentiment not in SENTIMENTS:
        warnings.append(f"sentiment {sentiment!r} is not one of {', '.join(SENTIMENTS)}; cleared.")
        sentiment = ""
    tags_raw = params.get("tags", base.get("tags", []))
    tags, tag_warnings = _normalize_tags(tags_raw)
    tickers_raw = params.get("tickers", base.get("tickers", []))
    tickers, ticker_warnings = _normalize_tickers(tickers_raw)
    warnings.extend(tag_warnings)
    warnings.extend(ticker_warnings)
    fields = {
        "title": title,
        "body": body,
        "category": category,
        "priority": priority,
        "sentiment": sentiment,
        "tags": tags,
        "tickers": tickers,
    }
    return fields, warnings


def _truthy(value: Any) -> bool | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("1", "true", "yes", "on")


def _input_error(code: str, reason: str, action: str) -> FunctionResult:
    return FunctionResult(
        code=code,
        instrument=None,
        data={"status": "input_error", "reason": reason, "rows": [], "next_actions": [action]},
        warnings=[reason],
    )


def _markdown_for(note: dict[str, Any]) -> str:
    meta = [
        f"Category: {note.get('category')}",
        f"Priority: {note.get('priority')}",
        f"Sentiment: {note.get('sentiment') or 'not set'}",
        f"Tags: {', '.join(note.get('tags') or []) or 'none'}",
        f"Tickers: {', '.join(_symbols(note)) or 'none'}",
        f"Updated: {note.get('updated_at')}",
    ]
    return f"# {note.get('title')}\n\n" + "  \n".join(meta) + "\n\n" + (note.get("body") or "").rstrip() + "\n"


def _slug(text: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-").lower()
    return cleaned[:60] or "note"


@FunctionRegistry.register
class NOTEFunction(BaseFunction):
    """NOTE — local Markdown notes: list, get, save, delete, flag and export to the file store."""

    code = "NOTE"
    name = "Notes"
    category = "misc"
    description = "Local Markdown notes with categories, tags, tickers, favourites, archive and .md export."

    _ACTIONS = ("list", "get", "save", "delete", "flag", "export", "digest", "pull")

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "").strip().lower()
        # A local store on this machine, never a market feed.
        if action == "digest":
            # The LLM call runs outside the store lock so saves are not blocked by it.
            return mark_local(await self._digest(params))
        if action == "pull":
            # Reads the meeting-notes sources (local Granola database; Notion only with a token) outside the store lock.
            return mark_local(await self._pull(params))
        return mark_local(await self._run(instrument, **params))

    async def _pull(self, params: dict[str, Any]) -> FunctionResult:
        source = str(params.get("source") or "all").strip().lower()
        if source not in PULL_SOURCES:
            return _input_error(self.code, f"source must be one of {', '.join(PULL_SOURCES)}", "Choose a source and pull again.")
        try:
            limit = int(params.get("limit") or PULL_DEFAULT_LIMIT)
        except (TypeError, ValueError):
            return _input_error(self.code, "limit must be a whole number", "Use a limit between 1 and 100.")
        limit = min(PULL_MAX_LIMIT, max(1, limit))

        sources: dict[str, dict[str, Any]] = {}
        meetings: list[dict[str, Any]] = []
        if source in ("all", "granola"):
            granola = await asyncio.to_thread(GranolaAdapter().read_meetings, limit)
            sources["granola"] = {"status": granola["status"], "reason": granola.get("reason"), "found": len(granola["rows"]), "table": granola.get("table")}
            meetings.extend({**to_meeting_note(row), "source": "granola"} for row in granola["rows"])
        if source in ("all", "notion"):
            notion = await _fetch_notion(limit)
            sources["notion"] = {"status": notion["status"], "reason": notion.get("reason"), "found": len(notion["rows"])}
            meetings.extend({**row, "source": "notion"} for row in notion["rows"])

        now = _now_iso()
        imported = updated = 0
        with _STORE_LOCK:
            notes, load_warning = _load_notes()
            if load_warning:
                return _input_error(
                    self.code,
                    "notes.json is unreadable, so the pull was refused to avoid overwriting it.",
                    f"Inspect or restore {_store()}, then retry.",
                )
            for meeting in meetings:
                title = (meeting.get("title") or "").strip()[:MAX_TITLE_CHARS] or "Untitled meeting"
                body = (meeting.get("body") or "")[:MAX_BODY_CHARS]
                existing = next(
                    (n for n in notes if n.get("source") == meeting["source"] and n.get("source_ref") == meeting["source_ref"]),
                    None,
                )
                if existing is None:
                    notes.append({
                        "id": uuid.uuid4().hex[:12],
                        "title": title,
                        "body": body,
                        "category": PULL_CATEGORY,
                        "priority": "normal",
                        "sentiment": "",
                        "tags": [meeting["source"]],
                        "tickers": [],
                        "favourite": False,
                        "archived": False,
                        "created_at": meeting.get("created_at") or now,
                        "updated_at": now,
                        "source": meeting["source"],
                        "source_ref": meeting["source_ref"],
                        "source_updated_at": meeting.get("updated_at"),
                    })
                    imported += 1
                elif existing.get("title") != title or existing.get("body") != body:
                    # The source changed: its text replaces the title and body. Tags, tickers and sentiment are kept.
                    existing.update({"title": title, "body": body, "updated_at": now, "source_updated_at": meeting.get("updated_at")})
                    updated += 1
            if imported or updated:
                try:
                    _save_notes(notes)
                except OSError as exc:
                    reason = f"notes operation failed: {exc.strerror or exc}"
                    return FunctionResult(
                        code=self.code,
                        instrument=None,
                        data={"status": "write_error", "reason": reason, "rows": [], "next_actions": ["Check that the app data folder is writable, then retry."]},
                        warnings=[reason],
                    )

        found = sum(s["found"] for s in sources.values())
        statuses = [s["status"] for s in sources.values()]
        reasons = [s["reason"] for s in sources.values() if s.get("reason")]
        if all(s == "not_configured" for s in statuses):
            status = "not_configured"
        elif found or imported or updated:
            status = "ok"
        else:
            status = next((s for s in statuses if s not in ("ok", "empty", "not_configured")), "empty")
        read_sources = [f"{name}_local_db" if name == "granola" else "notion_api" for name, s in sources.items() if s["status"] != "not_configured"]
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "action": "pull",
                "imported": imported,
                "updated": updated,
                "found": found,
                "sources": sources,
                # Every source's reason is kept, so a failing source is not hidden behind an ok status.
                "reason": " ".join(reasons) or None,
                "label": "Imported from the source with its name on each note. Pulled notes are copies; the source is not changed.",
                "as_of": now,
                "next_actions": [] if status == "ok" else [
                    "Set GRANOLA_DB_PATH or check the Granola install, or set NOTION_API_TOKEN for Notion, then pull again."
                ],
            },
            sources=["local_notes_store", *read_sources],
            warnings=reasons,
        )

    async def _digest(self, params: dict[str, Any]) -> FunctionResult:
        notes, load_warning = _load_notes()
        if load_warning:
            return _input_error(
                self.code,
                "notes.json is unreadable, so no digest was built.",
                f"Inspect or restore {_store()}, then retry.",
            )
        raw_ids = params.get("ids")
        if isinstance(raw_ids, str):
            ids = [p.strip() for p in raw_ids.split(",") if p.strip()]
        elif isinstance(raw_ids, (list, tuple)):
            ids = [str(p).strip() for p in raw_ids if str(p).strip()]
        else:
            ids = []
        if not ids:
            return _input_error(
                self.code,
                "digest needs at least one note id in ids.",
                "Select one or more notes, then ask for a digest.",
            )
        if len(ids) > DIGEST_MAX_NOTES:
            return _input_error(
                self.code,
                f"digest takes at most {DIGEST_MAX_NOTES} notes.",
                "Select fewer notes.",
            )
        by_id = {n.get("id"): n for n in notes}
        chosen = [by_id[i] for i in ids if i in by_id]
        missing = [i for i in ids if i not in by_id]
        if not chosen:
            return _input_error(
                self.code,
                "none of the selected notes exist any more.",
                "Refresh the list and select again.",
            )
        from showme.engine.agents.llm_router import LLMRequest, LLMRouter

        parts = []
        for idx, n in enumerate(chosen):
            title = n.get("title")
            note_id = n.get("id")
            body = (n.get("body") or "")[:DIGEST_NOTE_CHARS]
            parts.append("### [" + str(idx + 1) + "] " + str(title) + " (id " + str(note_id) + ")\n" + body)
        context = "\n\n".join(parts)
        request = LLMRequest(
            role="summarize",
            system=(
                "You summarise the user's own research notes. Write a short Markdown digest with the "
                "main themes, open questions and any tickers mentioned. Cite the note number in brackets, "
                "for example [2], after every claim. Do not add facts that are not in the notes."
            ),
            user=context,
            max_tokens=700,
            temperature=0.2,
        )
        cited = [{"id": n.get("id"), "title": n.get("title")} for n in chosen]
        try:
            result = await asyncio.wait_for(LLMRouter().complete(request), timeout=DIGEST_TIMEOUT_S)
        except asyncio.TimeoutError:
            return FunctionResult(
                code=self.code,
                instrument=None,
                sources=["local_notes_store"],
                data={"status": "llm_error", "reason": "The digest did not finish in time.",
                      "notes": cited, "as_of": _now_iso()},
                warnings=["digest timed out"],
            )
        if result.model == "none" or (result.error and "no LLM provider configured" in result.error):
            return FunctionResult(
                code=self.code,
                instrument=None,
                sources=["local_notes_store"],
                data={
                    "status": "not_configured",
                    "reason": "No LLM key is configured, so no AI digest was built. Add a key in Preferences to enable it.",
                    "notes": cited,
                    "as_of": _now_iso(),
                    "next_actions": ["Add an LLM key in Preferences, then ask for the digest again."],
                },
                warnings=["no LLM provider configured"],
            )
        if result.error or not result.text:
            return FunctionResult(
                code=self.code,
                instrument=None,
                sources=["local_notes_store"],
                data={"status": "llm_error", "reason": result.error or "The model returned no text.",
                      "notes": cited, "as_of": _now_iso()},
                warnings=[result.error or "empty model response"],
            )
        return FunctionResult(
            code=self.code,
            instrument=None,
            sources=["local_notes_store", f"llm:{result.model}"],
            data={
                "status": "ok",
                "digest": result.text,
                "model": result.model,
                "notes": cited,
                "missing_ids": missing,
                "label": "Model-generated digest of the notes listed. Check each claim against its note.",
                "as_of": _now_iso(),
            },
            warnings=[],
        )

    async def _run(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "list").strip().lower()
        if action not in self._ACTIONS:
            return _input_error(self.code, f"unknown NOTE action {action!r}", "Use one of: " + ", ".join(self._ACTIONS) + ".")
        with _STORE_LOCK:
            notes, load_warning = _load_notes()
            if load_warning and action != "list" and action != "get":
                return _input_error(
                    self.code,
                    "notes.json is unreadable, so this change was refused to avoid overwriting it.",
                    f"Inspect or restore {_store()}, then retry.",
                )
            try:
                if action == "list":
                    return self._list(params, notes, load_warning)
                if action == "get":
                    return self._get(params, notes, load_warning)
                if action == "save":
                    return self._save(params, notes)
                if action == "delete":
                    return self._delete(params, notes)
                if action == "flag":
                    return self._flag(params, notes)
                return self._export(params, notes)
            except ValueError as exc:
                return _input_error(self.code, str(exc), "Correct the input and retry.")
            except OSError as exc:
                reason = f"notes operation failed: {exc.strerror or exc}"
                return FunctionResult(
                    code=self.code,
                    instrument=None,
                    data={"status": "write_error", "reason": reason, "rows": [],
                          "next_actions": ["Check that the app data folder is writable, then retry."]},
                    warnings=[reason],
                )

    # ----------------------------------------------------------- read paths
    def _list(self, params: dict[str, Any], notes: list[dict[str, Any]], load_warning: str | None) -> FunctionResult:
        view = str(params.get("view") or "active").strip().lower()
        if view not in VIEWS:
            raise ValueError(f"view must be one of {', '.join(VIEWS)}")
        sort = str(params.get("sort") or "updated").strip().lower()
        if sort not in SORTS:
            raise ValueError(f"sort must be one of {', '.join(SORTS)}")
        category = str(params.get("category") or "all").strip()
        query = str(params.get("q") or "").strip().lower()

        active = [n for n in notes if not n.get("archived")]
        archived = [n for n in notes if n.get("archived")]
        favourites = [n for n in active if n.get("favourite")]
        category_counts: dict[str, int] = {}
        for note in active:
            name = note.get("category") or DEFAULT_CATEGORY
            category_counts[name] = category_counts.get(name, 0) + 1

        pool = {"active": active, "favourites": favourites, "archived": archived, "all": notes}[view]
        rows = []
        for note in pool:
            if category.lower() not in ("", "all") and (note.get("category") or DEFAULT_CATEGORY) != category:
                continue
            if query:
                haystack = " ".join([
                    str(note.get("title") or ""),
                    str(note.get("body") or ""),
                    " ".join(note.get("tags") or []),
                    " ".join(_symbols(note)),
                    str(note.get("category") or ""),
                ]).lower()
                if query not in haystack:
                    continue
            rows.append(_public(note))

        if sort == "title":
            rows.sort(key=lambda n: str(n.get("title") or "").lower())
        elif sort == "priority":
            rows.sort(key=lambda n: (_PRIORITY_RANK.get(n.get("priority"), 1), -_ts(n.get("updated_at"))))
        else:
            rows.sort(key=lambda n: _ts(n.get("updated_at")), reverse=True)

        as_of = max((n.get("updated_at") or "" for n in notes), default="") or _now_iso()
        warnings = [load_warning] if load_warning else []
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                # An unreadable store is not an empty one: say so instead of "No notes yet".
                "status": "unreadable" if load_warning else ("ok" if notes else "empty"),
                "rows": rows,
                "count": len(rows),
                "totals": {
                    "total": len(notes),
                    "active": len(active),
                    "favourites": len(favourites),
                    "archived": len(archived),
                },
                "categories": [
                    {"name": name, "count": count}
                    for name, count in sorted(category_counts.items(), key=lambda kv: kv[0].lower())
                ],
                "priorities": list(PRIORITIES),
                "sentiments": list(SENTIMENTS),
                "view": view,
                "sort": sort,
                "as_of": as_of,
                "source": "local notes store (notes.json in the app data folder)",
                "cards": [
                    {"label": "Notes", "value": len(active)},
                    {"label": "Favourites", "value": len(favourites)},
                    {"label": "Archived", "value": len(archived)},
                ],
                "methodology": (
                    "NOTE stores notes on this device only. Symbols come from the tickers field and from "
                    "$TICKER tokens in the body. Each note carries its own updated_at; the list reports the "
                    "latest one as as_of. No provider data is used."
                ),
                "field_dictionary": {
                    "symbols": "Explicit tickers plus $TICKER tokens found in the body.",
                    "updated_at": "UTC time of the last save of this note.",
                    "priority": "low, normal or high. Sort order only; it does not change data.",
                    "sentiment": "Your own view of the note's subject. Not a market signal.",
                },
                "next_actions": ["Create a note, or select one to edit it."],
            },
            sources=["local_notes_store"],
            warnings=warnings,
        )

    def _get(self, params: dict[str, Any], notes: list[dict[str, Any]], load_warning: str | None) -> FunctionResult:
        note_id = str(params.get("id") or "").strip()
        note = next((n for n in notes if n.get("id") == note_id), None)
        if note is None:
            return _input_error(self.code, f"no note with id {note_id!r}", "Refresh the list and pick a note.")
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "ok", "note": _public(note), "as_of": note.get("updated_at")},
            sources=["local_notes_store"],
            warnings=[load_warning] if load_warning else [],
        )

    # ---------------------------------------------------------- write paths
    def _save(self, params: dict[str, Any], notes: list[dict[str, Any]]) -> FunctionResult:
        note_id = str(params.get("id") or "").strip()
        existing = next((n for n in notes if n.get("id") == note_id), None) if note_id else None
        if note_id and existing is None:
            return _input_error(self.code, f"no note with id {note_id!r}; it may have been deleted.",
                                "Refresh the list, then save again as a new note.")
        fields, warnings = _normalize_fields(params, existing)
        now = _now_iso()
        if existing is None:
            note = {
                "id": uuid.uuid4().hex[:12],
                **fields,
                "favourite": bool(_truthy(params.get("favourite")) or False),
                "archived": False,
                "created_at": now,
                "updated_at": now,
            }
            notes.append(note)
            created = True
        else:
            existing.update(fields)
            existing["updated_at"] = now
            note = existing
            created = False
        _save_notes(notes)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "saved", "created": created, "note": _public(note), "as_of": now},
            sources=["local_notes_store"],
            warnings=warnings,
        )

    def _delete(self, params: dict[str, Any], notes: list[dict[str, Any]]) -> FunctionResult:
        note_id = str(params.get("id") or "").strip()
        remaining = [n for n in notes if n.get("id") != note_id]
        if len(remaining) == len(notes):
            return _input_error(self.code, f"no note with id {note_id!r}", "Refresh the list.")
        _save_notes(remaining)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "deleted", "id": note_id, "as_of": _now_iso()},
            sources=["local_notes_store"],
        )

    def _flag(self, params: dict[str, Any], notes: list[dict[str, Any]]) -> FunctionResult:
        note_id = str(params.get("id") or "").strip()
        note = next((n for n in notes if n.get("id") == note_id), None)
        if note is None:
            return _input_error(self.code, f"no note with id {note_id!r}", "Refresh the list.")
        favourite = _truthy(params.get("favourite"))
        archived = _truthy(params.get("archived"))
        if favourite is None and archived is None:
            raise ValueError("flag needs favourite or archived (true or false)")
        if favourite is not None:
            note["favourite"] = favourite
        if archived is not None:
            note["archived"] = archived
        note["updated_at"] = _now_iso()
        _save_notes(notes)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "flagged", "note": _public(note), "as_of": note["updated_at"]},
            sources=["local_notes_store"],
        )

    def _export(self, params: dict[str, Any], notes: list[dict[str, Any]]) -> FunctionResult:
        note_id = str(params.get("id") or "").strip()
        note = next((n for n in notes if n.get("id") == note_id), None)
        if note is None:
            return _input_error(self.code, f"no note with id {note_id!r}", "Refresh the list.")
        name = f"{_slug(note.get('title') or 'note')}-{note_id[:6]}.md"
        row = write_managed_file(name, _markdown_for(note).encode("utf-8"), source="NOTE", overwrite=True)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={"status": "exported", "file": row, "format": "markdown", "as_of": _now_iso()},
            sources=["managed_file_store"],
            warnings=[],
        )


def _ts(value: Any) -> float:
    try:
        return datetime.fromisoformat(str(value)).timestamp()
    except (TypeError, ValueError):
        return 0.0


def _rich_text(parts: Any) -> str:
    if not isinstance(parts, list):
        return ""
    return "".join(str(part.get("plain_text") or "") for part in parts if isinstance(part, dict)).strip()


def _notion_title(page: dict[str, Any]) -> str:
    for prop in (page.get("properties") or {}).values():
        if isinstance(prop, dict) and prop.get("type") == "title":
            return _rich_text(prop.get("title"))
    return ""


def _notion_block_text(block: dict[str, Any]) -> str:
    kind = block.get("type")
    if kind not in _NOTION_TEXT_BLOCKS:
        return ""
    payload = block.get(kind) or {}
    return _rich_text(payload.get("rich_text")) if isinstance(payload, dict) else ""


async def _fetch_notion(limit: int) -> dict[str, Any]:
    """Meeting-notes pages from Notion. Keyless local mode is unavailable here, so this needs the token.

    Only pages whose title mentions "meeting" or "note" are taken; each page's text is its first
    text blocks. Without a token nothing is requested from the network.
    """
    adapter = NotionAdapter()
    if not adapter.api_key:
        return {
            "status": "not_configured",
            "reason": "No Notion token is set (NOTION_API_TOKEN), so Notion was not read.",
            "rows": [],
        }
    try:
        pages = await adapter.search("", page_size=min(100, max(limit, NOTION_MAX_PAGES)))
        rows: list[dict[str, Any]] = []
        for page in pages:
            if not isinstance(page, dict) or page.get("object") != "page":
                continue
            title = _notion_title(page)
            lowered = title.lower()
            if not title or ("meeting" not in lowered and "note" not in lowered):
                continue
            blocks = await adapter.page_blocks(str(page.get("id")), page_size=NOTION_BLOCKS_PER_PAGE)
            body = "\n".join(text for text in (_notion_block_text(b) for b in blocks if isinstance(b, dict)) if text)
            rows.append({
                "source_ref": str(page.get("id")),
                "title": title,
                "body": body,
                "created_at": page.get("created_time"),
                "updated_at": page.get("last_edited_time"),
            })
            if len(rows) >= min(limit, NOTION_MAX_PAGES):
                break
    except Exception as exc:  # network or auth failure: report it, never as an empty list
        return {
            "status": "unreachable",
            "reason": f"Notion did not answer ({type(exc).__name__}), so Notion pages were not imported.",
            "rows": [],
        }
    return {"status": "ok" if rows else "empty", "reason": None if rows else "No Notion page titled as a meeting or note was found.", "rows": rows}


__all__ = ["NOTEFunction", "body_mentions"]
