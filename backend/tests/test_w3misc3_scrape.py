"""SCRAPE: user-URL table reader. The network is always faked; nothing is fetched."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc import scrape as scrape_mod
from showme.manifest.enums import DataMode
from showme.manifest.seeds.scrape_seed import scrape as scrape_manifest
from showme.providers import _http


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


# ── registration and manifest ───────────────────────────────────────────────

def test_scrape_is_registered_for_the_dispatcher() -> None:
    assert FunctionRegistry.get("SCRAPE") is not None


def test_scrape_manifest_declares_only_inputs_the_handler_reads() -> None:
    declared = {i.name for i in scrape_manifest.inputs}
    assert declared == {"url", "format", "table_index", "timeout"}
    assert scrape_manifest.code == "SCRAPE"
    assert DataMode.LIVE_OFFICIAL in scrape_manifest.provider_chain.acceptable_modes
    assert scrape_manifest.caching.ttl_seconds == 0


# ── URL policy ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "ftp://example.com/a.csv",
        "javascript:alert(1)",
        "",
        "http://localhost:8080/x",
        "http://127.0.0.1/x",
        "http://10.0.0.5/x",
        "http://192.168.1.10/x",
        "http://169.254.169.254/latest/meta-data",
        "http://printer.local/x",
        "http://[::1]/x",
    ],
)
def test_check_url_refuses_non_web_and_private_targets(url: str) -> None:
    with pytest.raises(scrape_mod.RejectedUrl):
        _run(scrape_mod.check_url(url))


def test_check_url_accepts_a_public_address_literal() -> None:
    assert _run(scrape_mod.check_url("https://93.184.216.34/data.csv")) == "https://93.184.216.34/data.csv"


def test_check_url_refuses_a_host_name_that_resolves_to_a_private_address(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_resolve(host: str) -> list[str]:
        assert host == "feeds.example.com"
        return ["10.1.2.3"]

    monkeypatch.setattr(scrape_mod, "_resolve_host", fake_resolve)
    with pytest.raises(scrape_mod.RejectedUrl):
        _run(scrape_mod.check_url("https://feeds.example.com/rss"))


def test_check_url_accepts_a_host_name_that_resolves_publicly(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_resolve(host: str) -> list[str]:
        return ["93.184.216.34"]

    monkeypatch.setattr(scrape_mod, "_resolve_host", fake_resolve)
    assert _run(scrape_mod.check_url("https://feeds.example.com/rss"))


# ── body parsing ────────────────────────────────────────────────────────────

HTML_PAGE = """
<html><body>
<table><tr><td>skip me</td></tr></table>
<table>
  <tr><th>Symbol</th><th>Price</th></tr>
  <tr><td>AAA</td><td>1.5</td></tr>
  <tr><td>BBB</td><td>&amp;2</td></tr>
</table>
</body></html>
"""


def test_html_table_uses_the_requested_index_and_the_first_row_as_header() -> None:
    fmt, columns, rows, count, reason = scrape_mod.parse_body(HTML_PAGE, "html", 1)
    assert (fmt, count, reason) == ("html", 2, None)
    assert columns == ["Symbol", "Price"]
    assert rows == [{"Symbol": "AAA", "Price": "1.5"}, {"Symbol": "BBB", "Price": "&2"}]


def test_html_table_index_out_of_range_is_named_not_empty() -> None:
    _, columns, rows, count, reason = scrape_mod.parse_body(HTML_PAGE, "html", 5)
    assert columns == [] and rows == []
    assert count == 2
    assert "does not exist" in (reason or "")


def test_html_page_without_rows_reports_no_table() -> None:
    _, _, rows, count, reason = scrape_mod.parse_body("<html><p>hi</p></html>", "html", 0)
    assert rows == [] and count == 0
    assert "No HTML table" in (reason or "")


def test_json_list_of_objects_becomes_rows_with_null_for_missing_keys() -> None:
    body = '[{"a": 1, "b": "x"}, {"a": 2}]'
    _, columns, rows, count, reason = scrape_mod.parse_body(body, "json", 0)
    assert (count, reason) == (1, None)
    assert columns == ["a", "b"]
    assert rows == [{"a": 1, "b": "x"}, {"a": 2, "b": None}]


def test_json_object_with_one_list_is_accepted_and_a_scalar_is_not() -> None:
    _, _, rows, _, reason = scrape_mod.parse_body('{"data": [{"k": 1}]}', "json", 0)
    assert rows == [{"k": 1}] and reason is None
    _, _, rows, _, reason = scrape_mod.parse_body('{"n": 3}', "json", 0)
    assert rows == [] and reason is not None


def test_bad_json_is_reported_with_the_parser_message() -> None:
    _, _, rows, _, reason = scrape_mod.parse_body("[{oops", "json", 0)
    assert rows == [] and "did not parse" in (reason or "")


def test_csv_uses_the_header_and_pads_short_rows() -> None:
    body = "ticker;close\nAAA;1.5\nBBB\n"
    _, columns, rows, count, reason = scrape_mod.parse_body(body, "csv", 0)
    assert (count, reason) == (1, None)
    assert columns == ["ticker", "close"]
    assert rows == [{"ticker": "AAA", "close": "1.5"}, {"ticker": "BBB", "close": None}]


def test_rss_items_and_atom_entries_are_read() -> None:
    rss = (
        "<?xml version='1.0'?><rss><channel>"
        "<item><title>Head</title><link>https://n.example/1</link>"
        "<pubDate>Sun, 29 Nov 2026 10:00:00 GMT</pubDate></item>"
        "</channel></rss>"
    )
    _, columns, rows, _, reason = scrape_mod.parse_body(rss, "rss", 0)
    assert reason is None and columns == ["title", "link", "published"]
    assert rows[0]["title"] == "Head"

    atom = (
        "<?xml version='1.0'?><feed xmlns='http://www.w3.org/2005/Atom'>"
        "<entry><title>Entry</title><link href='https://n.example/a'/>"
        "<updated>2026-11-29T10:00:00Z</updated></entry></feed>"
    )
    _, _, rows, _, reason = scrape_mod.parse_body(atom, "rss", 0)
    assert reason is None
    assert rows == [{"title": "Entry", "link": "https://n.example/a", "published": "2026-11-29T10:00:00Z"}]


def test_format_detection_prefers_the_content_type_then_the_body() -> None:
    assert scrape_mod._detect_format("auto", "application/json", "x") == "json"
    assert scrape_mod._detect_format("auto", "", "[1]") == "json"
    assert scrape_mod._detect_format("auto", "text/html", "x") == "html"
    assert scrape_mod._detect_format("csv", "application/json", "[1]") == "csv"


# ── execute with a faked HTTP client ────────────────────────────────────────

class _FakeResponse:
    def __init__(self, status: int, body: bytes, ctype: str = "text/html") -> None:
        self.status_code = status
        self.headers = {"content-type": ctype}
        self.encoding = "utf-8"
        self._body = body

    async def aiter_bytes(self):  # type: ignore[no-untyped-def]
        for i in range(0, len(self._body), 65536):
            yield self._body[i : i + 65536]


class _FakeClient:
    def __init__(self, response: _FakeResponse | None = None, error: Exception | None = None) -> None:
        self.response = response
        self.error = error
        self.calls: list[str] = []

    @asynccontextmanager
    async def stream(self, method: str, url: str, **kwargs: Any):  # type: ignore[no-untyped-def]
        self.calls.append(url)
        assert kwargs.get("follow_redirects") is False
        if self.error is not None:
            raise self.error
        assert self.response is not None
        yield self.response


@pytest.fixture(autouse=True)
def _public_dns(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_resolve(host: str) -> list[str]:
        return ["93.184.216.34"]

    monkeypatch.setattr(scrape_mod, "_resolve_host", fake_resolve)


def _use_client(monkeypatch: pytest.MonkeyPatch, client: _FakeClient) -> None:
    async def get_client() -> _FakeClient:
        return client

    monkeypatch.setattr(_http, "get_client", get_client)


def _execute(**params: Any) -> Any:
    return _run(scrape_mod.SCRAPEFunction().execute(**params))


def test_ok_page_returns_rows_source_and_as_of(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _FakeClient(_FakeResponse(200, HTML_PAGE.encode()))
    _use_client(monkeypatch, client)
    res = _execute(url="https://example.com/table", table_index=1)
    assert res.data["status"] == "ok"
    assert res.data["rows"][0] == {"Symbol": "AAA", "Price": "1.5"}
    assert res.data["as_of"]
    assert res.sources == ["user_url:example.com"]
    assert res.data["truncated"] is False


def test_rejected_url_never_reaches_the_client(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _FakeClient(_FakeResponse(200, b"[]"))
    _use_client(monkeypatch, client)
    res = _execute(url="http://127.0.0.1:9999/secret")
    assert res.data["status"] == "rejected"
    assert client.calls == []


def test_http_error_is_a_named_fetch_failure_not_a_table(monkeypatch: pytest.MonkeyPatch) -> None:
    _use_client(monkeypatch, _FakeClient(_FakeResponse(404, b"nope")))
    res = _execute(url="https://example.com/missing")
    assert res.data["status"] == "fetch_failed"
    assert res.data["http_status"] == 404
    assert "rows" not in res.data


def test_redirect_is_reported_and_not_followed(monkeypatch: pytest.MonkeyPatch) -> None:
    _use_client(monkeypatch, _FakeClient(_FakeResponse(302, b"")))
    res = _execute(url="https://example.com/moved")
    assert res.data["status"] == "fetch_failed"
    assert "redirected" in res.data["reason"]


def test_transport_error_is_reported_with_its_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _use_client(monkeypatch, _FakeClient(error=OSError("connection reset")))
    res = _execute(url="https://example.com/x")
    assert res.data["status"] == "fetch_failed"
    assert "connection reset" in res.data["reason"]


def test_body_is_capped_and_the_cap_is_disclosed(monkeypatch: pytest.MonkeyPatch) -> None:
    # The cut lands mid-object, so the JSON cannot parse and the cap must be named as the cause.
    big = b"[" + b'{"a": 1},' * 400_000 + b'{"a": 2}]'
    assert len(big) > scrape_mod.MAX_BYTES
    _use_client(monkeypatch, _FakeClient(_FakeResponse(200, big, "application/json")))
    res = _execute(url="https://example.com/big.json")
    assert res.data["truncated"] is True
    assert res.data["status"] == "unsupported"
    assert "cut at 2 MB" in res.data["reason"]
    assert "rows" not in res.data


def test_slow_page_is_cut_at_the_wall_clock_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    async def slow_fetch(client: Any, url: str, timeout: float) -> tuple[int, str, str, bool]:
        await asyncio.sleep(5)
        return 200, "text/html", "", False

    monkeypatch.setattr(scrape_mod, "_fetch", slow_fetch)
    _use_client(monkeypatch, _FakeClient(_FakeResponse(200, b"")))
    res = _execute(url="https://example.com/slow", timeout=1)
    assert res.data["status"] == "fetch_failed"
    assert "did not answer within 1 s" in res.data["reason"]


def test_ipv4_mapped_ipv6_loopback_is_refused() -> None:
    with pytest.raises(scrape_mod.RejectedUrl):
        _run(scrape_mod.check_url("http://[::ffff:127.0.0.1]/x"))


def test_rows_of_a_table_past_the_cap_never_leak_into_the_last_kept_table() -> None:
    kept = "".join(
        f"<table><tr><th>n</th></tr><tr><td>t{i}</td></tr></table>"
        for i in range(scrape_mod.MAX_TABLES)
    )
    overflow = "<table><tr><th>n</th></tr><tr><td>LEAK</td></tr></table>"
    _, _, rows, count, reason = scrape_mod.parse_body(kept + overflow, "html", scrape_mod.MAX_TABLES - 1)
    assert reason is None
    assert count == scrape_mod.MAX_TABLES
    assert rows == [{"n": f"t{scrape_mod.MAX_TABLES - 1}"}]


def test_rows_without_closing_tags_are_all_kept() -> None:
    html = (
        "<table><tr><th>Sym<th>Px"
        "<tr><td>AAA<td>1.5"
        "<tr><td>BBB<td>2.5</table>"
    )
    _, columns, rows, _, reason = scrape_mod.parse_body(html, "html", 0)
    assert reason is None
    assert columns == ["Sym", "Px"]
    assert rows == [{"Sym": "AAA", "Px": "1.5"}, {"Sym": "BBB", "Px": "2.5"}]


def test_unsupported_page_is_named(monkeypatch: pytest.MonkeyPatch) -> None:
    _use_client(monkeypatch, _FakeClient(_FakeResponse(200, b"<html><p>just text</p></html>")))
    res = _execute(url="https://example.com/plain")
    assert res.data["status"] == "unsupported"
    assert "No HTML table" in res.data["reason"]
