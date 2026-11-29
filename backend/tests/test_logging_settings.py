"""Logging settings: validation, saving, applying to the running process and
the /api/logging/settings route. Everything writes under a temporary SHOWME_HOME."""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient

from showme import logging_settings as ls
from showme.logging_setup import configure_logging


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    prev_level = logging.getLogger().level
    yield tmp_path
    logging.getLogger().setLevel(prev_level)
    logging.getLogger("showme.mis").setLevel(logging.NOTSET)
    logging.getLogger("showme.alrt").setLevel(logging.NOTSET)


def test_defaults_when_nothing_is_saved(home):
    assert ls.load() == {"level": "info", "tags": {}, "json": False}


def test_validate_normalises_and_rejects_bad_input():
    clean = ls.validate({"level": "DEBUG", "tags": {"showme.mis": "Warning"}, "json": True})
    assert clean == {"level": "debug", "tags": {"showme.mis": "warning"}, "json": True}
    for bad in (
        {"level": "loud"},
        {"tags": {"Bad Name!": "info"}},
        {"tags": {"showme.mis": "trace"}},
        {"tags": ["showme.mis"]},
        {"json": "yes"},
        {"tags": {f"t{i}": "info" for i in range(ls.MAX_OVERRIDES + 1)}},
    ):
        with pytest.raises(ls.LoggingSettingsError):
            ls.validate(bad)


def test_save_then_load_round_trips(home):
    ls.save({"level": "warning", "tags": {"showme.alrt": "debug"}, "json": False})
    assert ls.load() == {"level": "warning", "tags": {"showme.alrt": "debug"}, "json": False}


def test_apply_sets_root_and_logger_levels(home):
    ls.apply({"level": "error", "tags": {"showme.mis": "debug"}, "json": False})
    assert logging.getLogger().level == logging.ERROR
    assert logging.getLogger("showme.mis").level == logging.DEBUG
    ls.apply({"level": "info", "tags": {}, "json": False})
    assert logging.getLogger("showme.mis").level == logging.NOTSET


def test_configure_logging_is_idempotent_after_apply(home):
    ls.apply({"level": "info", "tags": {}, "json": False})
    ls.apply({"level": "info", "tags": {}, "json": False})
    ours = [h for h in logging.getLogger().handlers if getattr(h, "_showme", False)]
    assert len(ours) == 2  # one console, one rotating file
    configure_logging("info")


def test_status_reports_the_folder_and_the_file(home):
    ls.save({"level": "info", "tags": {}, "json": False})
    st = ls.status()
    assert st["log_dir"] and st["log_dir"].startswith(str(home))
    assert st["current_file"].endswith("sidecar.log")
    assert st["levels"] == ["debug", "info", "warning", "error"]
    assert st["settings"]["level"] == "info"


def test_route_reads_saves_and_rejects(home):
    from showme.server import build_app

    client = TestClient(build_app(engine_root=None))
    got = client.get("/api/logging/settings").json()
    assert got["settings"]["level"] == "info"

    put = client.put(
        "/api/logging/settings",
        json={"level": "debug", "tags": {"showme.mis": "warning"}, "json": False},
    )
    assert put.status_code == 200
    assert put.json()["settings"]["tags"] == {"showme.mis": "warning"}
    assert logging.getLogger().level == logging.DEBUG
    assert logging.getLogger("showme.mis").level == logging.WARNING

    bad = client.put("/api/logging/settings", json={"level": "shout"})
    assert bad.status_code == 422
    assert client.get("/api/logging/settings").json()["settings"]["level"] == "debug"
