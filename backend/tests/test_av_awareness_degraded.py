"""AV must not present an empty Awareness answer as 'no filings' while its provider is down.

Awareness can answer 200 with an empty ``data`` list while the SEC filings provider is
down or degraded. AV reports that as an outage (provider_unavailable), never as a
confirmed absence. Network is patched through the ``aw_get`` seam.
"""
from __future__ import annotations

import asyncio
from datetime import date, timedelta

from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.news import av as av_mod
from showme.engine.functions.news.av import AVFunction
from tests._awareness_fakes import aw_filings_stub, filing_event

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def _recent_day() -> str:
    return (date.today() - timedelta(days=3)).isoformat()


def test_empty_answer_with_degraded_provider_is_provider_unavailable(monkeypatch):
    fn = AVFunction()
    monkeypatch.setattr(av_mod, "aw_get", aw_filings_stub([], degraded=["sec.submissions"]))

    result = asyncio.run(fn.execute(instrument=AAPL))

    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert "sec.submissions" in result.data["reason"]
    assert "no SEC filings" not in result.data["reason"]
    assert result.sources == ["awareness:filings"]


def test_empty_answer_with_healthy_provider_stays_empty(monkeypatch):
    fn = AVFunction()
    monkeypatch.setattr(av_mod, "aw_get", aw_filings_stub([], degraded=[]))

    result = asyncio.run(fn.execute(instrument=AAPL))

    assert result.data["status"] == "empty"
    assert "no SEC filings" in result.data["reason"]


def test_rows_with_degraded_provider_carry_an_incomplete_warning(monkeypatch):
    fn = AVFunction()
    events = [filing_event("8-K", _recent_day(), "0000320193-26-000003", "https://www.sec.gov/Archives/c.htm")]
    monkeypatch.setattr(av_mod, "aw_get", aw_filings_stub(events, degraded=["sec.submissions"]))

    result = asyncio.run(fn.execute(instrument=AAPL))

    assert result.data["status"] == "ok"
    assert result.data["count"] == 1
    assert any("sec.submissions" in w and "incomplete" in w for w in result.warnings), result.warnings
