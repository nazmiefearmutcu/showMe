"""Agent studio: user-authored agents, memory entries and scheduled queries.

Agents, schedules and runs are stored locally in ``$SHOWME_HOME/agents/studio.json``;
memory entries live in the conversation store's ``memory`` table (SQLite FTS5 retrieval)
(no account, no login). A schedule runs on an interval or on a five-field cron
expression; the backend scheduler (``showme.agents.scheduler``) runs due
schedules while the app is open, whether or not the Agents pane is visible. Writes are atomic (tmp file + ``os.replace``) and
guarded by a lock so the UI timer and route handlers cannot interleave.

Honesty rules enforced here:
  * an agent may only reference READ-ONLY function codes (trade and write
    categories are refused at validation time, not just hidden in the UI);
  * a test run reports every function outcome, including failures, and never
    invents a value: a function that did not answer is ``status: "error"``;
  * memory entries are only injected into a run when the user enabled them,
    and the run reports exactly which entries were injected.
"""
from __future__ import annotations

import json
import os
import re
import threading
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from showme.assistant.conversations import ConversationStore, default_store, memory_terms

from .cron import CronError, next_run_after, parse_cron

MAX_NAME_CHARS = 80
MAX_INSTRUCTIONS_CHARS = 4000
MAX_FUNCTIONS = 12
MAX_MEMORY_ENTRIES = 500
MAX_MEMORY_TEXT_CHARS = 500
MAX_RUNS_KEPT = 200
MAX_WORKFLOWS = 100
MAX_WORKFLOW_CHARS = 2_000
# Placeholders a workflow template may use. Filled per holding from the portfolio.
WORKFLOW_PLACEHOLDERS = ("TICKER", "WEIGHT", "PORTFOLIO")
_PLACEHOLDER_RE = re.compile(r"\{([A-Z][A-Z0-9_]{1,19})\}")
MIN_SCHEDULE_MINUTES = 5
MAX_SCHEDULE_MINUTES = 7 * 24 * 60
MEMORY_TYPES = ("preference", "fact", "note")
# Where an entry came from: typed by the user (default), saved from an ASK answer, or noted from an agent run.
MEMORY_SOURCES = ("manual", "ask", "agent_run")
MODELS = ("none", "claude-haiku", "gpt-4o-mini")
# parallel: every member runs at once and keeps its own trace.
# leader: a leader model delegates to members and synthesises (deterministic fallback without a key).
TEAM_MODES = ("parallel", "leader")
TEAM_LLM_PROFILES = ("fast", "deep")
MAX_TEAM_MEMBERS = 8
MAX_TEAMS_IMPORT = 20
# Categories whose functions can change state or move money. Agents may
# only call functions in the remaining, read-only categories.
READ_ONLY_CATEGORIES = frozenset(
    {"equity", "bond", "fx", "commodity", "macro", "news", "derivative", "calendar", "comm"}
)
# Codes that write state even inside an otherwise read-only category:
# ALRT (alert rules), PEOP (local contact directory: upsert/delete), TSAR (news archive: upsert/delete).
WRITE_CODES = frozenset({"ALRT", "PEOP", "TSAR"})
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CODE_RE = re.compile(r"^[A-Z0-9]{1,12}$")


class StudioError(ValueError):
    """Validation failure with a message that is safe to show the user."""


class NotFound(KeyError):
    """Requested studio record does not exist."""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _new_id() -> str:
    return uuid.uuid4().hex


def _check_id(value: str) -> str:
    if not isinstance(value, str) or not _ID_RE.fullmatch(value):
        raise StudioError("invalid id")
    return value


def is_read_only_code(code: str) -> bool:
    """True when the registered function is in a read-only category."""
    from showme.engine.core.base_function import FunctionRegistry

    cls = FunctionRegistry.get(code)
    if cls is None:
        return False
    if code.upper() in WRITE_CODES:
        return False
    return getattr(cls, "category", "") in READ_ONLY_CATEGORIES


def validate_function_codes(raw: Any) -> list[str]:
    """Normalise and validate an agent's allowed function codes."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise StudioError("functions must be a list of function codes")
    if len(raw) > MAX_FUNCTIONS:
        raise StudioError(f"an agent may use at most {MAX_FUNCTIONS} functions")
    from showme.engine.core.base_function import FunctionRegistry

    out: list[str] = []
    for item in raw:
        code = str(item or "").strip().upper()
        if not _CODE_RE.fullmatch(code):
            raise StudioError(f"invalid function code: {item!r}")
        if code in out:
            continue
        if FunctionRegistry.get(code) is None:
            raise StudioError(f"unknown function code: {code}")
        if not is_read_only_code(code):
            raise StudioError(
                f"{code} is not allowed for agents: only read-only functions can be used"
            )
        out.append(code)
    return out


def validate_agent(payload: Any) -> dict[str, Any]:
    """Validate an agent definition and return its normalised form."""
    if not isinstance(payload, dict):
        raise StudioError("agent must be a JSON object")
    name = str(payload.get("name") or "").strip()
    if not name:
        raise StudioError("name is required")
    if len(name) > MAX_NAME_CHARS:
        raise StudioError(f"name must be at most {MAX_NAME_CHARS} characters")
    instructions = str(payload.get("instructions") or "").strip()
    if len(instructions) > MAX_INSTRUCTIONS_CHARS:
        raise StudioError(f"instructions must be at most {MAX_INSTRUCTIONS_CHARS} characters")
    model = str(payload.get("model") or "none").strip()
    if model not in MODELS:
        raise StudioError(f"model must be one of: {', '.join(MODELS)}")
    description = str(payload.get("description") or "").strip()[:300]
    return {
        "name": name,
        "description": description,
        "instructions": instructions,
        "functions": validate_function_codes(payload.get("functions")),
        "model": model,
    }


def validate_team(payload: Any) -> dict[str, Any]:
    """Validate a team definition (members are checked against the store on save)."""
    if not isinstance(payload, dict):
        raise StudioError("team must be a JSON object")
    name = str(payload.get("name") or "").strip()
    if not name:
        raise StudioError("name is required")
    if len(name) > MAX_NAME_CHARS:
        raise StudioError(f"name must be at most {MAX_NAME_CHARS} characters")
    mode = str(payload.get("mode") or "parallel").strip().lower()
    if mode not in TEAM_MODES:
        raise StudioError(f"mode must be one of: {', '.join(TEAM_MODES)}")
    raw_members = payload.get("members")
    if not isinstance(raw_members, list) or not raw_members:
        raise StudioError("a team needs at least one member agent")
    members: list[str] = []
    for item in raw_members:
        agent_id = str(item or "").strip()
        _check_id(agent_id)
        if agent_id not in members:
            members.append(agent_id)
    if len(members) > MAX_TEAM_MEMBERS:
        raise StudioError(f"a team may have at most {MAX_TEAM_MEMBERS} members")
    leader_raw = payload.get("leader_id")
    leader = str(leader_raw).strip() if leader_raw not in (None, "") else None
    if leader is not None:
        _check_id(leader)
        if leader not in members:
            raise StudioError("the leader must be one of the team's members")
    if mode == "leader" and leader is None:
        leader = members[0]
    if mode == "parallel":
        leader = None
    profile = str(payload.get("llm_profile") or "fast").strip().lower()
    if profile not in TEAM_LLM_PROFILES:
        raise StudioError(f"llm_profile must be one of: {', '.join(TEAM_LLM_PROFILES)}")
    return {
        "name": name,
        "description": str(payload.get("description") or "").strip()[:300],
        "mode": mode,
        "members": members,
        "leader_id": leader,
        "llm_profile": profile,
    }


MAX_MEMORY_INJECTED = 8


def template_placeholders(text: str) -> list[str]:
    """Placeholder names written as ``{NAME}`` in ``text``, in first-use order."""
    seen: list[str] = []
    for match in _PLACEHOLDER_RE.finditer(text or ""):
        if match.group(1) not in seen:
            seen.append(match.group(1))
    return seen


def fill_template(text: str, values: dict[str, str | None]) -> tuple[str, list[str]]:
    """Replace known placeholders with their values.

    Returns the filled text and the placeholder names that stayed unfilled
    (unknown name, or no value for it). Unfilled placeholders stay in the text
    so the caller can refuse the run instead of sending a half-written query.
    """
    unfilled: list[str] = []

    def replace(match: re.Match[str]) -> str:
        name = match.group(1)
        value = values.get(name)
        if name not in WORKFLOW_PLACEHOLDERS or value is None or str(value) == "":
            if name not in unfilled:
                unfilled.append(name)
            return match.group(0)
        return str(value)

    return _PLACEHOLDER_RE.sub(replace, text or ""), unfilled


def validate_workflow(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise StudioError("workflow must be a JSON object")
    name = str(payload.get("name") or "").strip()
    if not name:
        raise StudioError("workflow name is required")
    if len(name) > MAX_NAME_CHARS:
        raise StudioError(f"workflow name must be at most {MAX_NAME_CHARS} characters")
    text = str(payload.get("text") or "").strip()
    if not text:
        raise StudioError("workflow text is required")
    if len(text) > MAX_WORKFLOW_CHARS:
        raise StudioError(f"workflow text must be at most {MAX_WORKFLOW_CHARS} characters")
    unknown = [p for p in template_placeholders(text) if p not in WORKFLOW_PLACEHOLDERS]
    if unknown:
        allowed = ", ".join("{" + p + "}" for p in WORKFLOW_PLACEHOLDERS)
        raise StudioError(f"unknown placeholder {{{unknown[0]}}}: use {allowed}")
    return {"name": name, "text": text}


def _tokens(text: str) -> set[str]:
    return memory_terms(text)


def rank_memory(entries: list[dict[str, Any]], query: str | None) -> list[dict[str, Any]]:
    """Order memory by word overlap with ``query`` (most relevant first).

    Ties keep the stored order. Each returned row gets a ``score`` (shared
    words) so the UI can show why an entry was picked. No embeddings, no model.
    """
    wanted = _tokens(query or "")
    ranked = []
    for index, entry in enumerate(entries):
        score = len(wanted & _tokens(str(entry.get("text", "")))) if wanted else 0
        ranked.append((-score, index, {**entry, "score": score}))
    ranked.sort(key=lambda item: (item[0], item[1]))
    return [row for _, _, row in ranked]


def _parse_stamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def next_due_at(row: dict[str, Any], now: datetime) -> datetime | None:
    """When an enabled schedule is next due, or None when disabled or invalid.

    Interval schedules without a run are due at once (the first tick). Cron
    schedules wait for their next matching minute after the last run, or
    after creation when they have not run yet.
    """
    if not row.get("enabled"):
        return None
    last = _parse_stamp(row.get("last_run_at"))
    if row.get("cron"):
        # A stored cron that is invalid or never matches must not break listing
        # or the scheduler tick for every other schedule: it simply has no next run.
        try:
            spec = parse_cron(str(row["cron"]))
            base = last or _parse_stamp(row.get("created_at")) or now
            return next_run_after(spec, base)
        except CronError:
            return None
    minutes = row.get("interval_minutes")
    if not isinstance(minutes, int) or minutes < 1:
        return None
    if last is None:
        return now
    return last + timedelta(minutes=minutes)


def is_due(row: dict[str, Any], now: datetime) -> bool:
    due = next_due_at(row, now)
    return due is not None and due <= now


class StudioStore:
    """JSON-backed store for agents, memory, schedules and schedule runs."""

    def __init__(self, path: Path, memory_store: ConversationStore | None = None) -> None:
        self._path = path
        self._lock = threading.RLock()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        # Memory lives in the conversation store (memory table + FTS5 index).
        self._memory = memory_store or ConversationStore(path.with_name("assistant_conversations.sqlite"))
        self._migrate_json_memory()

    def _migrate_json_memory(self) -> None:
        """Move memory rows written by the earlier JSON-only build into the memory table, once."""
        with self._lock:
            if not self._path.exists():
                return
            data = self._load()
            legacy = [row for row in data.get("memory", []) if isinstance(row, dict)]
            if not legacy:
                return
            stamp = now_iso()
            for row in legacy:
                entry_id = str(row.get("id") or "")
                text = str(row.get("text") or "").strip()
                if not entry_id or not text or self._memory.memory_get(entry_id) is not None:
                    continue
                mtype = str(row.get("type") or "note").lower()
                source = str(row.get("source") or "manual")
                self._memory.memory_insert(
                    {
                        "id": entry_id,
                        "type": mtype if mtype in MEMORY_TYPES else "note",
                        "source": source if source in MEMORY_SOURCES else "manual",
                        "text": text[:MAX_MEMORY_TEXT_CHARS],
                        "enabled": bool(row.get("enabled", True)),
                        "created_at": str(row.get("created_at") or stamp),
                        "updated_at": str(row.get("updated_at") or stamp),
                    }
                )
            data["memory"] = []
            self._save(data)

    @classmethod
    def fresh(cls) -> "StudioStore":
        from showme.app_paths import app_home

        return cls(app_home() / "agents" / "studio.json", memory_store=default_store())

    # -- persistence -------------------------------------------------------
    def _load(self) -> dict[str, Any]:
        empty: dict[str, Any] = {"agents": {}, "memory": [], "schedules": [], "runs": [], "teams": {}, "workflows": []}
        if not self._path.exists():
            return empty
        try:
            data = json.loads(self._path.read_text(encoding="utf-8") or "{}")
        except (OSError, json.JSONDecodeError):
            return empty
        if not isinstance(data, dict):
            return empty
        for key, default in empty.items():
            if not isinstance(data.get(key), type(default)):
                data[key] = default
        return data

    def _save(self, data: dict[str, Any]) -> None:
        tmp = self._path.with_suffix(".json.tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(data, ensure_ascii=False, indent=2))
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, self._path)

    # -- agents ------------------------------------------------------------
    def list_agents(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = list(self._load()["agents"].values())
        return sorted(rows, key=lambda r: r.get("updated_at", ""), reverse=True)

    def get_agent(self, agent_id: str) -> dict[str, Any]:
        _check_id(agent_id)
        with self._lock:
            row = self._load()["agents"].get(agent_id)
        if row is None:
            raise NotFound(agent_id)
        return row

    def save_agent(self, payload: Any, agent_id: str | None = None) -> dict[str, Any]:
        clean = validate_agent(payload)
        with self._lock:
            data = self._load()
            agents: dict[str, Any] = data["agents"]
            for other in agents.values():
                if other["name"].lower() == clean["name"].lower() and other["id"] != agent_id:
                    raise StudioError(f"an agent named '{clean['name']}' already exists")
            stamp = now_iso()
            if agent_id is None:
                agent_id = _new_id()
                created = stamp
            else:
                _check_id(agent_id)
                if agent_id not in agents:
                    raise NotFound(agent_id)
                created = agents[agent_id].get("created_at", stamp)
            row = {"id": agent_id, **clean, "created_at": created, "updated_at": stamp}
            agents[agent_id] = row
            self._save(data)
        return row

    def delete_agent(self, agent_id: str) -> None:
        _check_id(agent_id)
        with self._lock:
            data = self._load()
            if agent_id not in data["agents"]:
                raise NotFound(agent_id)
            del data["agents"][agent_id]
            data["schedules"] = [s for s in data["schedules"] if s.get("agent_id") != agent_id]
            # A team drops the deleted member; a team left with no member is removed.
            pruned: dict[str, Any] = {}
            for team_id, team in data["teams"].items():
                members = [m for m in team.get("members", []) if m != agent_id]
                if not members:
                    continue
                leader = team.get("leader_id") if team.get("leader_id") != agent_id else members[0]
                pruned[team_id] = {**team, "members": members, "leader_id": leader}
            data["teams"] = pruned
            self._save(data)

    def export_agent(self, agent_id: str) -> dict[str, Any]:
        row = self.get_agent(agent_id)
        return {
            "format": "showme-agent",
            "version": 1,
            "name": row["name"],
            "description": row.get("description", ""),
            "instructions": row["instructions"],
            "functions": list(row["functions"]),
            "model": row["model"],
        }

    def import_agents(self, payload: Any) -> list[dict[str, Any]]:
        """Import one agent or a list of agents; a name clash gets a suffix."""
        items: list[Any]
        if isinstance(payload, dict) and isinstance(payload.get("agents"), list):
            items = payload["agents"]
        elif isinstance(payload, list):
            items = payload
        else:
            items = [payload]
        if not items:
            raise StudioError("nothing to import")
        if len(items) > 50:
            raise StudioError("import at most 50 agents at a time")
        taken = {a["name"].lower() for a in self.list_agents()}
        # Validate every item before saving any, so a bad item never leaves a
        # partial import behind.
        cleaned: list[dict[str, Any]] = []
        for item in items:
            if not isinstance(item, dict):
                raise StudioError("each imported agent must be a JSON object")
            body = dict(item)
            base = str(body.get("name") or "").strip() or "Imported agent"
            name, n = base, 2
            while name.lower() in taken:
                name = f"{base} ({n})"
                n += 1
            body["name"] = name
            taken.add(name.lower())
            cleaned.append(validate_agent(body))
        return [self.save_agent(body) for body in cleaned]

    # -- teams -------------------------------------------------------------
    def list_teams(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = list(self._load()["teams"].values())
        return sorted(rows, key=lambda r: r.get("updated_at", ""), reverse=True)

    def get_team(self, team_id: str) -> dict[str, Any]:
        _check_id(team_id)
        with self._lock:
            row = self._load()["teams"].get(team_id)
        if row is None:
            raise NotFound(team_id)
        return row

    def save_team(self, payload: Any, team_id: str | None = None) -> dict[str, Any]:
        clean = validate_team(payload)
        with self._lock:
            data = self._load()
            agents: dict[str, Any] = data["agents"]
            missing = [m for m in clean["members"] if m not in agents]
            if missing:
                raise StudioError("unknown member agent: " + ", ".join(missing))
            teams: dict[str, Any] = data["teams"]
            for other in teams.values():
                if other["name"].lower() == clean["name"].lower() and other["id"] != team_id:
                    raise StudioError(f"a team named '{clean['name']}' already exists")
            stamp = now_iso()
            if team_id is None:
                team_id = _new_id()
                created = stamp
            else:
                _check_id(team_id)
                if team_id not in teams:
                    raise NotFound(team_id)
                created = teams[team_id].get("created_at", stamp)
            row = {"id": team_id, **clean, "created_at": created, "updated_at": stamp}
            teams[team_id] = row
            self._save(data)
        return row

    def delete_team(self, team_id: str) -> None:
        _check_id(team_id)
        with self._lock:
            data = self._load()
            if team_id not in data["teams"]:
                raise NotFound(team_id)
            del data["teams"][team_id]
            self._save(data)

    def export_team(self, team_id: str) -> dict[str, Any]:
        """A portable team: members and leader by agent name, so it imports into any store."""
        row = self.get_team(team_id)
        agents = self._load()["agents"]
        names = {aid: agents[aid]["name"] for aid in row["members"] if aid in agents}
        return {
            "format": "showme-team",
            "version": 1,
            "name": row["name"],
            "description": row.get("description", ""),
            "mode": row["mode"],
            "llm_profile": row.get("llm_profile", "fast"),
            "members": [names[m] for m in row["members"] if m in names],
            "leader": names.get(row["leader_id"]) if row.get("leader_id") else None,
        }

    def import_teams(self, payload: Any) -> list[dict[str, Any]]:
        """Import one team or a list; members resolve by agent name. All or nothing."""
        items: list[Any]
        if isinstance(payload, dict) and isinstance(payload.get("teams"), list):
            items = payload["teams"]
        elif isinstance(payload, list):
            items = payload
        else:
            items = [payload]
        if not items:
            raise StudioError("nothing to import")
        if len(items) > MAX_TEAMS_IMPORT:
            raise StudioError(f"import at most {MAX_TEAMS_IMPORT} teams at a time")
        with self._lock:
            data = self._load()
            by_name = {a["name"].lower(): a["id"] for a in data["agents"].values()}
            taken = {t["name"].lower() for t in data["teams"].values()}
            stamp = now_iso()
            rows: list[dict[str, Any]] = []
            for item in items:
                if not isinstance(item, dict):
                    raise StudioError("each imported team must be a JSON object")
                member_names = item.get("members")
                if not isinstance(member_names, list):
                    raise StudioError("team members must be a list of agent names")
                ids: list[str] = []
                for member in member_names:
                    agent_id = by_name.get(str(member or "").strip().lower())
                    if agent_id is None:
                        raise StudioError(f"no agent named '{member}' in this store; import the agent first")
                    ids.append(agent_id)
                leader_name = item.get("leader")
                leader_id = by_name.get(str(leader_name).strip().lower()) if leader_name else None
                if leader_id is not None and leader_id not in ids:
                    raise StudioError("the leader must be one of the team's members")
                body = {
                    "name": str(item.get("name") or "").strip() or "Imported team",
                    "description": item.get("description", ""),
                    "mode": item.get("mode", "parallel"),
                    "llm_profile": item.get("llm_profile", "fast"),
                    "members": ids,
                    "leader_id": leader_id,
                }
                clean = validate_team(body)
                base, n = clean["name"], 2
                while clean["name"].lower() in taken:
                    clean["name"] = f"{base} ({n})"
                    n += 1
                taken.add(clean["name"].lower())
                row = {"id": _new_id(), **clean, "created_at": stamp, "updated_at": stamp}
                rows.append(row)
            for row in rows:
                data["teams"][row["id"]] = row
            self._save(data)
        return rows

    # -- memory ------------------------------------------------------------
    def list_memory(self) -> list[dict[str, Any]]:
        with self._lock:
            return self._memory.memory_rows()

    @staticmethod
    def _clean_memory_fields(payload: dict[str, Any], *, partial: bool) -> dict[str, str]:
        """Validated ``type``/``text`` from a payload. A partial update only checks the fields it carries."""
        clean: dict[str, str] = {}
        if not partial or "type" in payload:
            mtype = str(payload.get("type") or "note").strip().lower()
            if mtype not in MEMORY_TYPES:
                raise StudioError(f"memory type must be one of: {', '.join(MEMORY_TYPES)}")
            clean["type"] = mtype
        if not partial or "text" in payload:
            text = str(payload.get("text") or "").strip()
            if not text:
                raise StudioError("memory text is required")
            if len(text) > MAX_MEMORY_TEXT_CHARS:
                raise StudioError(f"memory text must be at most {MAX_MEMORY_TEXT_CHARS} characters")
            clean["text"] = text
        return clean

    def add_memory(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise StudioError("memory entry must be a JSON object")
        clean = self._clean_memory_fields(payload, partial=False)
        source = str(payload.get("source") or "manual").strip().lower()
        if source not in MEMORY_SOURCES:
            raise StudioError(f"memory source must be one of: {', '.join(MEMORY_SOURCES)}")
        with self._lock:
            if self._memory.memory_count() >= MAX_MEMORY_ENTRIES:
                raise StudioError(f"memory is full ({MAX_MEMORY_ENTRIES} entries)")
            stamp = now_iso()
            row = {
                "id": _new_id(),
                **clean,
                "source": source,
                "enabled": bool(payload.get("enabled", True)),
                "created_at": stamp,
                "updated_at": stamp,
            }
            return self._memory.memory_insert(row)

    def update_memory(self, entry_id: str, payload: Any) -> dict[str, Any]:
        """Edit an entry's type and/or text in place. The source and creation time never change."""
        _check_id(entry_id)
        if not isinstance(payload, dict):
            raise StudioError("memory entry must be a JSON object")
        clean = self._clean_memory_fields(payload, partial=True)
        if not clean:
            raise StudioError("nothing to change: send type and/or text")
        with self._lock:
            row = self._memory.memory_update(entry_id, {**clean, "updated_at": now_iso()})
        if row is None:
            raise NotFound(entry_id)
        return row

    def delete_memory(self, entry_id: str) -> None:
        _check_id(entry_id)
        with self._lock:
            if not self._memory.memory_delete(entry_id):
                raise NotFound(entry_id)

    def set_memory_enabled(self, entry_id: str, enabled: bool) -> dict[str, Any]:
        _check_id(entry_id)
        with self._lock:
            row = self._memory.memory_update(entry_id, {"enabled": bool(enabled), "updated_at": now_iso()})
        if row is None:
            raise NotFound(entry_id)
        return row

    def clear_memory(self) -> int:
        with self._lock:
            return self._memory.memory_clear()

    # -- workflows ---------------------------------------------------------
    def list_workflows(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = list(self._load()["workflows"])
        return sorted(rows, key=lambda r: r.get("updated_at", ""), reverse=True)

    def get_workflow(self, workflow_id: str) -> dict[str, Any]:
        _check_id(workflow_id)
        with self._lock:
            for row in self._load()["workflows"]:
                if row["id"] == workflow_id:
                    return row
        raise NotFound(workflow_id)

    def save_workflow(self, payload: Any, workflow_id: str | None = None) -> dict[str, Any]:
        clean = validate_workflow(payload)
        with self._lock:
            data = self._load()
            rows: list[dict[str, Any]] = data["workflows"]
            stamp = now_iso()
            if workflow_id is None:
                if len(rows) >= MAX_WORKFLOWS:
                    raise StudioError(f"workflow library is full ({MAX_WORKFLOWS} workflows)")
                row = {"id": _new_id(), **clean, "created_at": stamp, "updated_at": stamp}
                rows.append(row)
            else:
                _check_id(workflow_id)
                row = next((r for r in rows if r["id"] == workflow_id), None)
                if row is None:
                    raise NotFound(workflow_id)
                row.update(clean)
                row["updated_at"] = stamp
            self._save(data)
        return row

    def delete_workflow(self, workflow_id: str) -> None:
        _check_id(workflow_id)
        with self._lock:
            data = self._load()
            before = len(data["workflows"])
            data["workflows"] = [w for w in data["workflows"] if w["id"] != workflow_id]
            if len(data["workflows"]) == before:
                raise NotFound(workflow_id)
            self._save(data)

    # -- schedules ---------------------------------------------------------
    def list_schedules(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = list(self._load()["schedules"])
        return [self._with_next_run(row) for row in rows]

    @staticmethod
    def _with_next_run(row: dict[str, Any]) -> dict[str, Any]:
        due = next_due_at(row, datetime.now(timezone.utc))
        return {**row, "next_run_at": due.isoformat(timespec="seconds") if due else None}

    def due_schedules(self, now: datetime | None = None) -> list[dict[str, Any]]:
        moment = now or datetime.now(timezone.utc)
        return [row for row in self.list_schedules() if is_due(row, moment)]

    def _ranked_memory(self, query: str | None, *, enabled_only: bool) -> list[dict[str, Any]]:
        """Memory rows ranked by word overlap. The FTS5 index picks the candidates first, so only
        entries sharing a word with the query are scored; the rest follow in stored order with score 0."""
        rows = self._memory.memory_rows(enabled_only=enabled_only)
        if not _tokens(query or ""):
            return rank_memory(rows, query)
        candidates = self._memory.memory_candidate_ids(query or "", enabled_only=enabled_only)
        if candidates is None:
            return rank_memory(rows, query)
        hits = [row for row in rows if row["id"] in candidates]
        misses = [{**row, "score": 0} for row in rows if row["id"] not in candidates]
        return rank_memory(hits, query) + misses

    def search_memory(self, query: str | None) -> list[dict[str, Any]]:
        """All memory entries, most relevant to ``query`` first."""
        return self._ranked_memory(query, enabled_only=False)

    def injected_memory(self, query: str | None, limit: int = MAX_MEMORY_INJECTED) -> list[dict[str, Any]]:
        """Enabled entries a run may use: the ``limit`` most relevant to ``query``.

        When the query has words, only entries sharing a word with it are injected, so an
        unrelated private note never reaches a prompt just because a slot is free.
        """
        ranked = self._ranked_memory(query, enabled_only=True)
        if _tokens(query or ""):
            ranked = [row for row in ranked if row.get("score", 0) > 0]
        return ranked[:limit]

    def set_schedule_conversation(self, schedule_id: str, conversation_id: str | None) -> None:
        """Remember the saved conversation that holds this schedule's run history."""
        with self._lock:
            data = self._load()
            for row in data["schedules"]:
                if row["id"] == schedule_id:
                    row["conversation_id"] = conversation_id
                    self._save(data)
                    return
        raise NotFound(schedule_id)

    def set_schedule_notify(self, schedule_id: str, notify: bool) -> dict[str, Any]:
        _check_id(schedule_id)
        with self._lock:
            data = self._load()
            for row in data["schedules"]:
                if row["id"] == schedule_id:
                    row["notify_on_done"] = bool(notify)
                    self._save(data)
                    return row
        raise NotFound(schedule_id)

    def save_schedule(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise StudioError("schedule must be a JSON object")
        agent_id = str(payload.get("agent_id") or "")
        agent = self.get_agent(agent_id)  # raises NotFound for unknown agents
        query = str(payload.get("query") or "").strip()[:500]
        raw_cron = payload.get("cron")
        cron_expr: str | None = None
        if raw_cron not in (None, ""):
            try:
                spec = parse_cron(str(raw_cron))
                next_run_after(spec, datetime.now(timezone.utc))  # refuse expressions that never fire
            except CronError as exc:
                raise StudioError(f"cron: {exc}") from exc
            cron_expr = spec.expression
        minutes: int | None = None
        if cron_expr is None:
            try:
                minutes = int(payload.get("interval_minutes", 60))
            except (TypeError, ValueError) as exc:
                raise StudioError("interval_minutes must be a whole number") from exc
            if not MIN_SCHEDULE_MINUTES <= minutes <= MAX_SCHEDULE_MINUTES:
                raise StudioError(
                    f"interval_minutes must be between {MIN_SCHEDULE_MINUTES} and {MAX_SCHEDULE_MINUTES}"
                )
        mode = str(payload.get("mode") or "deterministic")
        if mode not in ("deterministic", "llm"):
            raise StudioError("mode must be deterministic or llm")
        with self._lock:
            data = self._load()
            row = {
                "id": _new_id(),
                "agent_id": agent_id,
                "agent_name": agent["name"],
                "query": query,
                "kind": "cron" if cron_expr else "interval",
                "cron": cron_expr,
                "interval_minutes": minutes,
                "mode": mode,
                "enabled": bool(payload.get("enabled", True)),
                "notify_on_done": bool(payload.get("notify_on_done", False)),
                "conversation_id": None,
                "created_at": now_iso(),
                "last_run_at": None,
                "run_count": 0,
            }
            data["schedules"].append(row)
            self._save(data)
        return row

    def set_schedule_enabled(self, schedule_id: str, enabled: bool) -> dict[str, Any]:
        _check_id(schedule_id)
        with self._lock:
            data = self._load()
            for row in data["schedules"]:
                if row["id"] == schedule_id:
                    row["enabled"] = bool(enabled)
                    self._save(data)
                    return row
        raise NotFound(schedule_id)

    def delete_schedule(self, schedule_id: str) -> None:
        _check_id(schedule_id)
        with self._lock:
            data = self._load()
            before = len(data["schedules"])
            data["schedules"] = [s for s in data["schedules"] if s["id"] != schedule_id]
            if len(data["schedules"]) == before:
                raise NotFound(schedule_id)
            data["runs"] = [r for r in data["runs"] if r.get("schedule_id") != schedule_id]
            self._save(data)

    def record_run(self, run: dict[str, Any]) -> dict[str, Any]:
        """Append a run to history and bump the schedule's counters.

        ``last_run_at`` moves for every attempt, including a ``blocked`` one (an
        LLM schedule held back by the key or the daily cap). ``run_count`` counts
        only runs that actually executed, so a blocked attempt is not a run.
        """
        with self._lock:
            data = self._load()
            stamp = run.get("started_at") or now_iso()
            entry = {"id": _new_id(), **run, "started_at": stamp}
            data["runs"].append(entry)
            data["runs"] = data["runs"][-MAX_RUNS_KEPT:]
            executed = run.get("status") != "blocked"
            for sched in data["schedules"]:
                if sched["id"] == run.get("schedule_id"):
                    sched["last_run_at"] = stamp
                    sched["last_status"] = run.get("status")
                    sched["last_block_reason"] = run.get("block_reason") if not executed else None
                    if executed:
                        sched["run_count"] = int(sched.get("run_count", 0)) + 1
            self._save(data)
        return entry

    def list_runs(self, schedule_id: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            rows = list(self._load()["runs"])
        if schedule_id:
            rows = [r for r in rows if r.get("schedule_id") == schedule_id]
        return list(reversed(rows))[: max(1, min(limit, MAX_RUNS_KEPT))]


_store: StudioStore | None = None
_store_lock = threading.Lock()


def get_store() -> StudioStore:
    global _store
    with _store_lock:
        if _store is None:
            _store = StudioStore.fresh()
        return _store
