"""Feed total for the incremental loader: forwarded only when awareness reports a real total.

The footer reads ``total`` from the NI and TOP payloads. A provider that reports no total (the
current awareness envelope) must give null, never a guessed number. No network is used.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionResult
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.functions.news.awareness_news import reported_total
from showme.engine.functions.news.ni import NIFunction
from showme.engine.functions.news.top import TOPFunction

OK_PROVIDERS = [{"provider": "news.gnews", "status": "ok", "last_ok_at": None, "last_error": None, "items_last_ok": 5}]


def _envelope(extra_meta: dict[str, Any]) -> dict[str, Any]:
    return {
        "data": [],
        "meta": {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "count": 0,
            "providers": OK_PROVIDERS,
            "filters": {},
            "notes": [],
            "feed_health": {"ok": 1, "degraded": 0, "down": 0, "never": 0},
            **extra_meta,
        },
    }


def _client(extra_meta: dict[str, Any]) -> AwarenessClient:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_envelope(extra_meta))

    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)


def _run(fn: Any, client: AwarenessClient, **params: Any) -> FunctionResult:
    fn._awareness = client  # test seam
    return asyncio.run(fn.execute(**params))


@pytest.mark.parametrize("meta,expected", [
    ({"total": 340}, 340),
    ({"total": 0}, 0),
    ({}, None),
    ({"total": None}, None),
    ({"total": "340"}, None),
    ({"total": 3.5}, None),
    ({"total": -4}, None),
    ({"total": True}, None),
])
def test_reported_total_accepts_only_a_real_non_negative_integer(meta: dict[str, Any], expected: Any) -> None:
    assert reported_total(meta) == expected


def test_reported_total_handles_missing_meta() -> None:
    assert reported_total(None) is None


def test_ni_forwards_a_reported_total() -> None:
    result = _run(NIFunction(deps=FunctionDeps()), _client({"total": 340}), topic="MACRO")
    assert result.data["total"] == 340


def test_ni_reports_null_total_when_provider_reports_none() -> None:
    result = _run(NIFunction(deps=FunctionDeps()), _client({}), topic="MACRO")
    assert result.data["total"] is None
    assert result.data["next_cursor"] is None


def test_top_forwards_a_reported_total_and_null_otherwise() -> None:
    with_total = _run(TOPFunction(deps=FunctionDeps()), _client({"total": 12}))
    without = _run(TOPFunction(deps=FunctionDeps()), _client({}))
    assert with_total.data["total"] == 12
    assert without.data["total"] is None
