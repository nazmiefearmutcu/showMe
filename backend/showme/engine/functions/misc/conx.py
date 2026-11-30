"""CONX - Data Connectors: catalogue, connector tests and runs, data mapping, Python
environment (read-only) and the live stream-hub inspector.

Actions (the ``action`` input):
    catalogue      every adapter grouped by category: key, status, rate, last success
    test           reachability and provider probe for one connector (``connector_id``)
    run            one documented endpoint with parameters, rows preview (``connector_id``,
                   ``endpoint``, ``params`` as a JSON object, ``raw`` to include the payload text)
    inspect        candidate row lists in pasted JSON or CSV (``payload_text``)
    map_preview    apply ``mapping`` and ``rows_path`` to pasted JSON or CSV (``payload_text``)
    save_dataset   persist the mapped rows as a reusable dataset (``dataset_name``)
    list_datasets  saved datasets, newest first
    get_dataset    one saved dataset with its rows (``dataset_id``)
    python_env     interpreter and package versions, read only
    stream_topics  live stream-hub channels with subscribers, last tick and errors
    set_enabled    switch one connector on or off (``connector_id``, ``enabled``)
    clone          copy a probed connector's free probe under a new id (``connector_id``,
                   optional ``label``)
    feed_fetch     a CSV or JSON feed from an http(s) URL or local file (``source``)
    sources        every provider adapter in the AdapterRegistry: data mode, keyed or keyless,
                   key present, last successful call, switch state (the GET /api/providers listing)

Every row set is real data from a call or from the user's paste. Missing values are
null. A provider that is down, or a missing key, returns a status naming the reason.
"""

from __future__ import annotations

import json
import platform
import sys
from datetime import datetime, timezone
from importlib import metadata
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_datasets as ds
from showme.engine.data_sources import connector_state

ACTIONS = (
    "catalogue",
    "test",
    "run",
    "inspect",
    "map_preview",
    "save_dataset",
    "list_datasets",
    "get_dataset",
    "python_env",
    "stream_topics",
    "set_enabled",
    "clone",
    "feed_fetch",
    "sources",
)
KEY_PACKAGES = ("fastapi", "starlette", "httpx", "pydantic", "pandas", "numpy", "uvicorn", "anyio")
MAX_PREVIEW_ROWS = 50


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _flag(value: Any) -> bool | None:
    """A yes/no from a JSON bool or a text form field. Anything else is None, not guessed."""
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True
        if text in ("0", "false", "no", "off"):
            return False
    return None


def _as_mapping(value: Any) -> list[dict[str, str]]:
    if value in (None, ""):
        return []
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, list):
        raise ValueError("Mapping must be a list of {column, path, type} objects.")
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in value:
        if not isinstance(item, dict) or not item.get("column") or not item.get("path"):
            raise ValueError("Each mapping entry needs a column and a path.")
        kind = str(item.get("type") or "text")
        if kind not in ("text", "number", "date", "bool"):
            raise ValueError(f"Unknown field type '{kind}'.")
        column = str(item["column"])[:60]
        if column in seen:
            raise ValueError(f"Column '{column}' is used twice.")
        seen.add(column)
        out.append({"column": column, "path": str(item["path"]), "type": kind})
    return out


def _python_env() -> dict[str, Any]:
    packages = []
    for name in KEY_PACKAGES:
        try:
            version: str | None = metadata.version(name)
            status = "installed"
        except metadata.PackageNotFoundError:
            version, status = None, "not_installed"
        packages.append({"name": name, "version": version, "status": status})
    return {
        "python": sys.version.split()[0],
        "implementation": platform.python_implementation(),
        "platform": platform.platform(),
        "executable": sys.executable,
        "packages": packages,
        "read_only": True,
        "as_of": _now(),
    }


def _stream_topics() -> dict[str, Any]:
    hub = connector_state.stream_hub()
    if hub is None:
        return {"status": "hub_not_running", "channels": [], "totals": None, "as_of": _now(),
                "reason": "The stream hub has not started in this session."}
    stats = hub.stats()
    channels = []
    for ch in stats.get("channels", []):
        channels.append({
            "topic": ch.get("symbol"),
            "subscribers": ch.get("subscribers"),
            "status": ch.get("status"),
            "source": ch.get("source"),
            "last_publish_ts": ch.get("last_tick_ts"),
            "last_tick_age_ms": ch.get("last_tick_age_ms"),
            "reconnects": ch.get("reconnect_count"),
            "errors": ch.get("error_count"),
            "dropped": ch.get("dropped_tick_count"),
            "last_error": ch.get("last_error"),
        })
    return {"status": "ok", "channels": channels, "totals": stats.get("totals"),
            "as_of": stats.get("generated_at") or _now()}


@FunctionRegistry.register
class CONXFunction(BaseFunction):
    code = "CONX"
    # The connector catalogue is the app's own registry state, not a market feed.
    DATA_MODE = "reference"
    name = "Data Connectors"
    category = "misc"
    description = "Data connectors: catalogue with status, connector test and endpoint run, data mapping to saved datasets, read-only Python environment and the stream-hub inspector."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = str(params.get("action") or "catalogue")
        if action not in ACTIONS:
            return FunctionResult(code=self.code, instrument=None, data={
                "status": "input_error", "reason": f"Unknown action '{action}'.", "allowed": list(ACTIONS),
                "rows": [], "count": 0})
        handler = getattr(self, f"_{action}")
        data = await handler(params)
        data.setdefault("action", action)
        data.setdefault("rows", [])
        data.setdefault("count", len(data["rows"]))
        # One-shot actions (clone, feed fetch) carry the click's sequence number; it is echoed so
        # the pane can match an answer to the click that asked for it and drop a stale one.
        seq = params.get("seq")
        if seq is not None:
            try:
                data["request_seq"] = int(seq)
            except (TypeError, ValueError):
                data["request_seq"] = None
        # Provider-backed actions are live only when they reached a provider; the
        # UI reads the per-call status, so the envelope does not claim more than that.
        metadata = {"action": action, "as_of": data.get("as_of"), "live": action in ("test", "run")}
        if action == "feed_fetch" and data.get("data_mode"):
            metadata["data_mode"] = data["data_mode"]
            metadata["live"] = data["data_mode"] == "live"
        return FunctionResult(code=self.code, instrument=None, data=data, metadata=metadata)

    # ------------------------------------------------------------------ actions

    async def _catalogue(self, params: dict[str, Any]) -> dict[str, Any]:
        cat = cc.catalogue()
        rows = [c for g in cat["groups"] for c in g["connectors"]]
        return {"status": "ok", "as_of": cat["as_of"], "counts": cat["counts"], "groups": cat["groups"],
                "rows": rows, "import_errors": cat["import_errors"]}

    async def _test(self, params: dict[str, Any]) -> dict[str, Any]:
        connector_id = str(params.get("connector_id") or "").strip()
        if not connector_id:
            return {"status": "input_error", "reason": "Choose a connector to test."}
        return await cc.test_connector(connector_id)

    async def _run(self, params: dict[str, Any]) -> dict[str, Any]:
        connector_id = str(params.get("connector_id") or "").strip()
        endpoint = str(params.get("endpoint") or "").strip()
        if not connector_id or not endpoint:
            return {"status": "input_error", "reason": "Choose a connector and one of its endpoints."}
        raw = str(params.get("raw") or "").lower() in ("1", "true", "yes", "on") or params.get("raw") is True
        return await cc.run_endpoint(connector_id, endpoint, params.get("params"), raw=raw)

    async def _inspect(self, params: dict[str, Any]) -> dict[str, Any]:
        try:
            payload = cc.parse_sample(str(params.get("payload_text") or ""))
        except (ValueError, json.JSONDecodeError) as exc:
            return {"status": "input_error", "reason": str(exc), "candidates": []}
        info = cc.inspect_payload(payload)
        return {"status": "ok", "candidates": info["candidates"], "root_type": info["root_type"],
                "as_of": _now()}

    async def _map_preview(self, params: dict[str, Any]) -> dict[str, Any]:
        try:
            payload = cc.parse_sample(str(params.get("payload_text") or ""))
            mapping = _as_mapping(params.get("mapping"))
            rows = cc.extract_rows(payload, str(params.get("rows_path") or ""))
        except KeyError as exc:
            return {"status": "shape_error", "reason": f"Rows path not found (missing '{exc.args[0]}').",
                    "rows": [], "columns": [], "row_count": 0}
        except (ValueError, json.JSONDecodeError) as exc:
            return {"status": "input_error", "reason": str(exc), "rows": [], "columns": [], "row_count": 0}
        if not mapping:
            fields = cc.flatten_fields(rows[0]) if rows else []
            return {"status": "needs_mapping", "reason": "Choose at least one field to map.",
                    "fields": fields, "rows": [], "columns": [], "row_count": len(rows)}
        mapped = cc.map_rows(rows, mapping)
        return {"status": "ok", "columns": mapped["columns"], "rows": mapped["rows"][:MAX_PREVIEW_ROWS],
                "row_count": mapped["row_count"], "stats": mapped["stats"],
                "rows_truncated": mapped["row_count"] > MAX_PREVIEW_ROWS, "as_of": _now()}

    async def _save_dataset(self, params: dict[str, Any]) -> dict[str, Any]:
        try:
            payload = cc.parse_sample(str(params.get("payload_text") or ""))
            mapping = _as_mapping(params.get("mapping"))
            rows_path = str(params.get("rows_path") or "")
            rows = cc.extract_rows(payload, rows_path)
            if not mapping:
                return {"status": "input_error", "reason": "Map at least one field before saving."}
            mapped = cc.map_rows(rows, mapping)
            source = {"kind": str(params.get("source_kind") or "pasted_sample"),
                      "connector_id": params.get("connector_id") or None,
                      "endpoint": params.get("endpoint") or None,
                      "saved_from_as_of": _now()}
            meta = ds.save_dataset(str(params.get("dataset_name") or ""), source=source, rows_path=rows_path,
                                   mapping=mapping, rows=mapped["rows"], stats=mapped["stats"])
        except KeyError as exc:
            return {"status": "shape_error", "reason": f"Rows path not found (missing '{exc.args[0]}')."}
        except (ValueError, json.JSONDecodeError) as exc:
            return {"status": "input_error", "reason": str(exc)}
        return {"status": "saved", "dataset": meta, "rows": [], "count": meta["row_count"]}

    async def _list_datasets(self, params: dict[str, Any]) -> dict[str, Any]:
        items = ds.list_datasets()
        return {"status": "ok", "datasets": items, "rows": items, "as_of": _now()}

    async def _get_dataset(self, params: dict[str, Any]) -> dict[str, Any]:
        dataset_id = str(params.get("dataset_id") or "").strip()
        doc = ds.get_dataset(dataset_id)
        if doc is None:
            return {"status": "not_found", "reason": "No saved dataset has this id.", "rows": []}
        return {"status": "ok", "dataset": {k: v for k, v in doc.items() if k != "rows"},
                "columns": [m.get("column") for m in doc.get("mapping", [])],
                "rows": doc.get("rows", [])[:MAX_PREVIEW_ROWS], "count": doc.get("row_count", 0),
                "as_of": doc.get("saved_at")}

    async def _python_env(self, params: dict[str, Any]) -> dict[str, Any]:
        env = _python_env()
        return {"status": "ok", "env": env, "rows": env["packages"], "as_of": env["as_of"]}

    async def _stream_topics(self, params: dict[str, Any]) -> dict[str, Any]:
        topics = _stream_topics()
        return {**topics, "rows": topics["channels"], "count": len(topics["channels"])}

    async def _set_enabled(self, params: dict[str, Any]) -> dict[str, Any]:
        connector_id = str(params.get("connector_id") or "").strip()
        if not connector_id:
            return {"status": "input_error", "reason": "Choose a connector to switch."}
        flag = _flag(params.get("enabled"))
        if flag is None:
            return {"status": "input_error", "reason": "Say whether the connector is on (true) or off (false)."}
        return cc.set_enabled(connector_id, flag)

    async def _clone(self, params: dict[str, Any]) -> dict[str, Any]:
        connector_id = str(params.get("connector_id") or "").strip()
        if not connector_id:
            return {"status": "input_error", "reason": "Choose a connector to clone."}
        label = str(params.get("label") or "").strip() or None
        return cc.clone_connector(connector_id, label)

    async def _sources(self, params: dict[str, Any]) -> dict[str, Any]:
        from showme.engine.data_sources import provider_sources

        return provider_sources.sources_payload()

    async def _feed_fetch(self, params: dict[str, Any]) -> dict[str, Any]:
        from showme.engine.data_sources.feeds.csv_feed_adapter import MAX_ROWS, load_feed

        result = await load_feed(str(params.get("source") or ""))
        rows = result.get("rows") or []
        preview = rows[:MAX_PREVIEW_ROWS]
        # The whole loaded feed (bounded by the loader) goes back as text, so the mapping
        # wizard reads every row; the preview is only for display.
        payload_text = json.dumps(rows, ensure_ascii=False, default=str) if result.get("status") == "ok" else None
        return {**result, "rows": preview, "payload_text": payload_text, "count": result.get("row_count", 0),
                "rows_truncated": bool(result.get("rows_truncated")) or len(rows) > MAX_PREVIEW_ROWS,
                "row_limit": MAX_ROWS}


__all__ = ["CONXFunction", "ACTIONS"]
