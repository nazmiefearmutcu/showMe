"""News source manager: registry CRUD, feed probe validation, test state and the items of enabled feeds.

Feeds are served by an httpx.MockTransport behind the real RSSAdapter, so nothing touches the network.
The registry lives in a temporary SQLite file.
"""

from __future__ import annotations

import ipaddress

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.data_sources.news import rss_adapter
from showme.engine.data_sources.news.rss_adapter import RSSAdapter, feed_xml_problem
from showme.engine.services import feed_url_guard
from showme.engine.services.news_sources_store import NewsSourceStore, builtin_feed_urls, source_id_for
from showme.server_routes import news_sources

# Hosts the mocked resolver answers with a non-public address. Every other hostname resolves to a public one.
PRIVATE_HOSTS: dict[str, list[str]] = {}
PUBLIC_ADDRESS = "93.184.216.34"
REDIRECT_TO_PRIVATE_URL = "https://hop.example/rss.xml"
REDIRECT_TO_PUBLIC_URL = "https://hop-ok.example/rss.xml"
# Every URL that reached the mock transport; a probe refused by the guard must never appear here.
REQUESTED: list[str] = []


async def _resolve_for_tests(host: str, port: int) -> list[str]:  # noqa: ARG001 - port unused by the fake
    try:
        ipaddress.ip_address(host)
        return [host]  # an IP literal resolves to itself
    except ValueError:
        return PRIVATE_HOSTS.get(host, [PUBLIC_ADDRESS])

GOOD_URL = "https://good.example/rss.xml"
OTHER_URL = "https://other.example/feed.xml"
BAD_XML_URL = "https://bad.example/broken.xml"
HTML_URL = "https://html.example/page"
EMPTY_URL = "https://empty.example/rss.xml"
MISSING_URL = "https://gone.example/rss.xml"
NEW_GOOD_URL = "https://new.example/atom.xml"

GOOD_RSS = (
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Good Wire</title>'
    "<item><title>Fed holds rates</title><link>https://good.example/1</link>"
    "<pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate><description>Summary one</description></item>"
    "<item><title>Oil slips</title><link>https://good.example/2</link>"
    "<pubDate>Sat, 28 Nov 2026 09:00:00 GMT</pubDate></item></channel></rss>"
)
OTHER_RSS = (
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Other Desk</title>'
    "<item><title>Chip export rules tighten</title><link>https://other.example/9</link>"
    "<pubDate>Sat, 28 Nov 2026 11:30:00 GMT</pubDate></item></channel></rss>"
)
ATOM_RSS = (
    '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>New Atom</title>'
    '<entry><title>Atom story</title><link href="https://new.example/a"/>'
    "<updated>2026-11-28T08:00:00Z</updated></entry></feed>"
)
EMPTY_RSS = '<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title></channel></rss>'

FEEDS: dict[str, tuple[int, str, str]] = {
    GOOD_URL: (200, GOOD_RSS, "application/rss+xml"),
    OTHER_URL: (200, OTHER_RSS, "application/rss+xml"),
    NEW_GOOD_URL: (200, ATOM_RSS, "application/atom+xml"),
    BAD_XML_URL: (200, "<rss><channel><item>", "application/rss+xml"),
    HTML_URL: (200, "<html><body>Sign in</body></html>", "text/html"),
    EMPTY_URL: (200, EMPTY_RSS, "application/rss+xml"),
    MISSING_URL: (404, "not found", "text/plain"),
}


def _handler(request: httpx.Request) -> httpx.Response:
    url = str(request.url)
    REQUESTED.append(url)
    if url == REDIRECT_TO_PRIVATE_URL:
        return httpx.Response(302, headers={"location": "https://intranet.example/feed.xml"})
    if url == REDIRECT_TO_PUBLIC_URL:
        return httpx.Response(301, headers={"location": GOOD_URL})
    if url not in FEEDS:
        raise httpx.ConnectError("no route for " + url, request=request)
    status, body, ctype = FEEDS[url]
    return httpx.Response(status, text=body, headers={"content-type": ctype})


@pytest.fixture()
def client(tmp_path, monkeypatch):
    store_path = tmp_path / "news_sources.sqlite"
    monkeypatch.setattr(news_sources, "_store", lambda: NewsSourceStore(store_path))
    # No real DNS: hostnames resolve to a public address unless a test lists them in PRIVATE_HOSTS.
    monkeypatch.setattr(feed_url_guard, "resolve_host", _resolve_for_tests)
    PRIVATE_HOSTS.clear()
    REQUESTED.clear()
    adapter = RSSAdapter()
    adapter._client = httpx.AsyncClient(transport=httpx.MockTransport(_handler))
    news_sources.set_adapter_for_tests(adapter)
    app = FastAPI()
    news_sources.register(app, None)  # deps are unused by the source routes
    yield TestClient(app)
    news_sources.set_adapter_for_tests(None)


def _find(rows: list[dict], url: str) -> dict:
    return next(r for r in rows if r["url"] == url)


def test_feed_xml_problem_accepts_rss_atom_and_names_other_documents():
    assert feed_xml_problem(GOOD_RSS) is None
    assert feed_xml_problem(ATOM_RSS) is None
    assert "not well-formed XML" in feed_xml_problem("<rss><channel><item>")
    assert feed_xml_problem("<html><body>x</body></html>") == "not an RSS, Atom or RDF feed"


def test_builtin_feeds_are_listed_as_def_and_untested(client):
    body = client.get("/api/news/sources").json()
    builtin = [r for r in body["items"] if r["kind"] == "builtin"]
    assert len(builtin) == len(builtin_feed_urls()) > 0
    assert all(r["provenance"] == "DEF" and r["enabled"] is True for r in builtin)
    assert all(r["last_status"] is None for r in builtin)
    assert body["counts"]["user"] == 0
    assert body["counts"]["builtin"] == len(builtin)


def test_probe_reports_items_newest_and_title_without_saving(client):
    res = client.post("/api/news/sources/probe", json={"url": GOOD_URL})
    assert res.status_code == 200
    probe = res.json()["probe"]
    assert probe["ok"] is True
    assert probe["items"] == 2
    assert probe["feed"] == "Good Wire"
    assert probe["newest_utc"].startswith("2026-11-28T10:00:00")
    assert "entries" not in probe
    assert res.json()["registered_id"] is None
    assert client.get("/api/news/sources").json()["counts"]["user"] == 0


def test_probe_names_html_empty_and_missing_feeds(client):
    for url, reason in ((HTML_URL, "not an RSS, Atom or RDF feed"), (EMPTY_URL, "feed has no items"), (MISSING_URL, "HTTP 404")):
        probe = client.post("/api/news/sources/probe", json={"url": url}).json()["probe"]
        assert probe["ok"] is False
        assert probe["error"] == reason or reason in probe["error"]


def test_probe_rejects_non_http_urls(client):
    assert client.post("/api/news/sources/probe", json={"url": "javascript:alert(1)"}).status_code == 400


def test_add_saves_a_probed_feed_as_user_and_records_the_test(client):
    res = client.post("/api/news/sources", json={"url": GOOD_URL, "name": "  My wire  "})
    assert res.status_code == 200
    item = res.json()["item"]
    assert item["provenance"] == "USR"
    assert item["name"] == "My wire"
    assert item["last_status"] == "ok"
    assert item["last_items"] == 2
    assert item["source_id"] == source_id_for(GOOD_URL)


def test_add_refuses_a_feed_that_does_not_probe_ok_and_stores_nothing(client):
    res = client.post("/api/news/sources", json={"url": HTML_URL})
    assert res.status_code == 422
    assert "not added" in res.json()["detail"]
    assert client.get("/api/news/sources").json()["counts"]["user"] == 0


def test_add_twice_is_a_conflict(client):
    client.post("/api/news/sources", json={"url": GOOD_URL})
    res = client.post("/api/news/sources", json={"url": GOOD_URL})
    assert res.status_code == 409


def test_add_rejects_non_http_urls(client):
    assert client.post("/api/news/sources", json={"url": "ftp://files.example/feed.xml"}).status_code == 400


def test_edit_name_and_enable_toggle_on_a_user_feed(client):
    client.post("/api/news/sources", json={"url": GOOD_URL, "name": "Old"})
    sid = source_id_for(GOOD_URL)
    res = client.patch(f"/api/news/sources/{sid}", json={"name": "Renamed", "enabled": False})
    assert res.status_code == 200
    assert res.json()["item"]["name"] == "Renamed"
    assert res.json()["item"]["enabled"] is False


def test_edit_url_reprobes_and_a_bad_url_leaves_the_old_one(client):
    client.post("/api/news/sources", json={"url": GOOD_URL})
    sid = source_id_for(GOOD_URL)
    bad = client.patch(f"/api/news/sources/{sid}", json={"url": HTML_URL})
    assert bad.status_code == 422
    assert client.get("/api/news/sources").json()["counts"]["user"] == 1
    assert _find(client.get("/api/news/sources").json()["items"], GOOD_URL)["last_status"] == "ok"

    good = client.patch(f"/api/news/sources/{sid}", json={"url": OTHER_URL})
    assert good.status_code == 200
    new_row = good.json()["item"]
    assert new_row["url"] == OTHER_URL
    assert new_row["source_id"] == source_id_for(OTHER_URL)
    assert new_row["last_status"] == "ok"


def test_builtin_feed_url_is_fixed_but_can_be_disabled(client):
    rows = client.get("/api/news/sources").json()["items"]
    builtin = next(r for r in rows if r["kind"] == "builtin")
    assert client.patch(f"/api/news/sources/{builtin['source_id']}", json={"url": OTHER_URL}).status_code == 400
    off = client.patch(f"/api/news/sources/{builtin['source_id']}", json={"enabled": False})
    assert off.status_code == 200
    assert off.json()["item"]["enabled"] is False


def test_user_feed_can_be_removed_builtin_cannot(client):
    client.post("/api/news/sources", json={"url": GOOD_URL})
    sid = source_id_for(GOOD_URL)
    assert client.delete(f"/api/news/sources/{sid}").json()["deleted"] is True
    builtin = next(r for r in client.get("/api/news/sources").json()["items"] if r["kind"] == "builtin")
    assert client.delete(f"/api/news/sources/{builtin['source_id']}").status_code == 400
    assert client.delete("/api/news/sources/does-not-exist").status_code == 404


def test_test_endpoint_stores_ok_and_error_on_the_row(client):
    client.post("/api/news/sources", json={"url": GOOD_URL})
    sid = source_id_for(GOOD_URL)
    ok = client.post(f"/api/news/sources/{sid}/test").json()
    assert ok["item"]["last_status"] == "ok"
    assert ok["item"]["last_test_utc"]
    # The feed later stops answering: the test records the error text instead of keeping "ok".
    FEEDS[GOOD_URL] = (500, "boom", "text/plain")
    try:
        bad = client.post(f"/api/news/sources/{sid}/test").json()
    finally:
        FEEDS[GOOD_URL] = (200, GOOD_RSS, "application/rss+xml")
    assert bad["item"]["last_status"] == "error"
    assert bad["item"]["last_error"] == "HTTP 500"


def test_items_come_from_enabled_feeds_only_and_carry_provenance(client):
    client.post("/api/news/sources", json={"url": GOOD_URL, "name": "Good"})
    client.post("/api/news/sources", json={"url": OTHER_URL, "name": "Other"})
    other = source_id_for(OTHER_URL)
    client.patch(f"/api/news/sources/{other}", json={"enabled": False})
    builtin_ids = [r["source_id"] for r in client.get("/api/news/sources").json()["items"] if r["kind"] == "builtin"]
    for sid in builtin_ids:
        client.patch(f"/api/news/sources/{sid}", json={"enabled": False})

    body = client.get("/api/news/sources/items").json()
    titles = [i["title"] for i in body["items"]]
    assert titles == ["Fed holds rates", "Oil slips"]
    assert all(i["provenance"]["kind"] == "user" and i["provenance"]["source_name"] == "Good" for i in body["items"])
    assert "Awareness stories" in body["note"]
    assert {s["name"] for s in body["sources"]} == {"Good"}


def test_items_newest_first_and_limit_applies(client):
    client.post("/api/news/sources", json={"url": GOOD_URL})
    client.post("/api/news/sources", json={"url": OTHER_URL})
    for sid in [r["source_id"] for r in client.get("/api/news/sources").json()["items"] if r["kind"] == "builtin"]:
        client.patch(f"/api/news/sources/{sid}", json={"enabled": False})
    body = client.get("/api/news/sources/items?limit=2").json()
    assert body["count"] == 2
    assert body["items"][0]["title"] == "Chip export rules tighten"  # 11:30 is newer than 10:00


def test_a_failing_enabled_feed_is_named_in_sources_not_hidden(client):
    client.post("/api/news/sources", json={"url": GOOD_URL, "name": "Good"})
    # Built-in feeds stay enabled; the mock serves none of them, so each fails with a named error.
    body = client.get("/api/news/sources/items").json()
    good = next(s for s in body["sources"] if s["name"] == "Good")
    assert good["ok"] is True
    failing = [s for s in body["sources"] if s["provenance"] == "DEF"]
    assert failing and all(s["ok"] is False and s["error"] for s in failing)
    assert all(s["items"] is None for s in failing)
    assert {i["provenance"]["source_name"] for i in body["items"]} == {"Good"}
    assert {i["provenance"]["label"] for i in body["items"]} == {"USR"}


def test_default_builtin_list_deduplicates_and_matches_the_adapter():
    urls = builtin_feed_urls()
    assert len(urls) == len(set(urls))
    assert set(urls) == set(rss_adapter._MARKET_FEEDS) | set(rss_adapter._CRYPTO_FEEDS)


SCRIPT_LINK_URL = "https://scripted.example/feed.xml"
SCRIPT_LINK_RSS = (
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Scripted</title>'
    "<item><title>Looks normal</title><link>javascript:alert(1)</link>"
    "<pubDate>Sat, 28 Nov 2026 12:00:00 GMT</pubDate></item>"
    "<item><title>Real link</title><link>https://scripted.example/ok</link>"
    "<pubDate>Sat, 28 Nov 2026 11:00:00 GMT</pubDate></item></channel></rss>"
)


def test_items_drop_non_http_links_so_the_drawer_never_renders_a_script_href(client):
    FEEDS[SCRIPT_LINK_URL] = (200, SCRIPT_LINK_RSS, "application/rss+xml")
    try:
        client.post("/api/news/sources", json={"url": SCRIPT_LINK_URL, "name": "Scripted"})
        items = {i["title"]: i for i in client.get("/api/news/sources/items").json()["items"]}
    finally:
        FEEDS.pop(SCRIPT_LINK_URL, None)
    assert items["Looks normal"]["link"] is None
    assert items["Real link"]["link"] == "https://scripted.example/ok"


PRIVATE_URL = "https://intranet.example/rss.xml"


def test_probe_refuses_a_private_host_before_any_request(client):
    PRIVATE_HOSTS["intranet.example"] = ["10.0.0.7"]
    probe = client.post("/api/news/sources/probe", json={"url": PRIVATE_URL}).json()["probe"]
    assert probe["ok"] is False
    assert "non-public" in probe["error"]
    assert PRIVATE_URL not in REQUESTED


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8080/feed.xml",
        "http://127.0.0.1/feed.xml",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/feed.xml",
        "http://192.168.1.10/rss",
    ],
)
def test_probe_refuses_loopback_link_local_and_lan_targets(client, url):
    probe = client.post("/api/news/sources/probe", json={"url": url}).json()["probe"]
    assert probe["ok"] is False
    assert probe["error"]
    assert url not in REQUESTED


def test_add_refuses_a_private_host_and_stores_nothing(client):
    PRIVATE_HOSTS["intranet.example"] = ["10.0.0.7"]
    res = client.post("/api/news/sources", json={"url": PRIVATE_URL, "name": "Intranet"})
    assert res.status_code == 422
    assert "non-public" in res.json()["detail"]
    assert client.get("/api/news/sources").json()["counts"]["user"] == 0


def test_redirect_into_a_private_host_is_refused_at_the_hop(client):
    PRIVATE_HOSTS["intranet.example"] = ["10.0.0.7"]
    probe = client.post("/api/news/sources/probe", json={"url": REDIRECT_TO_PRIVATE_URL}).json()["probe"]
    assert probe["ok"] is False
    assert "non-public" in probe["error"]
    assert "https://intranet.example/feed.xml" not in REQUESTED


def test_a_public_redirect_is_followed_and_each_hop_is_checked(client):
    probe = client.post("/api/news/sources/probe", json={"url": REDIRECT_TO_PUBLIC_URL}).json()["probe"]
    assert probe["ok"] is True
    assert probe["items"] == 2
    assert REQUESTED == [REDIRECT_TO_PUBLIC_URL, GOOD_URL]


def test_store_opens_safely_from_parallel_threads(tmp_path):
    """Regression: parallel first opens of one registry file raised 'database is locked' (WAL switch)."""
    from concurrent.futures import ThreadPoolExecutor

    store = NewsSourceStore(tmp_path / "parallel.sqlite")
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: len(store.list()), range(16)))
    assert set(results) == {len(builtin_feed_urls())}
