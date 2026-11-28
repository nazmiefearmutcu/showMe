"""AV row labels: media type and titles are honest (AV#7).

* Podcast rows carried the enclosure MIME type (audio/mpeg) as media_type while
  the manifest enumerates podcast. media_type is now "podcast"; the MIME type
  stays in enclosure_type.
* Podcast event_date was the raw RFC 2822 pubDate, which the pane cut to ten
  characters ("Wed, 19 Au"). event_date is now an ISO date.
* SEC titles repeated the form ("AAPL 10-K — 10-K") because the primary doc
  description equals the form. The duplicate is dropped.

Network is patched.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime

from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.news import av as av_mod
from showme.engine.functions.news.av import AVFunction
from tests._awareness_fakes import aw_from_sec_payload

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


class _FakeResp:
    def __init__(self, text):
        self.text = text
        self.status_code = 200


class _FakeClient:
    def __init__(self, *a, **k):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def get(self, url):
        return _FakeResp(_rss())


def _rss():
    pub = datetime(2026, 10, 19, 9, 0, tzinfo=timezone.utc)
    return f"""<?xml version="1.0"?>
<rss version="2.0"><channel><title>Planet Money</title>
<item><title>Yield curve episode</title><link>https://example.com/ep</link>
<pubDate>{format_datetime(pub)}</pubDate>
<enclosure url="https://example.com/ep.mp3" type="audio/mpeg" length="1"/>
<itunes:duration xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">22:05</itunes:duration>
</item></channel></rss>"""


def test_podcast_row_is_typed_podcast_with_iso_date(monkeypatch):
    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _FakeClient)
    # Keep the window wide so the fixed 2026-10-19 episode is in range.
    result = asyncio.run(AVFunction().execute(instrument=None, date_range="all"))
    rows = result.data["rows"]
    assert rows, result.data
    row = rows[0]
    assert row["media_type"] == "podcast", row
    assert row["enclosure_type"] == "audio/mpeg"
    assert row["event_date"] == "2026-10-19", row
    assert row["published"]  # raw RFC 2822 value is kept for reference


def _sec(monkeypatch, form, desc, items):
    fn = AVFunction()
    today = datetime.now(timezone.utc).date()
    d = (today - timedelta(days=2)).isoformat()

    async def _get_json(url, headers, timeout):
        return {
            "filings": {
                "recent": {
                    "form": [form],
                    "filingDate": [d],
                    "reportDate": [""],
                    "accessionNumber": ["0000320193-26-000026"],
                    "primaryDocument": ["doc.htm"],
                    "primaryDocDescription": [desc],
                    "items": [items],
                }
            }
        }

    monkeypatch.setattr(av_mod, "aw_get", aw_from_sec_payload(_get_json))
    return asyncio.run(fn.execute(instrument=AAPL)).data["rows"][0]


def test_sec_title_does_not_repeat_the_form(monkeypatch):
    row = _sec(monkeypatch, "10-K", "10-K", "")
    assert row["title"] == "AAPL 10-K", row["title"]


def test_sec_title_uses_items_when_description_is_just_the_form(monkeypatch):
    row = _sec(monkeypatch, "8-K", "8-K", "2.02,9.01")
    assert row["title"] == "AAPL 8-K — Items 2.02,9.01", row["title"]


def test_def14a_is_not_an_awareness_filing_so_no_row_is_invented(monkeypatch):
    # Awareness does not store DEF 14A, and no description is invented for a filing row.
    fn = AVFunction()
    today = datetime.now(timezone.utc).date()
    recent = {
        "form": ["DEF 14A"],
        "filingDate": [(today - timedelta(days=2)).isoformat()],
        "accessionNumber": ["0000320193-26-000005"],
        "primaryDocument": ["def14a.htm"],
    }
    monkeypatch.setattr(av_mod, "aw_get", aw_from_sec_payload(lambda *a: {"filings": {"recent": recent}}))
    payload = asyncio.run(fn.execute(instrument=AAPL)).data
    assert payload["rows"] == [], payload["rows"]
