"""X scraper is default-off behind SHOWME_ALLOW_SCRAPED_X (fakes, no network)."""

from __future__ import annotations

import pytest

from showme import x_analysis, x_spontaneous


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("SHOWME_ALLOW_SCRAPED_X", raising=False)
    x_analysis._reset_x_chain_breaker()
    yield
    x_analysis._reset_x_chain_breaker()


def _boom(*_a, **_k):
    raise AssertionError("no scraper backend may be called while X scraping is off")


@pytest.mark.parametrize("value", ["", "0", "false", "no", "off"])
def test_flag_is_off_unless_explicitly_enabled(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", value)
    assert x_spontaneous.scraped_x_enabled() is False


@pytest.mark.parametrize("value", ["1", "true", "YES", "on"])
def test_flag_turns_on_only_for_explicit_truthy_values(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", value)
    assert x_spontaneous.scraped_x_enabled() is True


def test_search_is_a_no_op_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    scraper = x_spontaneous.SpontaneousXScraper()
    for name in (
        "_search_brave_syndication",
        "_search_ddg_syndication",
        "_search_bing_syndication",
        "_search_nitter",
        "_search_jina",
    ):
        monkeypatch.setattr(scraper, name, _boom)
    monkeypatch.setattr(x_spontaneous, "_GUEST", type("G", (), {"get": _boom, "_token": None, "_expires_at": 0})())
    assert scraper.search("AAPL", limit=20) == []


def test_search_runs_backends_only_when_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", "1")
    scraper = x_spontaneous.SpontaneousXScraper()
    seen: list[str] = []

    def brave(query, limit):
        seen.append(query)
        return []

    monkeypatch.setattr(scraper, "_search_brave_syndication", brave)
    monkeypatch.setattr(scraper, "_search_ddg_syndication", lambda q, limit: [])
    monkeypatch.setattr(scraper, "_search_bing_syndication", lambda q, limit: [])
    monkeypatch.setattr(scraper, "_search_nitter", lambda q, limit: [])
    monkeypatch.setattr(scraper, "_search_jina", lambda q, limit: [])
    assert scraper.search("AAPL", limit=5) == []
    assert seen, "enabled scraper must reach its backends"


def test_analyzer_chain_is_unavailable_when_off() -> None:
    assert x_analysis._x_chain_available() is False


def test_diagnostics_say_so_when_off() -> None:
    diag = x_spontaneous.SpontaneousXScraper().diagnostics()
    assert diag["scraped_x_enabled"] is False
    assert diag["backends"]["brave_syndication"] is False
    assert diag["backends"]["guest_token"] is False
    assert diag["nitter_mirrors_active"] == []
    assert "SHOWME_ALLOW_SCRAPED_X" in diag["warning"]


def test_no_bot_protection_impersonation_remains_in_showme_sources() -> None:
    import pathlib

    import showme

    root = pathlib.Path(showme.__file__).resolve().parent
    hits = [
        str(p)
        for p in root.rglob("*.py")
        if "impersonate=" in p.read_text(encoding="utf-8", errors="ignore")
    ]
    assert hits == []
