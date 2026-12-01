"""Full-article analysis input for POST /api/news/analyze (no network, no real LLM).

Covers the public-address guard, the paragraph extractor, the bounded fetch over a mock transport,
and the route: the lead article text reaches the prompt, the input basis and fetch note say what
was used, failed fetches fall back to the headline and summary, and cached rows keep their basis.
"""

from __future__ import annotations

import socket

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.agents import llm_router
from showme.engine.services import news_ai
from showme.server_routes import news_ai as news_ai_routes

PUBLIC_IP = "93.184.216.34"
PRIVATE_IP = "10.0.0.7"
LONG_PARAGRAPH = "The central bank kept its policy rate unchanged and signalled patience. " * 8

ARTICLE_HTML = f"""<!doctype html><html><head><script>var x = "NO";</script></head>
<body><nav><p>Menu link text</p></nav>
<article><h1>Fed holds</h1><p>{LONG_PARAGRAPH}</p><p>Second paragraph with detail.</p>
<form><p>Subscribe now</p></form></article><footer><p>Footer text</p></footer></body></html>"""


def _resolver(*addresses: str):
    def fake(host, port, type=0, **kwargs):  # noqa: ARG001 - mirrors socket.getaddrinfo
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (addr, port)) for addr in addresses]

    return fake


@pytest.fixture()
def cache_file(tmp_path, monkeypatch):
    path = tmp_path / "news_ai.sqlite"
    monkeypatch.setattr(news_ai, "cache_path", lambda: path)
    return path


@pytest.fixture()
def client(cache_file) -> TestClient:  # noqa: ARG001 - the cache fixture redirects storage
    app = FastAPI()
    news_ai_routes.register(app, None)
    return TestClient(app)


# ------------------------------------------------------------ public address guard


def test_public_http_url_resolving_to_public_address_is_allowed(monkeypatch) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", _resolver(PUBLIC_IP))
    assert news_ai.http_url_is_public("https://news.example.com/a/1") is True


def test_private_loopback_and_mixed_resolution_are_refused(monkeypatch) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", _resolver(PRIVATE_IP))
    assert news_ai.http_url_is_public("https://intranet.example.com/a") is False
    monkeypatch.setattr(socket, "getaddrinfo", _resolver("127.0.0.1"))
    assert news_ai.http_url_is_public("http://rebind.example.com/") is False
    # One public and one private address: every address must be public.
    monkeypatch.setattr(socket, "getaddrinfo", _resolver(PUBLIC_IP, PRIVATE_IP))
    assert news_ai.http_url_is_public("https://mixed.example.com/") is False


def test_non_http_schemes_and_local_names_are_refused_without_dns(monkeypatch) -> None:
    def no_dns(*args, **kwargs):  # pragma: no cover - must not be reached
        raise AssertionError("DNS must not be consulted for these URLs")

    monkeypatch.setattr(socket, "getaddrinfo", no_dns)
    for url in ("file:///etc/hosts", "ftp://example.com/x", "http://localhost:8000/", "http://box.local/x", ""):
        assert news_ai.http_url_is_public(url) is False


def test_unresolvable_host_is_refused(monkeypatch) -> None:
    def fails(*args, **kwargs):
        raise socket.gaierror("no such host")

    monkeypatch.setattr(socket, "getaddrinfo", fails)
    assert news_ai.http_url_is_public("https://nowhere.example.invalid/") is False


# ------------------------------------------------------------ extractor


def test_extractor_keeps_paragraphs_and_drops_page_chrome() -> None:
    text = news_ai.extract_article_text(ARTICLE_HTML)
    assert "Second paragraph with detail." in text
    assert "NO" not in text.split()  # script body is not article text
    assert "Menu link text" not in text
    assert "Subscribe now" not in text
    assert "Footer text" not in text


def test_extractor_caps_the_text_length() -> None:
    html = "<p>" + ("word " * 5000) + "</p>"
    assert len(news_ai.extract_article_text(html)) <= news_ai.FULL_TEXT_MAX_CHARS


def test_extractor_on_markup_without_paragraphs_returns_empty() -> None:
    assert news_ai.extract_article_text("<div>only a div</div>") == ""


# ------------------------------------------------------------ bounded fetch


def _transport(status: int = 200, content_type: str = "text/html; charset=utf-8", body: str = ARTICLE_HTML):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, headers={"content-type": content_type}, content=body.encode("utf-8"))

    return httpx.MockTransport(handler)


@pytest.mark.asyncio
async def test_fetch_returns_article_text_from_an_html_page(monkeypatch) -> None:
    monkeypatch.setattr(news_ai, "http_url_is_public", lambda url: True)
    text = await news_ai.fetch_article_text("https://news.example.com/a", transport=_transport())
    assert text is not None and "central bank kept its policy rate" in text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kwargs",
    [
        {"status": 302},  # redirects are not followed, so the public check cannot be bypassed
        {"status": 500},
        {"content_type": "application/pdf"},
        {"body": "<p>too short</p>"},
    ],
)
async def test_fetch_gives_none_when_the_page_is_not_usable(monkeypatch, kwargs) -> None:
    monkeypatch.setattr(news_ai, "http_url_is_public", lambda url: True)
    assert await news_ai.fetch_article_text("https://news.example.com/a", transport=_transport(**kwargs)) is None


@pytest.mark.asyncio
async def test_fetch_refuses_private_hosts_before_any_request(monkeypatch) -> None:
    monkeypatch.setattr(news_ai, "http_url_is_public", lambda url: False)

    def must_not_call(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        raise AssertionError("no request may be made to a non-public host")

    text = await news_ai.fetch_article_text(
        "http://10.0.0.1/x", transport=httpx.MockTransport(must_not_call)
    )
    assert text is None


# ------------------------------------------------------------ route


ANALYZE_WITH_LINK = {
    "story_id": "story-full-1",
    "title": "Fed holds rates",
    "summary": "The Fed kept rates unchanged.",
    "language": "en",
    "url": "https://news.example.com/a/1",
}
MODEL_JSON = '{"summary": "Fed held rates.", "key_points": ["Unchanged"], "urgency": "medium"}'


def _capturing_llm(monkeypatch, text: str = MODEL_JSON):
    seen: dict[str, object] = {"calls": 0, "user": ""}

    async def fake(self, req):  # noqa: ARG001
        seen["calls"] = int(seen["calls"]) + 1  # type: ignore[index]
        seen["user"] = req.user
        return llm_router.LLMResult(text=text, model="claude-haiku")

    monkeypatch.setattr(llm_router.LLMRouter, "complete", fake)
    return seen


def test_analyze_uses_the_fetched_article_text_and_says_so(client, monkeypatch) -> None:
    seen = _capturing_llm(monkeypatch)

    async def fetch(url, *, transport=None):  # noqa: ARG001
        return "The central bank kept its policy rate unchanged and signalled patience."

    monkeypatch.setattr(news_ai, "fetch_article_text", fetch)
    res = client.post("/api/news/analyze", json=ANALYZE_WITH_LINK).json()
    assert res["status"] == "ok" and res["input_basis"] == "full_article"
    assert res["fetch_note"] == news_ai.FETCH_NOTE_FULL
    assert "signalled patience" in str(seen["user"])
    assert res["model"] == "claude-haiku" and res["model_generated"] is True


def test_failed_fetch_falls_back_to_headline_with_a_clear_note(client, monkeypatch) -> None:
    seen = _capturing_llm(monkeypatch)

    async def fetch(url, *, transport=None):  # noqa: ARG001
        return None

    monkeypatch.setattr(news_ai, "fetch_article_text", fetch)
    res = client.post("/api/news/analyze", json=ANALYZE_WITH_LINK).json()
    assert res["input_basis"] == "headline_and_summary"
    assert res["fetch_note"] == news_ai.FETCH_NOTE_FAILED
    assert "Article text" not in str(seen["user"])


def test_fetch_exception_never_breaks_the_analysis(client, monkeypatch) -> None:
    _capturing_llm(monkeypatch)

    async def boom(url, *, transport=None):  # noqa: ARG001
        raise RuntimeError("network stack exploded")

    monkeypatch.setattr(news_ai, "fetch_article_text", boom)
    res = client.post("/api/news/analyze", json=ANALYZE_WITH_LINK).json()
    assert res["status"] == "ok" and res["input_basis"] == "headline_and_summary"


def test_story_without_link_states_it_has_no_article(client, monkeypatch) -> None:
    _capturing_llm(monkeypatch)
    body = {k: v for k, v in ANALYZE_WITH_LINK.items() if k != "url"}
    res = client.post("/api/news/analyze", json=body).json()
    assert res["fetch_note"] == news_ai.FETCH_NOTE_NO_LINK
    assert res["input_basis"] == "headline_and_summary"


def test_cached_result_keeps_the_basis_it_was_built_from(client, monkeypatch) -> None:
    seen = _capturing_llm(monkeypatch)

    async def fetch(url, *, transport=None):  # noqa: ARG001
        return "Article body text for the cache test."

    monkeypatch.setattr(news_ai, "fetch_article_text", fetch)
    first = client.post("/api/news/analyze", json=ANALYZE_WITH_LINK).json()
    second = client.post("/api/news/analyze", json=ANALYZE_WITH_LINK).json()
    assert first["cached"] is False and second["cached"] is True
    assert second["input_basis"] == "full_article"
    assert second["fetch_note"] == news_ai.FETCH_NOTE_FULL
    assert second["analysis"]["summary"] == "Fed held rates."
    assert seen["calls"] == 1


def test_legacy_cache_row_without_basis_reads_as_headline_based(client, monkeypatch, cache_file) -> None:  # noqa: ARG001
    body = {"story_id": "legacy-1", "title": "Old story", "summary": None, "language": "en"}
    lang = news_ai.analysis_cache_lang("en", "Old story", None)
    news_ai.cache_put("legacy-1", news_ai.ANALYSIS_KIND, lang, {"summary": "Old analysis."}, "claude-old")
    res = client.post("/api/news/analyze", json=body).json()
    assert res["cached"] is True and res["analysis"] == {"summary": "Old analysis."}
    assert res["input_basis"] == "headline_and_summary"
    assert res["fetch_note"] == news_ai.FETCH_NOTE_HEADLINE


def test_prompt_includes_article_text_only_when_supplied() -> None:
    _, user = news_ai.analysis_prompt("T", "S", "en")
    assert "Article text" not in user
    _, user = news_ai.analysis_prompt("T", "S", "en", "Body paragraph.")
    assert "Body paragraph." in user
