"""Per-story AI analysis and translation for the news panes.

Two honest paths, both keyed by story id and cached in a local SQLite file under the app
runtime directory:

* Analysis asks the configured LLM router (``engine.agents.llm_router``) for structured
  JSON. The lead article text is fetched from the publisher page when the story has a public
  http(s) link; otherwise, or when the fetch fails, the analysis uses the headline and the feed
  summary and says so in ``fetch_note``. Without a configured LLM the result says so; nothing
  is invented. The output is model-generated and names the model.
* Translation calls a user-configured translation provider. Only DeepL is wired, and only
  when ``SHOWME_TRANSLATE_PROVIDER=deepl`` and a DeepL key are present. No unofficial
  endpoint is used by default, and without a provider the result is ``provider_required``.

The pure parsing and prompt helpers take no I/O so they can be tested directly.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Any

import httpx

from showme.app_paths import runtime_path

ANALYSIS_KIND = "analysis"
TRANSLATION_KIND = "translation"
MAX_KEY_POINTS = 6
MAX_LIST_ITEMS = 8
SENTIMENT_LABELS = ("positive", "negative", "neutral")
URGENCY_LEVELS = ("low", "medium", "high")
LLM_ANALYSIS_TIMEOUT_S = 45.0
TRANSLATE_TIMEOUT_S = 12.0
DEEPL_FREE_URL = "https://api-free.deepl.com/v2/translate"
DEEPL_PRO_URL = "https://api.deepl.com/v2/translate"

NO_LLM_MESSAGE = "Analysis needs an LLM provider. Configure an Anthropic or OpenAI key in Preferences."
NO_TRANSLATE_MESSAGE = (
    "Translation needs a provider. Set SHOWME_TRANSLATE_PROVIDER=deepl and a DeepL API key; "
    "no translation is shown until a provider answers."
)
FETCH_NOTE_HEADLINE = (
    "Full article text was not fetched. The analysis is based on the headline and the feed summary."
)
FETCH_NOTE_FAILED = (
    "Full article text could not be fetched from the publisher page. "
    "The analysis is based on the headline and the feed summary."
)
FETCH_NOTE_NO_LINK = (
    "This story has no public article link. The analysis is based on the headline and the feed summary."
)
FETCH_NOTE_FULL = "The analysis used the article text fetched from the publisher page."
BASIS_FULL = "full_article"
BASIS_HEADLINE = "headline_and_summary"
FULL_TEXT_TIMEOUT_S = 8.0
FULL_TEXT_MAX_BYTES = 1_000_000
FULL_TEXT_MAX_CHARS = 6000
MIN_FULL_TEXT_CHARS = 400
_SKIP_TAGS = frozenset({"script", "style", "noscript", "nav", "header", "footer", "aside", "form", "svg", "button"})

_SCHEMA = """
CREATE TABLE IF NOT EXISTS news_ai_cache (
    story_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    lang TEXT NOT NULL,
    payload TEXT NOT NULL,
    model TEXT,
    created_utc TEXT NOT NULL,
    PRIMARY KEY (story_id, kind, lang)
)
"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def cache_path():
    return runtime_path("news_ai.sqlite")


def _connect() -> sqlite3.Connection:
    con = sqlite3.connect(str(cache_path()), timeout=5)
    con.row_factory = sqlite3.Row
    con.execute(_SCHEMA)
    return con


def cache_get(story_id: str, kind: str, lang: str) -> dict[str, Any] | None:
    with _connect() as con:
        row = con.execute(
            "SELECT payload, model, created_utc FROM news_ai_cache WHERE story_id=? AND kind=? AND lang=?",
            (story_id, kind, lang),
        ).fetchone()
    if row is None:
        return None
    return {"payload": json.loads(row["payload"]), "model": row["model"], "created_utc": row["created_utc"]}


def cache_put(story_id: str, kind: str, lang: str, payload: dict[str, Any], model: str | None) -> str:
    created = _now_iso()
    with _connect() as con:
        con.execute(
            "INSERT OR REPLACE INTO news_ai_cache (story_id, kind, lang, payload, model, created_utc) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (story_id, kind, lang, json.dumps(payload, ensure_ascii=False), model, created),
        )
    return created


# ---------------------------------------------------------------- analysis


def analysis_input_digest(title: str, summary: str | None) -> str:
    """Short digest of the text the analysis was built from.

    The cache is keyed by story id, so a story whose headline or summary changes upstream
    needs a new key; this digest is part of the cache sub-key for that reason.
    """
    text = f"{title or ''}\n{summary or ''}".strip()
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]


def analysis_cache_lang(language: str | None, title: str, summary: str | None) -> str:
    """Cache sub-key: the language plus the input digest. A changed text is a cache miss."""
    return f"{(language or '').lower() or 'any'}#{analysis_input_digest(title, summary)}"


def analysis_prompt(
    title: str, summary: str | None, language: str | None, article_text: str | None = None
) -> tuple[str, str]:
    """System and user prompts asking for one JSON object and nothing else."""
    system = (
        "You analyse one news story for a financial terminal. Use ONLY the text supplied. "
        "Do not add facts that are not in it. Reply with one JSON object and no prose, with keys: "
        "summary (string, 2 sentences max), key_points (array of up to 6 short strings), "
        "risk_signals (array of strings), topics (array of short lowercase strings), "
        "sentiment ({label: positive|negative|neutral, confidence: number 0-1}), "
        "urgency (low|medium|high), outlook (one sentence), keywords (array of strings)."
    )
    user = f"Language: {language or 'unknown'}\nHeadline: {title}\nFeed summary: {summary or '(none)'}"
    if article_text:
        user += f"\nArticle text (from the publisher page):\n{article_text}"
    return system, user


# ------------------------------------------------------------- article text


def http_url_is_public(url: str) -> bool:
    """True only for an http(s) URL whose host resolves exclusively to public addresses.

    The backend fetches this URL on the user's behalf, so private, loopback, link-local and
    reserved addresses are refused (no SSRF into the local machine or the LAN). A host that does
    not resolve is refused too.
    """
    import ipaddress
    import socket
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        return False
    if parts.scheme not in ("http", "https") or not host:
        return False
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        return False
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError):
        return False
    addresses = {info[4][0] for info in infos}
    if not addresses:
        return False
    for raw in addresses:
        try:
            ip = ipaddress.ip_address(str(raw).split("%", 1)[0])
        except ValueError:
            return False
        if not ip.is_global:
            return False
    return True


class _ArticleTextParser(HTMLParser):
    """Collects the text of paragraph elements outside page chrome (scripts, nav, forms)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.paragraphs: list[str] = []
        self._skip_depth = 0
        self._in_p = False
        self._buf: list[str] = []

    def _flush(self) -> None:
        text = " ".join("".join(self._buf).split())
        if text:
            self.paragraphs.append(text)
        self._buf = []
        self._in_p = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:  # noqa: ARG002
        if tag in _SKIP_TAGS:
            self._skip_depth += 1
        elif tag == "p" and self._skip_depth == 0:
            self._flush()
            self._in_p = True

    def handle_endtag(self, tag: str) -> None:
        if tag in _SKIP_TAGS:
            self._skip_depth = max(0, self._skip_depth - 1)
        elif tag == "p":
            self._flush()

    def handle_data(self, data: str) -> None:
        if self._in_p and self._skip_depth == 0:
            self._buf.append(data)

    def close(self) -> None:
        super().close()
        self._flush()


def extract_article_text(html: str) -> str:
    """Plain article text from an HTML page: its paragraphs, joined, capped at FULL_TEXT_MAX_CHARS."""
    parser = _ArticleTextParser()
    try:
        parser.feed(html)
        parser.close()
    except Exception:  # noqa: BLE001 - malformed markup yields whatever paragraphs were read
        pass
    text = "\n".join(parser.paragraphs)
    return text[:FULL_TEXT_MAX_CHARS].strip()


async def fetch_article_text(url: str, *, transport: httpx.AsyncBaseTransport | None = None) -> str | None:
    """Lead article text from a public HTML page, or None when it cannot be read honestly.

    Redirects are not followed (a redirect target would skip the public-address check), the body
    is capped in bytes, and the text must reach MIN_FULL_TEXT_CHARS to count as article text.
    Every failure returns None so the caller falls back to the headline and summary.
    """
    if not await asyncio.to_thread(http_url_is_public, url):
        return None
    headers = {"User-Agent": "showMe-news-analysis/1.0", "Accept": "text/html,application/xhtml+xml;q=0.9"}
    try:
        async with httpx.AsyncClient(
            timeout=FULL_TEXT_TIMEOUT_S, follow_redirects=False, headers=headers, transport=transport
        ) as client:
            async with client.stream("GET", url) as resp:
                if resp.status_code != 200 or "html" not in resp.headers.get("content-type", "").lower():
                    return None
                buf = bytearray()
                async for chunk in resp.aiter_bytes():
                    buf.extend(chunk)
                    if len(buf) > FULL_TEXT_MAX_BYTES:
                        break
                encoding = resp.encoding or "utf-8"
    except (httpx.HTTPError, ValueError):
        return None
    try:
        html = bytes(buf).decode(encoding, errors="replace")
    except LookupError:
        html = bytes(buf).decode("utf-8", errors="replace")
    text = extract_article_text(html)
    return text if len(text) >= MIN_FULL_TEXT_CHARS else None


def _strings(value: Any, limit: int) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        text = str(item).strip() if item is not None else ""
        if text and text not in out:
            out.append(text[:300])
        if len(out) >= limit:
            break
    return out


def parse_analysis(text: str) -> dict[str, Any] | None:
    """The first JSON object in ``text``, validated into the analysis shape; None when there is none."""
    if not text:
        return None
    match = re.search(r"\{.*\}", text, re.DOTALL)
    if match is None:
        return None
    try:
        raw = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    if not isinstance(raw, dict):
        return None
    summary = str(raw.get("summary") or "").strip()
    sentiment_raw = raw.get("sentiment") if isinstance(raw.get("sentiment"), dict) else {}
    label = str(sentiment_raw.get("label") or "").lower()
    try:
        confidence = float(sentiment_raw.get("confidence"))
    except (TypeError, ValueError):
        confidence = None
    if confidence is not None:
        confidence = max(0.0, min(1.0, confidence))
    urgency = str(raw.get("urgency") or "").lower()
    analysis = {
        "summary": summary[:600] or None,
        "key_points": _strings(raw.get("key_points"), MAX_KEY_POINTS),
        "risk_signals": _strings(raw.get("risk_signals"), MAX_LIST_ITEMS),
        "topics": _strings(raw.get("topics"), MAX_LIST_ITEMS),
        "sentiment": {
            "label": label if label in SENTIMENT_LABELS else None,
            "confidence": confidence,
        },
        "urgency": urgency if urgency in URGENCY_LEVELS else None,
        "outlook": str(raw.get("outlook") or "").strip()[:300] or None,
        "keywords": _strings(raw.get("keywords"), MAX_LIST_ITEMS),
    }
    if not analysis["summary"] and not analysis["key_points"]:
        return None
    return analysis


# ------------------------------------------------------------- translation


def deepl_endpoint(key: str) -> str:
    """DeepL free keys end in ``:fx`` and use the free host."""
    return DEEPL_FREE_URL if key.strip().endswith(":fx") else DEEPL_PRO_URL


def translation_provider() -> tuple[str, str] | None:
    """``("deepl", key)`` when configured through the environment; None otherwise."""
    name = os.environ.get("SHOWME_TRANSLATE_PROVIDER", "").strip().lower()
    if name != "deepl":
        return None
    key = (os.environ.get("SHOWME_DEEPL_KEY") or os.environ.get("DEEPL_API_KEY") or "").strip()
    if not key:
        return None
    return "deepl", key


async def deepl_translate(
    texts: list[str],
    key: str,
    target: str = "EN",
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[str | None, list[str]]:
    """Translate ``texts``; returns (detected source language code, translations).

    Raises ``RuntimeError`` with a human-readable reason on any provider failure.
    """
    payload = {"text": texts, "target_lang": target}
    async with httpx.AsyncClient(timeout=TRANSLATE_TIMEOUT_S, transport=transport) as client:
        try:
            resp = await client.post(
                deepl_endpoint(key),
                headers={"Authorization": f"DeepL-Auth-Key {key}", "Content-Type": "application/json"},
                json=payload,
            )
        except httpx.HTTPError as exc:
            raise RuntimeError(f"DeepL request failed: {type(exc).__name__}") from exc
    if resp.status_code != 200:
        raise RuntimeError(f"DeepL returned HTTP {resp.status_code}")
    try:
        body = resp.json()
        items = body["translations"]
        out = [str(item["text"]) for item in items]
    except (ValueError, KeyError, TypeError) as exc:
        raise RuntimeError("DeepL returned an unexpected response") from exc
    detected = items[0].get("detected_source_language") if items else None
    return (str(detected).lower() if detected else None), out
