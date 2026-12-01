"""RMAP: the relationship graph is built only from the existing source handlers.

No network: each source handler's execute() is replaced with a fake that returns
a FunctionResult, and SEC EDGAR is a fake adapter. These tests pin:

  - every edge names its source, as-of date and approximate flag;
  - a failing source is reported in source_status and adds no nodes;
  - missing numbers stay None (never 0);
  - SPLC static reference rows never enter the graph;
  - the per-type node cap is reported, not hidden;
  - non-equity instruments are not_applicable.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity import rmap as rmap_mod
from showme.engine.functions.equity.des import DESFunction
from showme.engine.functions.equity.form4 import FORM4Function
from showme.engine.functions.equity.hds import HDSFunction
from showme.engine.functions.equity.rmap import RMAPFunction
from showme.engine.functions.equity.rv import RVFunction
from showme.engine.functions.equity.splc import SPLCFunction

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
FETCHED = datetime(2026, 11, 20, 12, 0, tzinfo=timezone.utc)


def _result(code: str, data: dict[str, Any], *, sources: list[str], metadata: dict[str, Any] | None = None) -> FunctionResult:
    return FunctionResult(
        code=code,
        instrument=AAPL,
        data=data,
        sources=sources,
        metadata=metadata or {},
        fetched_at=FETCHED,
    )


def _fake_sources(monkeypatch: pytest.MonkeyPatch, overrides: dict[str, Any] | None = None) -> None:
    """Replace every source handler with a healthy fake unless overridden."""
    healthy: dict[str, Any] = {
        "HDS": _result("HDS", {
            "status": "ok",
            "rows": [
                {"holder": "Vanguard Group", "holder_type": "institutional", "shares": 1.3e9,
                 "pct_outstanding": 0.086, "quarter": "2026-09-30", "source_mode": "yfinance_holders"},
                {"holder": "Fidelity Fund", "holder_type": "mutual_fund", "shares": None,
                 "pct_outstanding": None, "date_reported": "2026-06-30", "source_mode": "yfinance_holders"},
            ],
        }, sources=["yfinance"]),
        "DES": _result("DES", {"status": "ok", "ceo": "Tim Cook"}, sources=["yfinance"]),
        "FORM4": _result("FORM4", {
            "status": "ok",
            "rows": [
                {"filer": "Luca Maestri", "role": "CFO", "transaction_type": "sale", "shares": 1000.0,
                 "filingDate": "2026-10-01"},
                {"filer": "Luca Maestri", "role": "CFO", "transaction_type": "sale", "shares": 50.0,
                 "filingDate": "2026-09-01"},
            ],
        }, sources=["sec_edgar"]),
        "RV": _result("RV", {"status": "ok", "rows": []}, sources=["yfinance"],
                      metadata={"peers": ["MSFT", "GOOGL"], "peer_source": "finnhub"}),
        "SPLC": _result("SPLC", {
            "status": "ok",
            "rows": [
                {"relationship": "customer", "counterparty": "Carrier Co", "source_mode": "sec_10k_extract",
                 "filingDate": "2026-10-30", "disclosed_pct": 12.5, "confidence": None},
                {"relationship": "supplier", "counterparty": "Foundry Ltd", "source_mode": "sec_10k_extract",
                 "filingDate": None, "disclosed_pct": None, "confidence": 0.6},
                {"relationship": "customer/channel", "counterparty": "Consumer direct",
                 "source_mode": "reference_supply_chain_static"},
            ],
        }, sources=["sec_edgar"]),
    }
    if overrides:
        healthy.update(overrides)

    def make(code: str):
        async def execute(self, instrument=None, **params):
            value = healthy[code]
            if isinstance(value, Exception):
                raise value
            return value
        return execute

    for cls, code in [(HDSFunction, "HDS"), (DESFunction, "DES"), (FORM4Function, "FORM4"),
                      (RVFunction, "RV"), (SPLCFunction, "SPLC")]:
        monkeypatch.setattr(cls, "execute", make(code))


class _SecEdgar:
    def __init__(self, frame: pd.DataFrame | Exception) -> None:
        self._frame = frame

    async def fetch(self, request):
        if isinstance(self._frame, Exception):
            raise self._frame
        return self._frame


def _events_frame() -> pd.DataFrame:
    return pd.DataFrame([
        {"form": "8-K", "filingDate": "2026-10-30", "accessionNumber": "0000320193-26-000100"},
        {"form": "4", "filingDate": "2026-10-29", "accessionNumber": "0000320193-26-000099"},
        {"form": "10-Q", "filingDate": "2026-08-01", "accessionNumber": "0000320193-26-000050"},
    ])


def _run(sec: Any = None, **params: Any) -> FunctionResult:
    deps = FunctionDeps(sec_edgar=sec if sec is not None else _SecEdgar(_events_frame()))
    return asyncio.run(RMAPFunction(deps).execute(AAPL, **params))


def _by_type(nodes: list[dict[str, Any]]) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for node in nodes:
        out.setdefault(node["type"], []).append(node["label"])
    return out


def test_graph_covers_every_relationship_type_with_source_on_each_edge(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    res = _run()
    data = res.data

    assert data["status"] == "ok", data
    assert data["center"] == {"id": "company:AAPL", "label": "AAPL", "type": "company"}
    kinds = _by_type(data["nodes"])
    assert set(kinds) == {"company", "holder", "officer", "peer", "supplier", "customer", "event"}
    assert kinds["holder"] == ["Vanguard Group", "Fidelity Fund"]
    assert kinds["officer"] == ["Tim Cook", "Luca Maestri"]
    assert kinds["peer"] == ["MSFT", "GOOGL"]

    assert data["edges"], "edges must exist"
    for edge in data["edges"]:
        assert edge["target"] == "company:AAPL"
        assert edge["provenance"], edge
        assert "approximate" in edge
        assert "as_of" in edge
    supply_edges = [e for e in data["edges"] if e["type"] in {"supplier", "customer"}]
    assert supply_edges and all(e["approximate"] is True for e in supply_edges)


def test_static_supply_chain_reference_rows_are_excluded(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    data = _run().data
    labels = [n["label"] for n in data["nodes"]]
    assert "Consumer direct" not in labels
    assert "Carrier Co" in labels and "Foundry Ltd" in labels


def test_failing_source_is_reported_and_adds_no_nodes(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch, {"HDS": RuntimeError("yfinance down")})
    res = _run()
    data = res.data
    status = {s["key"]: s for s in data["source_status"]}

    assert data["status"] == "partial"
    assert status["holders"]["status"] == "provider_unavailable"
    assert "yfinance down" in status["holders"]["reason"]
    assert status["holders"]["count"] == 0
    assert "holder" not in _by_type(data["nodes"])
    assert any("holders" in err for err in res.metadata["provider_errors"])
    assert "Holders (HDS)" in data["reason"]


def test_every_source_down_gives_provider_unavailable_with_subject_only(monkeypatch: pytest.MonkeyPatch) -> None:
    down = RuntimeError("network unreachable")
    _fake_sources(monkeypatch, {k: down for k in ("HDS", "DES", "FORM4", "RV", "SPLC")})
    data = _run(sec=_SecEdgar(RuntimeError("edgar unreachable"))).data

    assert data["status"] == "provider_unavailable"
    assert [n["id"] for n in data["nodes"]] == ["company:AAPL"]
    assert data["edges"] == []
    assert all(s["status"] == "provider_unavailable" for s in data["source_status"])


def test_missing_numbers_stay_null_never_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    data = _run().data
    fidelity = next(e for e in data["edges"] if e["metrics"].get("holder_type") == "mutual_fund")
    assert fidelity["metrics"]["shares"] is None
    assert fidelity["metrics"]["pct_outstanding"] is None
    assert fidelity["as_of"] == "2026-06-30"


def test_sector_map_peers_are_marked_approximate(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch, {"RV": _result("RV", {"status": "ok"}, sources=["yfinance"],
                                              metadata={"peers": ["MSFT"], "peer_source": "reference_sector_map"})})
    data = _run().data
    peer = next(e for e in data["edges"] if e["type"] == "peer")
    assert peer["approximate"] is True
    assert peer["provenance"] == "RV (reference_sector_map)"


def test_per_type_cap_is_reported_not_hidden(monkeypatch: pytest.MonkeyPatch) -> None:
    holders = [
        {"holder": f"Fund {i}", "holder_type": "institutional", "shares": float(1000 - i),
         "pct_outstanding": None, "quarter": "2026-09-30"}
        for i in range(20)
    ]
    _fake_sources(monkeypatch, {"HDS": _result("HDS", {"status": "ok", "rows": holders}, sources=["sec_13f"])})
    res = _run()
    kept = [n for n in res.data["nodes"] if n["type"] == "holder"]
    assert len(kept) == rmap_mod.TYPE_LIMITS["holder"]
    assert res.metadata["truncated"]["holder"] == 20 - rmap_mod.TYPE_LIMITS["holder"]
    # Largest holders are kept first.
    assert kept[0]["label"] == "Fund 0"


def test_sec_events_keep_only_event_forms(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    data = _run().data
    event_labels = [n["label"] for n in data["nodes"] if n["type"] == "event"]
    assert event_labels == ["8-K 2026-10-30", "10-Q 2026-08-01"]
    event_edge = next(e for e in data["edges"] if e["type"] == "event")
    assert event_edge["provenance"] == "SEC EDGAR"


def test_insiders_are_deduplicated_by_filer(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    data = _run().data
    maestri = [n for n in data["nodes"] if n["label"] == "Luca Maestri"]
    assert len(maestri) == 1


def test_crypto_is_not_applicable(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    btc = Instrument(symbol="BTC", asset_class=AssetClass.CRYPTO)
    res = asyncio.run(RMAPFunction(FunctionDeps()).execute(btc))
    assert res.data["status"] == "not_applicable"
    assert res.data["nodes"] == [] and res.data["edges"] == []


def test_sec_edgar_missing_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    res = asyncio.run(RMAPFunction(FunctionDeps()).execute(AAPL))
    events = next(s for s in res.data["source_status"] if s["key"] == "events")
    assert events["status"] == "provider_unavailable"
    assert "not configured" in events["reason"]


def test_rmap_is_registered_and_has_a_manifest() -> None:
    import showme.manifest.seeds.rmap_seed  # noqa: F401  (registers the manifest)
    from showme.engine.core.base_function import FunctionRegistry
    from showme.manifest.registry import REGISTRY

    assert FunctionRegistry.get("RMAP") is RMAPFunction
    assert "RMAP" in REGISTRY
    assert REGISTRY.get("RMAP").code == "RMAP"


def _splc_result(data: dict[str, Any], metadata: dict[str, Any] | None = None) -> FunctionResult:
    return _result("SPLC", data, sources=["sec_edgar"], metadata=metadata)


def test_splc_provider_outage_is_reported_as_unavailable_not_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    unavailable = {
        "status": "provider_unavailable",
        "rows": [{"symbol": "AAPL", "relationship": "provider_unavailable", "counterparty": None,
                  "source_mode": "supply_chain_unavailable"}],
        "filings": [{"symbol": "AAPL", "form": "10-K", "status": "provider_unavailable"}],
        "customers": [],
        "suppliers": [],
    }
    _fake_sources(monkeypatch, {"SPLC": _splc_result(
        unavailable, metadata={"provider_errors": ["sec_edgar: edgar unreachable"]})})
    data = _run().data
    supply = next(s for s in data["source_status"] if s["key"] == "supply_chain")
    assert supply["status"] == "provider_unavailable"
    assert supply["reason"] == "sec_edgar: edgar unreachable"
    assert supply["count"] == 0


def test_supply_chain_as_of_is_the_10k_filing_date_not_the_fetch_time(monkeypatch: pytest.MonkeyPatch) -> None:
    splc = {
        "status": "ok",
        "filings": pd.DataFrame([{"form": "10-K", "filingDate": "2026-10-30"}]),
        "rows": [
            {"relationship": "customer", "counterparty": "Carrier Co", "source_mode": "sec_10k_customer_extraction",
             "disclosed_pct": 12.5, "fiscal_year": 2026, "confidence": None},
            {"relationship": "supplier", "counterparty": "Foundry Ltd", "source_mode": "sec_10k_supplier_extraction",
             "disclosed_pct": None, "fiscal_year": None, "confidence": None},
        ],
    }
    _fake_sources(monkeypatch, {"SPLC": _splc_result(splc)})
    data = _run().data
    carrier = next(e for e in data["edges"] if e["provenance"].startswith("SPLC") and e["type"] == "customer")
    foundry = next(e for e in data["edges"] if e["type"] == "supplier")
    assert carrier["as_of"] == "2026-10-30"
    assert foundry["as_of"] == "2026-10-30"
    assert carrier["metrics"]["fiscal_year"] == 2026
    assert carrier["metrics"]["disclosed_pct"] == 12.5
    assert FETCHED.isoformat() not in {carrier["as_of"], foundry["as_of"]}


def test_supply_chain_without_a_10k_date_has_no_as_of(monkeypatch: pytest.MonkeyPatch) -> None:
    splc = {
        "status": "ok",
        "filings": pd.DataFrame(),
        "rows": [{"relationship": "customer", "counterparty": "Carrier Co",
                  "source_mode": "sec_10k_customer_extraction", "disclosed_pct": None}],
    }
    _fake_sources(monkeypatch, {"SPLC": _splc_result(splc)})
    edge = next(e for e in _run().data["edges"] if e["type"] == "customer")
    assert edge["as_of"] is None
    assert edge["approximate"] is True


def test_ceo_who_also_files_form4_is_one_officer_and_one_edge(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch, {"FORM4": _result("FORM4", {
        "status": "ok",
        "rows": [{"filer": "Tim Cook", "role": "CEO", "transaction_type": "sale", "shares": 5.0,
                  "filingDate": "2026-10-02"}],
    }, sources=["sec_edgar"])})
    data = _run().data
    cook_nodes = [n for n in data["nodes"] if n["label"] == "Tim Cook"]
    cook_edges = [e for e in data["edges"] if e["source"] == "officer:TIM COOK"]
    assert len(cook_nodes) == 1
    assert len(cook_edges) == 1
    assert cook_edges[0]["label"] == "CEO"


def test_nan_filing_date_is_missing_not_the_text_nan(monkeypatch: pytest.MonkeyPatch) -> None:
    splc = {
        "status": "ok",
        "filings": pd.DataFrame([{"form": "10-K", "filingDate": float("nan")}]),
        "rows": [{"relationship": "supplier", "counterparty": "Foundry Ltd",
                  "source_mode": "sec_10k_supplier_extraction", "disclosed_pct": 3.0}],
    }
    _fake_sources(monkeypatch, {"SPLC": _splc_result(splc)})
    edge = next(e for e in _run().data["edges"] if e["type"] == "supplier")
    assert edge["as_of"] is None


def test_non_numeric_timeout_falls_back_to_the_default_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_sources(monkeypatch)
    res = _run(timeout="soon")
    assert res.data["status"] == "ok"
    assert rmap_mod._budget_param("soon") == 12.0
    assert rmap_mod._budget_param(None) == 12.0
    assert rmap_mod._budget_param(3) == 3.0
