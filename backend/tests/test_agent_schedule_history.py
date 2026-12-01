"""Scheduled agent queries: run history in a saved conversation, notify-on-done and the route toggle.

The executor, the conversation store and the notifier channels are fakes; no network is touched.
"""
from __future__ import annotations

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import showme.engine.functions.equity.des  # noqa: F401 - registers the read-only code used by the agent
from showme.agents import studio
from showme.agents.scheduler import StudioScheduler, log_run_to_conversation, notify_run
from showme.assistant.conversations import ConversationStore
from showme.engine.services import notifiers


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


@pytest.fixture()
def conversations(tmp_path):
    return ConversationStore(tmp_path / "state" / "assistant_conversations.sqlite")


async def _ok_executor(code, params):
    return {"data": [{"x": 1}], "metadata": {"data_mode": "live"}}


def _agent(store):
    return store.save_agent({"name": "Daily desk", "functions": ["DES"]})


def test_each_scheduled_run_lands_in_one_conversation_per_schedule(store, conversations):
    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "Check AAPL"})
    scheduler = StudioScheduler(store=store, executor=_ok_executor, conversations=conversations)

    asyncio.run(scheduler.run_due())
    first = store.list_schedules()[0]
    assert first["conversation_id"]
    session = conversations.get_session(first["conversation_id"])
    assert session["title"].startswith("Schedule: Daily desk")
    assert [m["role"] for m in session["messages"]] == ["user", "assistant"]
    assert session["messages"][0]["content"] == "Check AAPL"
    answer = session["messages"][1]
    assert answer["content"].startswith("[ok]")
    assert answer["meta"]["method"] == "deterministic"
    assert answer["meta"]["cost_usd"] == 0.0
    assert answer["meta"]["schedule_id"] == sched["id"]

    # The next run appends to the same conversation instead of creating another one.
    # Make the interval schedule due again by clearing its last run in the store file.
    data = store._load()
    data["schedules"][0]["last_run_at"] = None
    data["runs"] = []
    store._save(data)
    asyncio.run(scheduler.run_due())
    again = store.list_schedules()[0]
    assert again["conversation_id"] == first["conversation_id"]
    assert len(conversations.get_session(first["conversation_id"])["messages"]) == 4


def test_a_deleted_schedule_conversation_is_recreated(store, conversations):
    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "daily"})
    run = {"id": "r1", "schedule_id": sched["id"], "status": "ok", "summary": "s", "query": "daily"}
    first_id = log_run_to_conversation(store, conversations, store.list_schedules()[0], run)
    conversations.delete_session(first_id)
    second_id = log_run_to_conversation(store, conversations, store.list_schedules()[0], run)
    assert second_id and second_id != first_id
    assert conversations.get_session(second_id)["messages"][1]["content"].startswith("[ok]")


def test_a_broken_conversation_store_does_not_fail_the_run(store):
    class _Broken:
        def append_turn(self, *args, **kwargs):
            raise OSError("disk full")

        def create_session(self, *args, **kwargs):
            raise OSError("disk full")

    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "daily"})
    runs = asyncio.run(StudioScheduler(store=store, executor=_ok_executor, conversations=_Broken()).run_due())
    assert len(runs) == 1 and runs[0]["status"] == "ok"
    assert store.list_schedules()[0]["conversation_id"] is None
    assert sched["id"] == runs[0]["schedule_id"]


def test_notify_on_done_sends_ok_runs_through_configured_channels(store, conversations, monkeypatch):
    sent = []

    def slack(event):
        sent.append(("slack", event))
        return True

    def discord(event):
        return False

    monkeypatch.setattr(notifiers, "all_configured_notifiers", lambda: [slack, discord])
    agent = _agent(store)
    store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "daily", "notify_on_done": True})
    runs = asyncio.run(StudioScheduler(store=store, executor=_ok_executor, conversations=conversations).run_due())
    assert runs[0]["notified"] == ["slack"]
    assert sent[0][1]["condition"].startswith("Scheduled query finished")


def test_notify_is_skipped_for_failed_runs_and_when_off(store, conversations, monkeypatch):
    calls = []
    monkeypatch.setattr(notifiers, "all_configured_notifiers", lambda: [lambda e: calls.append(e) or True])

    async def broken(code, params):
        raise RuntimeError("down")

    agent = _agent(store)
    store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "daily", "notify_on_done": True})
    runs = asyncio.run(StudioScheduler(store=store, executor=broken, conversations=conversations).run_due())
    assert runs[0]["status"] == "error" and runs[0]["notified"] is None
    assert calls == []


def test_no_configured_channel_means_nothing_is_sent_and_the_run_says_so(monkeypatch):
    monkeypatch.setattr(notifiers, "all_configured_notifiers", lambda: [])
    assert notify_run({"id": "s", "agent_name": "a"}, {"status": "ok", "answered": 1, "failed": 0}) == []


def test_notify_toggle_is_stored_and_defaults_off(store):
    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60})
    assert sched["notify_on_done"] is False
    assert store.set_schedule_notify(sched["id"], True)["notify_on_done"] is True
    with pytest.raises(studio.NotFound):
        store.set_schedule_notify("missing", True)


@pytest.fixture()
def client(store):
    from showme.server_routes import agent_studio

    app = FastAPI()
    agent_studio.register(app, None)
    return TestClient(app)


def test_patch_route_sets_notify_and_keeps_enabled_behaviour(client, store):
    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60})
    on = client.patch(f"/api/agents/studio/schedules/{sched['id']}", json={"notify_on_done": True})
    assert on.status_code == 200 and on.json()["schedule"]["notify_on_done"] is True
    off = client.patch(f"/api/agents/studio/schedules/{sched['id']}", json={"enabled": False})
    assert off.json()["schedule"]["enabled"] is False
    assert off.json()["schedule"]["notify_on_done"] is True
    assert client.patch("/api/agents/studio/schedules/missing", json={"enabled": True}).status_code == 404


def test_pagerduty_is_never_used_for_a_finished_run(monkeypatch):
    """A successful scheduled run is news, not an incident: PagerDuty is not paged for it."""
    slack_calls: list[dict] = []

    def slack(event):
        slack_calls.append(event)
        return True

    def pagerduty(event):  # pragma: no cover - must not be called
        raise AssertionError("PagerDuty was paged for a finished scheduled run")

    monkeypatch.setattr(notifiers, "slack_notifier", slack)
    monkeypatch.setattr(notifiers, "pagerduty_notifier", pagerduty)
    monkeypatch.setattr(notifiers, "all_configured_notifiers", lambda: [slack, pagerduty])
    sent = notify_run({"id": "s", "agent_name": "a"}, {"status": "ok", "answered": 1, "failed": 0, "started_at": "t"})
    assert sent == ["slack"]
    assert len(slack_calls) == 1
