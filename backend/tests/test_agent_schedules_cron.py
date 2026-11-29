"""Scheduled agent queries: cron expressions, the backend scheduler and memory ranking.

No function or network is touched: the executor is a fake.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

import showme.engine.functions.equity.des  # noqa: F401 - registers a read-only code
from showme.agents import studio
from showme.agents.cron import CronError, next_run_after, parse_cron
from showme.agents.scheduler import StudioScheduler, symbol_from_query


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


def _naive(value: datetime) -> datetime:
    return value.astimezone().replace(tzinfo=None)


# -- cron parsing and next run ---------------------------------------------

def test_aliases_and_steps_parse():
    assert parse_cron("@daily").expression == "0 9 * * *"
    assert parse_cron("@weekdays").weekdays == frozenset({1, 2, 3, 4, 5})
    every_quarter = parse_cron("*/15 * * * *")
    assert every_quarter.minutes == frozenset({0, 15, 30, 45})
    assert parse_cron("0 9-17/4 * * *").hours == frozenset({9, 13, 17})


def test_day_of_week_seven_is_sunday():
    assert parse_cron("0 0 * * 7").weekdays == frozenset({0})


@pytest.mark.parametrize(
    "expression",
    ["", "* * * *", "60 * * * *", "0 24 * * *", "0 0 0 * *", "*/0 * * * *", "a * * * *", "0 0 * * 8", "x" * 101],
)
def test_invalid_cron_is_refused(expression):
    with pytest.raises(CronError):
        parse_cron(expression)


def test_next_run_skips_the_weekend_for_weekday_schedules():
    spec = parse_cron("30 9 * * 1-5")
    # Friday 2026-11-27 09:31 -> the next weekday slot is Monday 2026-11-30 09:30.
    after = datetime(2026, 11, 27, 9, 31)
    assert _naive(next_run_after(spec, after)) == datetime(2026, 11, 30, 9, 30)


def test_next_run_is_strictly_after_the_given_minute():
    spec = parse_cron("0 * * * *")
    assert _naive(next_run_after(spec, datetime(2026, 11, 29, 10, 0))) == datetime(2026, 11, 29, 11, 0)


def test_day_of_month_and_weekday_combine_with_or():
    # "day 13 or Monday at noon": from Friday 2026-11-27 the next match is Monday 11-30.
    spec = parse_cron("0 12 13 * 1")
    assert _naive(next_run_after(spec, datetime(2026, 11, 27, 13, 0))) == datetime(2026, 11, 30, 12, 0)


def test_aware_input_is_accepted():
    spec = parse_cron("@hourly")
    aware = datetime(2026, 11, 29, 10, 30, tzinfo=timezone.utc)
    result = next_run_after(spec, aware)
    assert result > aware
    assert result.tzinfo is not None


# -- scheduler ---------------------------------------------------------------

def _agent(store):
    return store.save_agent({"name": "Daily desk", "functions": ["DES"]})


def _ok(_code, _params):
    async def run():
        return {"data": [{"x": 1}], "metadata": {"data_mode": "live"}}
    return run()


def test_cron_schedule_is_stored_with_next_run_and_kind(store):
    agent = _agent(store)
    row = store.save_schedule({"agent_id": agent["id"], "cron": "0 9 * * 1-5", "query": "open"})
    assert row["kind"] == "cron" and row["cron"] == "0 9 * * 1-5"
    assert row["interval_minutes"] is None
    listed = store.list_schedules()[0]
    assert listed["next_run_at"] is not None
    assert datetime.fromisoformat(listed["next_run_at"]) > datetime.now(timezone.utc) - timedelta(seconds=5)


def test_invalid_cron_is_a_validation_error(store):
    agent = _agent(store)
    with pytest.raises(studio.StudioError, match="cron"):
        store.save_schedule({"agent_id": agent["id"], "cron": "99 * * * *"})


def test_interval_schedule_without_a_run_is_due_now(store):
    agent = _agent(store)
    store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60})
    due = store.due_schedules()
    assert len(due) == 1 and due[0]["kind"] == "interval"


def test_scheduler_runs_a_due_schedule_once_and_records_it(store):
    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "Check AAPL"})

    async def executor(code, params):
        return await _ok(code, params)

    scheduler = StudioScheduler(store=store, executor=executor)
    runs = asyncio.run(scheduler.run_due())
    assert len(runs) == 1
    run = runs[0]
    assert run["schedule_id"] == sched["id"]
    assert run["trigger"] == "scheduler"
    assert run["status"] == "ok" and run["answered"] == 1
    assert run["symbol"] == "AAPL" and run["symbol_source"] == "query"
    assert store.list_schedules()[0]["run_count"] == 1
    # The run was recorded, so the schedule is not due again straight away.
    assert asyncio.run(scheduler.run_due()) == []


def test_scheduler_records_an_error_run_when_the_executor_raises(store):
    agent = _agent(store)
    store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "daily"})

    async def broken(code, params):
        raise RuntimeError("provider down")

    runs = asyncio.run(StudioScheduler(store=store, executor=broken).run_due())
    assert runs[0]["status"] == "error"
    assert runs[0]["failed"] == 1
    assert "provider down" in runs[0]["summary"] or "provider down" in str(runs[0])


def test_scheduler_without_executor_refuses_to_run(store):
    with pytest.raises(RuntimeError):
        asyncio.run(StudioScheduler(store=store).run_due())


def test_disabled_schedule_is_never_due(store):
    agent = _agent(store)
    sched = store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "enabled": False})
    assert sched["enabled"] is False
    assert store.due_schedules() == []


def test_symbol_comes_from_the_query_only_when_unambiguous():
    assert symbol_from_query("AAPL news") == "AAPL"
    assert symbol_from_query("Check AAPL and MSFT") is None
    assert symbol_from_query("daily summary of the desk") is None
    assert symbol_from_query("") is None


# -- memory ranking --------------------------------------------------------

def test_memory_injection_ranks_by_overlap_and_skips_disabled(store):
    store.add_memory({"type": "fact", "text": "Apple reports earnings in late January"})
    store.add_memory({"type": "preference", "text": "Prefer short summaries"})
    off = store.add_memory({"type": "note", "text": "Apple earnings call notes", "enabled": False})
    picked = store.injected_memory("when are apple earnings")
    texts = [m["text"] for m in picked]
    assert texts[0] == "Apple reports earnings in late January"
    assert off["id"] not in {m["id"] for m in picked}
    assert picked[0]["score"] >= 2


def test_memory_injection_is_capped(store):
    for index in range(studio.MAX_MEMORY_INJECTED + 3):
        store.add_memory({"type": "note", "text": f"note number {index}"})
    assert len(store.injected_memory("note")) == studio.MAX_MEMORY_INJECTED


def test_memory_search_orders_relevant_entries_first(store):
    store.add_memory({"type": "note", "text": "gold miners guidance"})
    store.add_memory({"type": "note", "text": "copper price outlook"})
    ranked = store.search_memory("copper outlook")
    assert ranked[0]["text"] == "copper price outlook"
    assert ranked[0]["score"] == 2
    assert ranked[1]["score"] == 0


# -- review fixes (cmpai2 adversarial pass) -----------------------------------

def test_non_ascii_digits_are_a_cron_error_not_a_crash():
    # str.isdigit() accepts superscripts that int() rejects; they must be refused cleanly.
    for expression in ("² * * * *", "0 0 * * ¹", "*/² * * * *"):
        with pytest.raises(CronError):
            parse_cron(expression)


def test_cron_that_never_fires_is_refused_at_save(store):
    agent = _agent(store)
    with pytest.raises(studio.StudioError, match="never matches"):
        store.save_schedule({"agent_id": agent["id"], "cron": "0 0 31 2 *"})


def test_stored_cron_that_never_fires_does_not_break_other_schedules(store):
    agent = _agent(store)
    store.save_schedule({"agent_id": agent["id"], "interval_minutes": 60, "query": "AAPL"})
    # Written straight to the file, as an older or edited store could hold it.
    data = store._load()
    data["schedules"].append({
        "id": "brokencron1", "agent_id": agent["id"], "agent_name": agent["name"], "query": "",
        "kind": "cron", "cron": "0 0 31 2 *", "interval_minutes": None, "enabled": True,
        "created_at": "2026-01-01T00:00:00+00:00", "last_run_at": None, "run_count": 0,
    })
    store._save(data)
    rows = {row["id"]: row for row in store.list_schedules()}
    assert rows["brokencron1"]["next_run_at"] is None
    due_ids = [row["id"] for row in store.due_schedules()]
    assert "brokencron1" not in due_ids

    async def executor(code, params):
        return await _ok(code, params)

    runs = asyncio.run(StudioScheduler(store=store, executor=executor).run_due())
    assert len(runs) == 1 and runs[0]["status"] == "ok"


def test_agent_without_functions_is_an_error_run_not_a_silent_success(store):
    empty = store.save_agent({"name": "Nothing to run", "functions": []})
    store.save_schedule({"agent_id": empty["id"], "interval_minutes": 60, "query": "daily"})

    async def executor(code, params):  # never called: the agent has no functions
        raise AssertionError("no function should run")

    runs = asyncio.run(StudioScheduler(store=store, executor=executor).run_due())
    assert runs[0]["status"] == "error"
    assert runs[0]["answered"] == 0
    assert "No allowed function answered" in runs[0]["summary"]


def test_macro_and_fund_acronyms_are_not_read_as_tickers():
    assert symbol_from_query("ETF flows and CPI today") is None
    assert symbol_from_query("Check AAPL ETF exposure") == "AAPL"
