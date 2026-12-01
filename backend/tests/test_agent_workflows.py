"""Saved agent workflows: placeholder templates, store CRUD, portfolio expansion and runs.

The portfolio book and the ASK path are faked; no network and no LLM are touched.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.agents import studio, workflows
from showme.agents.studio import StudioError, fill_template, template_placeholders, validate_workflow


@pytest.fixture()
def store(tmp_path, monkeypatch):
    import showme.agents.studio as mod

    fresh = studio.StudioStore(tmp_path / "agents" / "studio.json")
    monkeypatch.setattr(mod, "_store", fresh)
    return fresh


def _pos(symbol, quantity, avg_cost, currency="USD"):
    return SimpleNamespace(
        instrument=SimpleNamespace(symbol=symbol),
        quantity=quantity,
        avg_cost=avg_cost,
        currency=currency,
    )


HOLDINGS = [
    workflows.Holding("AAPL", 10, 1500.0, 75.0, "cost basis"),
    workflows.Holding("MSFT", 2, 500.0, 25.0, "cost basis"),
]


# -- placeholders --------------------------------------------------------------

def test_placeholders_are_found_in_first_use_order_and_only_uppercase_braces_count():
    text = "Risk of {TICKER} in {PORTFOLIO}, again {TICKER}; keep {json} and {x} as text"
    assert template_placeholders(text) == ["TICKER", "PORTFOLIO"]


def test_fill_template_reports_unfilled_names_and_leaves_them_in_place():
    filled, unfilled = fill_template("{TICKER} at {WEIGHT} in {PORTFOLIO}", {"TICKER": "AAPL", "WEIGHT": None, "PORTFOLIO": "Book"})
    assert filled == "AAPL at {WEIGHT} in Book"
    assert unfilled == ["WEIGHT"]


def test_unknown_placeholder_is_refused_at_save():
    with pytest.raises(StudioError, match="unknown placeholder"):
        validate_workflow({"name": "n", "text": "Check {SECTOR} for {TICKER}"})


def test_workflow_name_and_text_are_required():
    with pytest.raises(StudioError):
        validate_workflow({"name": "", "text": "x"})
    with pytest.raises(StudioError):
        validate_workflow({"name": "n", "text": "  "})
    with pytest.raises(StudioError):
        validate_workflow("not an object")


# -- store ---------------------------------------------------------------------

def test_workflow_crud_round_trip(store):
    created = store.save_workflow({"name": "Risk check", "text": "Risks for {TICKER} ({WEIGHT})"})
    assert created["id"] and created["created_at"] == created["updated_at"]
    assert store.get_workflow(created["id"])["text"].startswith("Risks for")

    updated = store.save_workflow({"name": "Risk check v2", "text": "Outlook for {TICKER}"}, workflow_id=created["id"])
    assert updated["name"] == "Risk check v2"
    assert store.list_workflows()[0]["text"] == "Outlook for {TICKER}"

    store.delete_workflow(created["id"])
    assert store.list_workflows() == []
    with pytest.raises(studio.NotFound):
        store.get_workflow(created["id"])
    with pytest.raises(studio.NotFound):
        store.delete_workflow(created["id"])


def test_workflow_update_of_unknown_id_is_not_found(store):
    with pytest.raises(studio.NotFound):
        store.save_workflow({"name": "n", "text": "t"}, workflow_id="missing-id")


def test_workflow_library_is_bounded(store, monkeypatch):
    monkeypatch.setattr(studio, "MAX_WORKFLOWS", 2)
    store.save_workflow({"name": "a", "text": "t"})
    store.save_workflow({"name": "b", "text": "t"})
    with pytest.raises(StudioError, match="full"):
        store.save_workflow({"name": "c", "text": "t"})


# -- portfolio weights and expansion -------------------------------------------

def test_holdings_are_aggregated_and_weighted_on_cost_basis():
    rows = workflows.holdings_from_positions([
        _pos("aapl", 5, 100.0),
        _pos("AAPL", 5, 200.0),
        _pos("MSFT", 10, 50.0),
    ])
    by = {h.symbol: h for h in rows}
    assert by["AAPL"].cost_basis == 1500.0
    assert by["AAPL"].weight_pct == 75.0
    assert by["MSFT"].weight_pct == 25.0
    assert by["AAPL"].weight_basis == "cost basis"


def test_mixed_currency_book_has_no_weight_rather_than_a_wrong_one():
    rows = workflows.holdings_from_positions([_pos("AAPL", 1, 100.0, "USD"), _pos("SAP", 1, 100.0, "EUR")])
    assert all(h.weight_pct is None for h in rows)
    assert all("no FX rate" in h.weight_basis for h in rows)


def test_expansion_fills_every_holding():
    prepared = workflows.expand_workflow("Risks for {TICKER} ({WEIGHT} of {PORTFOLIO})", HOLDINGS, "Local book")
    assert [p["query"] for p in prepared] == [
        "Risks for AAPL (75.0% of Local book)",
        "Risks for MSFT (25.0% of Local book)",
    ]


def test_expansion_refuses_when_a_placeholder_has_no_value():
    no_weight = [workflows.Holding("XYZ", 1, 10.0, None, "book mixes currencies")]
    with pytest.raises(workflows.WorkflowRefused) as exc:
        workflows.expand_workflow("Weight {WEIGHT} of {TICKER}", no_weight, "Book")
    assert exc.value.problems == ["XYZ: {WEIGHT} has no value"]


def test_expansion_refuses_an_empty_portfolio():
    with pytest.raises(workflows.WorkflowRefused, match="no positions"):
        workflows.expand_workflow("{TICKER}", [], "Book")


# -- run -----------------------------------------------------------------------

def _asker(script):
    async def ask_one(query, use_llm):
        outcome = script[query]
        if isinstance(outcome, Exception):
            raise outcome
        return outcome
    return ask_one


def test_run_returns_one_row_per_holding_with_provenance_and_cost():
    prepared = workflows.expand_workflow("Risks for {TICKER}", HOLDINGS, "Book")
    script = {
        "Risks for AAPL": {"narrative": "AAPL answer", "plan_method": "deterministic", "cost_usd": 0.0},
        "Risks for MSFT": {"narrative": "MSFT answer", "plan_method": "llm", "model_used": "claude-haiku", "cost_usd": 0.0021},
    }
    outcome = asyncio.run(workflows.run_workflow(prepared, _asker(script), use_llm=True))
    rows = outcome["rows"]
    assert [r["symbol"] for r in rows] == ["AAPL", "MSFT"]
    assert rows[0]["method"] == "rule-based plan (no model call)"
    assert rows[1]["method"] == "AI plan · claude-haiku"
    assert rows[1]["cost_usd"] == 0.0021
    assert outcome["total_cost_usd"] == 0.0021
    assert outcome["answered"] == 2 and outcome["lite"] is False


def test_a_failing_holding_is_an_error_row_not_a_zero_or_a_crash():
    prepared = workflows.expand_workflow("Risks for {TICKER}", HOLDINGS, "Book")
    script = {
        "Risks for AAPL": RuntimeError("provider down"),
        "Risks for MSFT": {"narrative": "ok", "plan_method": "deterministic", "cost_usd": 0.0},
    }
    rows = asyncio.run(workflows.run_workflow(prepared, _asker(script), use_llm=False))["rows"]
    assert rows[0]["status"] == "error"
    assert rows[0]["answer"] is None and rows[0]["cost_usd"] is None
    assert "provider down" in rows[0]["error"]
    assert rows[1]["status"] == "ok"


def test_a_timed_out_holding_is_reported(monkeypatch):
    monkeypatch.setattr(workflows, "ROW_TIMEOUT_S", 0.01)

    async def slow(query, use_llm):
        await asyncio.sleep(1)
        return {}

    rows = asyncio.run(workflows.run_workflow(
        workflows.expand_workflow("{TICKER}", HOLDINGS[:1], "Book"), slow, use_llm=False,
    ))["rows"]
    assert rows[0]["status"] == "error" and "timed out" in rows[0]["error"]


def test_run_budget_stops_starting_new_rows():
    ticks = iter([0.0, 999.0, 999.0])

    async def ask_one(query, use_llm):
        return {"narrative": "x", "plan_method": "deterministic", "cost_usd": 0.0}

    rows = asyncio.run(workflows.run_workflow(
        workflows.expand_workflow("{TICKER}", HOLDINGS, "Book"),
        ask_one,
        use_llm=False,
        budget_s=5.0,
        clock=lambda: next(ticks),
    ))["rows"]
    assert rows[0]["status"] == "error" and "budget" in rows[0]["error"]


def _no_vault_key(monkeypatch):
    import showme.secret_store as secret_store

    monkeypatch.setattr(secret_store, "resolve_key", lambda provider_id: (None, None))


def test_has_llm_key_follows_the_environment(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    _no_vault_key(monkeypatch)
    assert workflows.has_llm_key() is False
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test")
    assert workflows.has_llm_key() is True


def test_has_llm_key_counts_a_key_saved_in_preferences(monkeypatch):
    # A key saved from Preferences lives in the OS vault, not the environment; the run must
    # not be labelled rule-based when the model is reachable through that key.
    import showme.secret_store as secret_store

    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(
        secret_store, "resolve_key",
        lambda provider_id: ("vault-key", "keychain") if provider_id == "anthropic" else (None, None),
    )
    assert workflows.has_llm_key() is True


def test_has_llm_key_treats_an_unreadable_vault_as_no_key(monkeypatch):
    import showme.secret_store as secret_store

    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)

    def broken(provider_id):
        raise OSError("vault locked")

    monkeypatch.setattr(secret_store, "resolve_key", broken)
    assert workflows.has_llm_key() is False


# -- routes --------------------------------------------------------------------

@pytest.fixture()
def client(store, monkeypatch):
    import showme.server_routes.ask as ask_routes
    from showme.server_routes import agent_studio
    import showme.agents as agents_pkg

    class _Result:
        def __init__(self, query):
            self.query = query

        def to_dict(self):
            return {"narrative": f"answer for {self.query}", "plan_method": "deterministic",
                    "model_used": None, "cost_usd": 0.0}

    async def fake_ask(req, deps, use_llm_planner=True):
        return _Result(req.query)

    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(ask_routes, "_engine_deps", lambda deps, safe: None)
    monkeypatch.setattr(agents_pkg, "ask", fake_ask)
    monkeypatch.setattr(workflows, "load_local_portfolio", lambda: (HOLDINGS, {
        "id": "local", "name": "Local book", "positions": 2, "as_of": "t", "source": "test",
    }))
    app = FastAPI()
    agent_studio.register(app, None)
    return TestClient(app)


def test_workflow_routes_save_and_run_against_the_portfolio(client):
    created = client.post("/api/agents/studio/workflows", json={"name": "Risk", "text": "Risks for {TICKER}"})
    assert created.status_code == 200
    wid = created.json()["workflow"]["id"]
    assert client.get("/api/agents/studio/workflows").json()["workflows"][0]["id"] == wid

    run = client.post(f"/api/agents/studio/workflows/{wid}/run", json={"portfolio_id": "local"})
    assert run.status_code == 200
    body = run.json()
    assert body["portfolio"]["name"] == "Local book"
    assert [r["symbol"] for r in body["rows"]] == ["AAPL", "MSFT"]
    assert body["rows"][0]["answer"] == "answer for Risks for AAPL"
    assert body["lite"] is True


def test_run_route_refuses_unfilled_placeholders_with_every_problem(client, monkeypatch):
    wid = client.post("/api/agents/studio/workflows", json={"name": "W", "text": "{TICKER} {WEIGHT}"}).json()["workflow"]["id"]
    # A holding without a weight leaves {WEIGHT} unfilled, so the run is refused before anything asks.
    no_weight = [workflows.Holding("XYZ", 1, 10.0, None, "mixed")]
    monkeypatch.setattr(workflows, "load_local_portfolio", lambda: (no_weight, {
        "id": "local", "name": "Local book", "positions": 1,
    }))
    refused = client.post(f"/api/agents/studio/workflows/{wid}/run", json={})
    assert refused.status_code == 400
    assert refused.json()["detail"]["problems"] == ["XYZ: {WEIGHT} has no value"]


def test_run_route_unknown_portfolio_and_workflow(client):
    wid = client.post("/api/agents/studio/workflows", json={"name": "W", "text": "{TICKER}"}).json()["workflow"]["id"]
    assert client.post(f"/api/agents/studio/workflows/{wid}/run", json={"portfolio_id": "nope"}).status_code == 404
    assert client.post("/api/agents/studio/workflows/missing/run", json={}).status_code == 404


def test_workflow_update_and_delete_routes(client):
    wid = client.post("/api/agents/studio/workflows", json={"name": "W", "text": "{TICKER}"}).json()["workflow"]["id"]
    assert client.put(f"/api/agents/studio/workflows/{wid}", json={"name": "W2", "text": "{TICKER} now"}).json()["workflow"]["name"] == "W2"
    assert client.put(f"/api/agents/studio/workflows/{wid}", json={"name": "W", "text": "{BAD}"}).status_code == 400
    assert client.delete(f"/api/agents/studio/workflows/{wid}").status_code == 200
    assert client.delete(f"/api/agents/studio/workflows/{wid}").status_code == 404


def test_portfolios_route_lists_the_local_book(client):
    body = client.get("/api/agents/studio/portfolios").json()
    assert body["portfolios"][0]["id"] == "local"
