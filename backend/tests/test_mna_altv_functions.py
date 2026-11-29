"""MNA and ALTV handlers: registry reachability, dispatch, input errors and the EDGAR deal scan.

Network is never touched: the SEC adapter is a stub.
"""

from __future__ import annotations

import asyncio
import json

import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry


@pytest.fixture(autouse=True)
def _isolated_app_home(tmp_path, monkeypatch):
    """Deal scans write a local deal store; keep it out of the real app state directory."""
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))


def _run(coro):
    return asyncio.run(coro)


def _mna_cls():
    import showme.engine.functions.equity.mna  # noqa: F401

    return FunctionRegistry.get("MNA")


def _altv_cls():
    import showme.engine.functions.portfolio.altv  # noqa: F401

    return FunctionRegistry.get("ALTV")


# ---- registration (a missing decorator answers "unknown function" in the app) ----

def test_mna_is_registered():
    assert _mna_cls() is not None
    assert "MNA" in FunctionRegistry.codes()


def test_altv_is_registered():
    assert _altv_cls() is not None
    assert "ALTV" in FunctionRegistry.codes()


def test_new_classes_have_one_line_descriptions():
    for cls in (_mna_cls(), _altv_cls()):
        assert cls.description and "\n" not in cls.description


# ---- MNA dispatch -----------------------------------------------------------

_LBO = {
    "entry_ebitda": 100.0, "entry_multiple": 8.0, "exit_multiple": 8.0, "ebitda_growth": 0.05,
    "hold_years": 5, "tax_rate": 0.25, "da_pct_ebitda": 0.10, "capex_pct_ebitda": 0.10,
    "nwc_pct_ebitda_change": 0.10, "transaction_fee_pct": 0.02, "financing_fee_pct": 0.02,
    "min_cash": 5.0, "sweep_pct": 1.0,
    "tranches": [{"name": "Senior", "x_ebitda": 4.0, "rate": 0.07, "amort_pct": 0.05, "sweep": True},
                 {"name": "Revolver", "amount": 0.0, "rate": 0.06, "amort_pct": 0.0,
                  "revolver": True, "commitment": 50.0}],
}


def test_mna_lbo_returns_ok_with_sensitivity_and_as_of():
    cls = _mna_cls()
    res = _run(cls().execute(None, analysis="lbo", payload=json.dumps(_LBO)))
    assert res.data["status"] == "ok"
    assert res.data["result"]["returns"]["irr"] is not None
    assert len(res.data["result"]["sensitivity"]["irr"]) == 5
    assert res.data["as_of"]
    assert res.sources == ["user_input"]


def test_mna_missing_rate_is_input_error_naming_field():
    cls = _mna_cls()
    bad = json.loads(json.dumps(_LBO))
    del bad["tranches"][0]["rate"]
    res = _run(cls().execute(None, analysis="lbo", payload=bad))
    assert res.data["status"] == "input_error"
    assert "rate" in res.data["reason"]


def test_mna_unknown_analysis_is_input_error():
    res = _run(_mna_cls()().execute(None, analysis="dcf"))
    assert res.data["status"] == "input_error"


def test_mna_invalid_json_payload_is_input_error():
    res = _run(_mna_cls()().execute(None, analysis="lbo", payload="{not json"))
    assert res.data["status"] == "input_error"
    assert "JSON" in res.data["reason"]


def test_mna_exchange_ratio_includes_ownership_when_shares_given():
    payload = {"structure": "fixed", "acquirer_reference_price": 50.0, "offer_price": 40.0,
               "target_unaffected_price": 30.0, "acquirer_shares": 100.0, "target_shares": 40.0}
    res = _run(_mna_cls()().execute(None, analysis="exchange_ratio", payload=payload))
    assert res.data["status"] == "ok"
    assert res.data["result"]["ownership"]["new_shares_issued"] > 0


def test_mna_monte_carlo_is_seeded():
    payload = {"base_revenue": 1000.0, "years": 5, "growth_mean": 0.05, "growth_sd": 0.02,
               "margin_mean": 0.2, "margin_sd": 0.02, "reinvestment_rate": 0.3, "tax_rate": 0.25,
               "discount_rate": 0.09, "terminal_growth": 0.02, "net_debt": 500.0,
               "shares_outstanding": 100.0, "seed": 42, "samples": 2000}
    a = _run(_mna_cls()().execute(None, analysis="monte_carlo", payload=payload))
    b = _run(_mna_cls()().execute(None, analysis="monte_carlo", payload=payload))
    assert a.data["result"]["seed"] == 42
    assert a.data["result"]["per_share_percentiles"] == b.data["result"]["per_share_percentiles"]


# ---- MNA deal scan (EDGAR adapter stubbed) ---------------------------------

class _StubSEC:
    def __init__(self, hits=None, exc=None):
        self._hits = hits or []
        self._exc = exc
        self.calls = []

    async def search(self, query, *, forms=None, start=None, end=None, limit=50, **_):
        self.calls.append({"query": query, "forms": forms, "start": start, "end": end, "limit": limit})
        if self._exc is not None:
            raise self._exc
        return self._hits


_HIT = {
    "company": "Acme Corp", "ticker": "ACME", "cik": "123", "form": "8-K",
    "filing_date": "2026-10-01", "accession": "0001-26-000001",
    "url": "https://www.sec.gov/Archives/edgar/data/123/x.htm",
    "snippet": "Item 1.01 Entry into a Material Definitive Agreement. Agreement and plan of merger.",
}


def _scan(deps, **params):
    cls = _mna_cls()
    return _run(cls(deps=deps).execute(None, analysis="deal_scan", **params))


def test_deal_scan_flags_item_markers_and_leaves_terms_null():
    stub = _StubSEC(hits=[_HIT])
    res = _scan(FunctionDeps(sec_efts=stub))
    row = res.data["rows"][0]
    assert res.data["status"] == "ok"
    assert row["items_in_snippet"] == ["Item 1.01"]
    assert row["merger_language_in_snippet"] is True
    assert row["offer_premium"] is None and row["deal_value"] is None
    # No filing-body reader is wired in this test, so the document is not read: the
    # terms stay not_fetched rather than being guessed from the snippet.
    assert row["field_status"] == "not_fetched"
    assert row["fetch_status"].startswith("not_fetched")
    assert res.data["premium_median"] is None
    assert stub.calls[0]["forms"] == ["8-K", "S-4", "DEFM14A"]


def test_deal_scan_without_adapter_is_provider_unavailable():
    res = _scan(FunctionDeps(sec_efts=None))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []


def test_deal_scan_adapter_error_is_reported_not_hidden():
    res = _scan(FunctionDeps(sec_efts=_StubSEC(exc=RuntimeError("timeout"))))
    assert res.data["status"] == "provider_unavailable"
    assert "timeout" in res.data["reason"]
    assert res.data["rows"] == []


def test_deal_scan_empty_hits_is_empty_not_fake_rows():
    res = _scan(FunctionDeps(sec_efts=_StubSEC(hits=[])))
    assert res.data["status"] == "empty"
    assert res.data["rows"] == []


# ---- ALTV dispatch ----------------------------------------------------------

def test_altv_startup_consensus_runs():
    payload = {"berkus": {"berkus_scores": {f: 0.5 for f in
                          ("sound_idea", "prototype", "quality_management",
                           "strategic_relationships", "product_rollout_sales")}}}
    res = _run(_altv_cls()().execute(None, analysis="startup", payload=payload))
    assert res.data["status"] == "ok"
    assert res.data["result"]["consensus_pre_money"]["median"] == 1.25  # $m


def test_altv_private_funds_undated_flow_is_input_error():
    res = _run(_altv_cls()().execute(None, analysis="private_funds",
                                     payload={"cash_flows": [{"amount": -10}]}))
    assert res.data["status"] == "input_error"


def test_altv_hedge_fund_and_real_estate_run():
    hf = _run(_altv_cls()().execute(None, analysis="hedge_fund", payload={
        "monthly_returns": [0.01] * 12, "management_fee": 0.02, "performance_fee": 0.2,
        "risk_free_rate": 0.0}))
    assert hf.data["status"] == "ok" and hf.data["result"]["net"]["cagr"] is not None
    re_ = _run(_altv_cls()().execute(None, analysis="real_estate", payload={
        "purchase_price": 1e6, "rent_lines": [{"name": "r", "annual": 120000}],
        "expense_lines": [], "vacancy_pct": 0.0, "hold_years": 5, "noi_growth": 0.0,
        "exit_cap_rate": 0.08, "discount_rate": 0.08, "sale_cost_pct": 0.0, "ltv": 0.0,
        "loan_rate": 0.05, "amortisation_years": 25, "closing_cost_pct": 0.0}))
    assert re_.data["status"] == "ok"
    assert re_.data["result"]["going_in_cap_rate"] == 0.12


# ---- review fixes: unexpected conversion errors become named input errors ----

def test_mna_synergy_ramp_text_returns_input_error_not_server_error():
    cls = _mna_cls()
    payload = {"horizon_years": 3, "tax_rate": 0.25, "discount_rate": 0.1, "terminal_growth": 0.0,
               "cost_synergies": [{"name": "Procurement", "run_rate": 10, "probability": 1,
                                   "ramp": ["half"]}]}
    res = _run(cls().execute(None, analysis="synergies", payload=json.dumps(payload)))
    assert res.data["status"] == "input_error"
    assert "Procurement" in res.data["reason"]


def test_mna_process_item_as_text_returns_input_error():
    cls = _mna_cls()
    payload = {"offer_price": 40.0, "process": {"market_check": "yes"}}
    res = _run(cls().execute(None, analysis="premium", payload=json.dumps(payload)))
    assert res.data["status"] == "input_error"
    assert "market_check" in res.data["reason"]


def test_altv_berkus_text_score_returns_input_error_not_server_error():
    cls = _altv_cls()
    payload = {"berkus": {"berkus_scores": {f: "high" for f in
                                             ("sound_idea", "prototype", "quality_management",
                                              "strategic_relationships", "product_rollout_sales")}}}
    res = _run(cls().execute(None, analysis="startup", payload=json.dumps(payload)))
    assert res.data["status"] == "input_error"
