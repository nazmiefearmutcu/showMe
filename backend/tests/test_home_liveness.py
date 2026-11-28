"""Home-dashboard liveness fixes (2026-09-15).

Covers three regressions reported from the Welcome home page:

* **newsflow / BRIEF emptied by the routed timeout default** — every routed
  news-category call was clamped to a 3s budget while the RSS fan-out
  routinely needs 6-9s, so TOP/BRIEF returned "rss: timed out after 3.0s"
  with zero rows. News category now defaults to a 10s budget.
* **sentiment gauge inert** — the X chain (search-engine scrape + bundled
  RoBERTa model) is unavailable on this host (engines blocked, model bundle
  missing). ``symbol_chip`` now falls back to live author-labelled Stocktwits
  tags behind an X-chain circuit breaker.
* portfolio add-position route coverage lives in ``test_portfolio_route.py``.
"""
from __future__ import annotations


from showme import server
from showme.engine.data_sources.awareness import client as aw_client


# ---- news routing timeouts -------------------------------------------------


def test_news_category_defaults_get_ten_second_budget() -> None:
    params = server._route_function_params("TOP", {})
    assert params["timeout"] == 10
    # TOP reads the Awareness service, not the legacy RSS ``news_timeout`` budget, so the
    # routed key is dropped (commit 0b9f28f). Its real budget is the Awareness HTTP timeout,
    # which must stay inside the 10s news ceiling.
    assert "news_timeout" not in params
    assert aw_client.REQUEST_TIMEOUT <= params["timeout"]


def test_brief_category_default_is_ten_seconds() -> None:
    params = server._route_function_params("BRIEF", {})
    assert params["news_timeout"] == 10


def test_non_news_category_keeps_tight_three_second_budget() -> None:
    params = server._route_function_params("GP", {})
    assert params["timeout"] == 3
    assert params["news_timeout"] == 3


def test_explicit_caller_timeout_wins_over_news_default() -> None:
    params = server._route_function_params("TOP", {"news_timeout": 4, "timeout": 4})
    assert params["news_timeout"] == 4
    assert params["timeout"] == 4
