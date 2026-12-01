"""Optional alert channels (webhook, email): configuration, payload and failure handling.

The HTTP call and the SMTP sender are replaced with stubs; nothing reaches the network.
"""
from __future__ import annotations

import json
from typing import Any

import pytest

from showme.engine.services import alert_engine as ae
from showme.engine.services import email_service


class _Resp:
    def __init__(self, status: int) -> None:
        self.status = status

    def __enter__(self) -> "_Resp":
        return self

    def __exit__(self, *exc: object) -> None:
        return None


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for key in ("ALERT_WEBHOOK_URL", "ALERT_EMAIL_TO", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"):
        monkeypatch.delenv(key, raising=False)


def test_webhook_is_unconfigured_without_an_http_url(monkeypatch) -> None:
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "file:///etc/passwd")
    assert ae.webhook_url() is None
    channels = {c["id"]: c for c in ae.notification_channels()}
    assert channels["webhook"]["configured"] is False
    assert "ALERT_WEBHOOK_URL" in channels["webhook"]["note"]


def test_webhook_posts_the_fire_event_as_json(monkeypatch) -> None:
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")
    seen: dict[str, Any] = {}

    def fake_urlopen(req, timeout):
        seen["url"] = req.full_url
        seen["method"] = req.get_method()
        seen["body"] = json.loads(req.data.decode("utf-8"))
        seen["ctype"] = req.get_header("Content-type")
        seen["timeout"] = timeout
        return _Resp(200)

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    event = {"condition": "AAPL price > 200", "context": "quote 2026-11-30T10:00:00Z"}
    assert ae.webhook_notifier(event) is True
    assert seen["url"] == "https://hooks.example.test/alerts"
    assert seen["method"] == "POST"
    assert seen["body"] == event
    assert seen["ctype"] == "application/json"
    assert seen["timeout"] == ae._WEBHOOK_TIMEOUT_S


@pytest.mark.parametrize("status", [199, 300, 404, 500])
def test_webhook_non_2xx_answers_are_reported_as_failures(monkeypatch, status) -> None:
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")
    monkeypatch.setattr("urllib.request.urlopen", lambda req, timeout: _Resp(status))
    assert ae.webhook_notifier({"condition": "x"}) is False


def test_webhook_network_errors_never_raise(monkeypatch) -> None:
    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/alerts")

    def boom(req, timeout):
        raise OSError("connection refused")

    monkeypatch.setattr("urllib.request.urlopen", boom)
    assert ae.webhook_notifier({"condition": "x"}) is False


def test_webhook_notifier_is_a_no_op_when_not_configured(monkeypatch) -> None:
    called = []
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **k: called.append(1))
    assert ae.webhook_notifier({"condition": "x"}) is False
    assert called == []


def test_email_needs_smtp_and_a_recipient(monkeypatch) -> None:
    monkeypatch.setenv("SMTP_HOST", "smtp.example.test")
    monkeypatch.setenv("SMTP_USER", "u")
    monkeypatch.setenv("SMTP_PASSWORD", "p")
    channels = {c["id"]: c for c in ae.notification_channels()}
    assert channels["email"]["configured"] is False
    assert "ALERT_EMAIL_TO" in channels["email"]["note"]
    assert ae.email_notifier({"condition": "x"}) is False


def test_email_sends_the_fire_event_to_the_configured_recipient(monkeypatch) -> None:
    for key, value in {
        "SMTP_HOST": "smtp.example.test", "SMTP_USER": "u", "SMTP_PASSWORD": "p",
        "ALERT_EMAIL_TO": "ops@example.test",
    }.items():
        monkeypatch.setenv(key, value)
    sent: list[dict[str, Any]] = []

    def fake_send(**kwargs: Any) -> bool:
        sent.append(kwargs)
        return True

    monkeypatch.setattr(email_service, "send_email", fake_send)
    assert ae.email_notifier({"condition": "BTC cross up"}) is True
    assert sent[0]["to"] == "ops@example.test"
    assert sent[0]["subject"] == "ShowMe Alert: BTC cross up"
    assert "BTC cross up" in sent[0]["text"]


def test_attach_registers_only_the_configured_channels(monkeypatch) -> None:
    class _Engine:
        def __init__(self) -> None:
            self.notifiers: list[Any] = []

        def add_notifier(self, fn: Any) -> None:
            self.notifiers.append(fn)

    engine = _Engine()
    assert ae.attach_configured_notifiers(engine) == []
    assert engine.notifiers == []

    monkeypatch.setenv("ALERT_WEBHOOK_URL", "https://hooks.example.test/a")
    assert ae.attach_configured_notifiers(engine) == ["webhook"]
    assert engine.notifiers == [ae.webhook_notifier]


def test_history_channel_is_always_reported_as_configured() -> None:
    channels = {c["id"]: c for c in ae.notification_channels()}
    assert channels["history"]["configured"] is True
