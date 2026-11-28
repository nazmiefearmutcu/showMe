"""X scraping is gone (owner policy); the flag is informational only (fakes, no network)."""

from __future__ import annotations

import pathlib

import pytest

import showme
from showme import x_analysis, x_spontaneous


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("SHOWME_ALLOW_SCRAPED_X", raising=False)
    x_analysis._reset_x_chain_breaker()
    yield
    x_analysis._reset_x_chain_breaker()


@pytest.mark.parametrize("value", ["", "0", "false", "no", "off"])
def test_flag_is_off_unless_explicitly_enabled(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", value)
    assert x_spontaneous.scraped_x_enabled() is False


@pytest.mark.parametrize("value", ["1", "true", "YES", " on "])
def test_flag_turns_on_only_for_explicit_truthy_values(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", value)
    assert x_spontaneous.scraped_x_enabled() is True


@pytest.mark.parametrize("flag", [None, "1"])
def test_search_never_returns_posts(monkeypatch: pytest.MonkeyPatch, flag: str | None) -> None:
    if flag is not None:
        monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", flag)
    assert x_spontaneous.SpontaneousXScraper().search("AAPL", limit=20) == []


def test_scraper_has_no_fetch_strategies_left() -> None:
    names = dir(x_spontaneous)
    for forbidden in (
        "_GuestTokenCache",
        "_NitterPool",
        "_SearchEngineThrottle",
        "PUBLIC_NITTER_INSTANCES",
        "PUBLIC_BEARER",
        "USER_AGENT",
    ):
        assert forbidden not in names
    cls = x_spontaneous.SpontaneousXScraper
    for forbidden in (
        "_search_nitter",
        "_search_jina",
        "_search_brave_syndication",
        "_search_ddg_syndication",
        "_search_bing_syndication",
    ):
        assert not hasattr(cls, forbidden)


def test_analyzer_chain_is_unavailable_when_off() -> None:
    assert x_analysis._x_chain_available() is False


def test_flag_does_not_enable_a_fetch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", "1")
    diag = x_spontaneous.SpontaneousXScraper().diagnostics()
    assert diag["scraped_x_enabled"] is True
    assert diag["backends"] == {}
    assert "no honest X source" in diag["warning"]
    assert x_spontaneous.SpontaneousXScraper().search("AAPL", limit=5) == []


def test_diagnostics_say_so_when_off() -> None:
    diag = x_spontaneous.SpontaneousXScraper().diagnostics()
    assert diag["scraped_x_enabled"] is False
    assert diag["backends"] == {}
    assert "SHOWME_ALLOW_SCRAPED_X" in diag["warning"]


def test_no_bot_protection_impersonation_remains_in_showme_sources() -> None:
    root = pathlib.Path(showme.__file__).resolve().parent
    hits = [
        str(p)
        for p in root.rglob("*.py")
        if "impersonate=" in p.read_text(encoding="utf-8", errors="ignore")
    ]
    assert hits == []


def test_no_scraping_hosts_remain_in_showme_sources() -> None:
    root = pathlib.Path(showme.__file__).resolve().parent
    needles = (
        "r.jina.ai",
        "nitter.",
        "guest/activate",
        "html.duckduckgo.com",
        "bing.com/search",
    )
    hits = []
    for p in root.rglob("*.py"):
        text = p.read_text(encoding="utf-8", errors="ignore")
        hits.extend(f"{p.name}:{needle}" for needle in needles if needle in text)
    assert hits == []
