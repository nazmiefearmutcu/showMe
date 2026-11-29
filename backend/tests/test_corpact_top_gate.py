"""corpact: TOP carries data.gate, the Awareness quality-gate counts, and a gate failure never fails TOP.

Offline: an Awareness route double is injected through TOP's ``_awareness`` seam.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable  # noqa: E402
from showme.engine.functions.news.top import TOPFunction, quality_gate  # noqa: E402

PROVIDERS = [{"provider": "awareness.news", "status": "ok", "last_ok_at": None, "last_error": None}]

GATE = {
    "window_hours": 24,
    "total": 420,
    "by_label": {"premium": 40, "standard": 210, "low": 130, "rejected": 40},
    "reasons": [{"key": "non_finance", "count": 70}, {"key": "tier4_cap", "count": 12}],
}


def _item(item_id: str) -> dict[str, Any]:
    return {
        "id": item_id,
        "title": f"Headline {item_id}",
        "url": f"https://news.example/{item_id}",
        "publisher_name": "Wire",
        "publisher_id": "wire",
        "published_at": "2026-11-29T10:00:00Z",
        "substance": "summary",
        "quality_label": "standard",
    }


class Route:
    def __init__(self, routes: dict[str, Any]) -> None:
        self.routes = routes
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if path not in self.routes:
            raise AwarenessUnavailable("not found", status_code=404)
        value = self.routes[path]
        if isinstance(value, Exception):
            raise value
        return AwarenessResponse(data=value, meta={"providers": PROVIDERS, "notes": [], "generated_at": None})


def _run(coro):
    return asyncio.run(coro)


def _top(client: Route) -> TOPFunction:
    fn = TOPFunction(FunctionDeps())
    fn._awareness = client
    return fn


def test_gate_is_fetched_with_the_top_hours_alongside_news():
    client = Route({"/news": [_item("a1")], "/quality/gate": GATE})
    result = _run(_top(client).execute(hours=24))
    paths = [path for path, _ in client.calls]
    assert "/quality/gate" in paths and "/news" in paths
    gate_params = next(params for path, params in client.calls if path == "/quality/gate")
    assert gate_params == {"hours": 24}
    assert result.data["status"] == "ok"


def test_available_gate_carries_its_counts_and_reasons():
    client = Route({"/news": [_item("a1")], "/quality/gate": GATE})
    gate = _run(_top(client).execute(hours=24)).data["gate"]
    assert gate["available"] is True
    assert gate["total"] == 420
    assert gate["by_label"] == GATE["by_label"]
    assert gate["reasons"] == GATE["reasons"]
    assert gate["window_hours"] == 24


def test_gate_failure_is_reported_and_never_fails_top():
    client = Route({"/news": [_item("a1")], "/quality/gate": AwarenessUnavailable("gate is warming up")})
    result = _run(_top(client).execute(hours=24))
    assert result.data["status"] == "ok"
    assert result.data["rows"] and result.data["rows"][0]["id"] == "a1"
    assert result.data["gate"] == {"available": False, "reason": "gate is warming up"}


def test_missing_gate_route_is_unavailable_not_an_error():
    client = Route({"/news": [_item("a1")]})
    result = _run(_top(client).execute(hours=24))
    assert result.data["status"] == "ok"
    assert result.data["gate"]["available"] is False
    assert result.data["gate"]["reason"]


def test_malformed_gate_answer_is_unavailable():
    client = Route({"/news": [_item("a1")], "/quality/gate": ["not", "an", "object"]})
    gate = _run(quality_gate(client, 24))
    assert gate["available"] is False
    assert "without an object" in gate["reason"]


def test_unexpected_gate_exception_is_contained():
    class Boom(Route):
        async def get(self, path, params=None):
            if path == "/quality/gate":
                raise ValueError("bad json")
            return await super().get(path, params)

    client = Boom({"/news": [_item("a1")]})
    gate = _run(quality_gate(client, 24))
    assert gate == {"available": False, "reason": "bad json"}
