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
