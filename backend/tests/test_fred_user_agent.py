"""Keyless FRED requests carry the HTTP library's own User-Agent.

fred.stlouisfed.org stalls requests with a browser or custom application agent
(checked 2026-11-30) and serves the library agent at once; other hosts keep the
descriptive showMe agent (SEC EDGAR requires one).
"""

from __future__ import annotations

import asyncio

import httpx

from showme.engine.data_sources.macro.explorer import common
from showme.engine.functions import _fred_csv
from showme.providers._http import DEFAULT_USER_AGENT, FRED_USER_AGENT, user_agent_for


def test_fred_hosts_get_the_library_agent_and_other_hosts_keep_the_default():
    assert FRED_USER_AGENT.startswith("python-httpx/")
    assert user_agent_for("https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10") == FRED_USER_AGENT
    assert user_agent_for("https://api.stlouisfed.org/fred/series") == FRED_USER_AGENT
    assert user_agent_for("https://www.sec.gov/cgi-bin/browse-edgar") == DEFAULT_USER_AGENT
    assert user_agent_for("https://notstlouisfed.org.example.com/x") == DEFAULT_USER_AGENT
    assert user_agent_for("not a url") == DEFAULT_USER_AGENT


class _RecordingClient:
    def __init__(self) -> None:
        self.headers: dict[str, str] | None = None

    async def get(self, url, timeout=None, headers=None):  # noqa: ARG002
        self.headers = headers
        return httpx.Response(200, text="observation_date,DGS10\n2026-11-27,4.10\n",
                              request=httpx.Request("GET", url))


def test_the_keyless_shim_sends_the_fred_agent():
    _fred_csv._cache.clear()
    client = _RecordingClient()
    frame = asyncio.run(_fred_csv._KeylessFredCSV(client).series("DGS10"))
    assert len(frame) == 1
    assert client.headers == {"User-Agent": FRED_USER_AGENT}


def test_the_explorer_sends_the_fred_agent_to_fred_and_its_own_agent_elsewhere(monkeypatch):
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, text="ok")

    async def _no_pace(host, min_gap_s):  # noqa: ARG001
        return None

    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    asyncio.run(common._request("GET", "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10"))
    asyncio.run(common._request("GET", "https://api.db.nomics.world/v22/series"))
    assert seen[0].headers["user-agent"] == FRED_USER_AGENT
    assert seen[1].headers["user-agent"] == common.USER_AGENT
