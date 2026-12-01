"""Suite-wide isolation: tests never read or write the user's real app home.

Before 2026-11-08 there was no conftest, so any test that touched the
portfolio, margin, order or tax-lot stores without setting ``SHOWME_HOME``
itself resolved ``%APPDATA%\\showMe`` (or ``~/Library/Application Support``)
and could read the user's real portfolio or write files into it — e.g. the
margin engine creating ``runtime/margin_config.json``.

``SHOWME_HOME`` is pointed at a throwaway directory before any test module
imports ``showme`` (paths are resolved at call time via
``showme.app_paths``). Tests that set their own ``SHOWME_HOME`` still win.
Bots never start in test-built apps.
"""
from __future__ import annotations

import os
import shutil
import tempfile

import pytest

_TEST_HOME = tempfile.mkdtemp(prefix="showme-test-home-")
os.environ["SHOWME_HOME"] = _TEST_HOME
os.environ.setdefault("SHOWME_DISABLE_BOTS", "1")
# Tests never spawn the awareness-markets service from a local virtualenv.
os.environ.setdefault("SHOWME_AWARENESS_AUTOSTART", "0")
# The in-memory credential backend is plaintext and needs this explicit opt-in
# (SEC-6). Tests only; test_credential_plaintext_guard.py clears it itself.
os.environ.setdefault("SHOWME_ALLOW_PLAINTEXT_VAULT", "1")


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "real_awareness_status: keep the real Awareness /status freshness path (no offline stub).",
    )


def pytest_unconfigure(config):  # noqa: ARG001 - pytest hook signature
    shutil.rmtree(_TEST_HOME, ignore_errors=True)


# Every dataset the Awareness functions ask /status about.
_STUB_FRESH_DATASETS = ("news", "econ", "corp", "sentiment.market", "sentiment.positioning", "sentiment.social")


@pytest.fixture(autouse=True)
def _awareness_status_offline(request, monkeypatch):
    """Answer Awareness ``/status`` from a fresh in-memory stub, so no test reaches the live service.

    Freshness is a liveness gate: a dataset that is missing, empty or unreadable makes an answer non-live. Suites
    that assert live answers therefore need every dataset reported fresh, and they must not depend on whatever the
    running Awareness service reports today. Tests that exercise the freshness path itself carry the
    ``real_awareness_status`` marker and keep the real client.
    """
    if request.node.get_closest_marker("real_awareness_status") is not None:
        yield
        return
    from datetime import datetime, timezone

    from showme.engine.data_sources.awareness import freshness

    async def _fresh_stub(client):  # noqa: ARG001 - signature of freshness.load_status
        now = datetime.now(timezone.utc).isoformat()
        rows = [
            {
                "dataset": name,
                "description": f"stub {name}",
                "newest_at": now,
                "age_minutes": 0.0,
                "fresh_within_minutes": 120,
                "status": "fresh",
                "providers": [],
            }
            for name in _STUB_FRESH_DATASETS
        ]
        return freshness.StatusSnapshot(fetched_mono=0.0, rows=rows, reason=None, generated_at=now)

    monkeypatch.setattr(freshness, "load_status", _fresh_stub)
    yield


@pytest.fixture(autouse=True)
def _clear_model_load_failure_latches():
    """A failed FinBERT/Whisper load latches for the process lifetime (by design,
    so production does not retry a 300 MB load per request). In the test process
    one test that makes the load fail (network cut, patched transformers) must
    not decide every later model test: clear only the failure latch, never a
    loaded instance, before each test."""
    import sys

    for mod_name, cls_name in (("showme.finbert_analyzer", "FinBertAnalyzer"),
                               ("showme.whisper_analyzer", "WhisperAnalyzer")):
        mod = sys.modules.get(mod_name)
        cls = getattr(mod, cls_name, None) if mod else None
        if cls is not None and getattr(cls, "_load_failed", False):
            cls._load_failed = False
            if hasattr(cls, "_load_error"):
                cls._load_error = None
    yield


@pytest.fixture(autouse=True)
def _isolate_api_key_vault():
    """API keys saved from Preferences live in the OS vault. Tests never touch
    the real vault (a developer's saved FRED key must not change adapter
    behaviour): every test starts with an empty in-memory vault."""
    from showme import secret_store

    class _EmptyVault:
        def __init__(self) -> None:
            self.items: dict[str, str] = {}

        def get(self, account: str) -> str | None:
            return self.items.get(account)

        def set(self, account: str, value: str) -> None:
            self.items[account] = value

        def delete(self, account: str) -> bool:
            return self.items.pop(account, None) is not None

    secret_store.set_vault_for_tests(_EmptyVault())
    try:
        yield
    finally:
        secret_store.set_vault_for_tests(None)


@pytest.fixture(autouse=True)
def _clear_coingecko_token_prices():
    """CoinGecko token prices are cached per process for a few minutes; tests start without them."""
    from showme.engine.data_sources.crypto import onchain_wallet

    onchain_wallet.clear_price_cache()
    yield
    onchain_wallet.clear_price_cache()


@pytest.fixture(autouse=True)
def _reset_poly_full_universe():
    """Each test starts with no Polymarket full-universe snapshot (in-process cache)."""
    from showme.engine.data_sources.alt import polymarket_universe

    polymarket_universe.reset()
    yield
    polymarket_universe.reset()


@pytest.fixture(autouse=True)
def _no_live_news_feed_block(monkeypatch):
    """NI and TOP start the enabled-feed block; with the registry's built-in feeds enabled that is a network
    round. Tests keep it off unless they turn it on (test_news_source_feed_block.py does, with a mock transport)."""
    from showme.engine.services import news_source_items

    monkeypatch.setattr(news_source_items, "FEED_BLOCK_ENABLED", False)
