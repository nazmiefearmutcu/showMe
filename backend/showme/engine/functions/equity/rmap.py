"""RMAP — Relationship Map (ticker-centred graph built from existing sources).

RMAP adds no provider. It runs the handlers that already serve each relationship
type and turns their rows into graph nodes and edges:

* holder    <- HDS (Yahoo institutional / mutual-fund tables, else the local SEC 13F aggregate)
* officer   <- DES (CEO field) and FORM4 (Form 4 insider filers)
* peer      <- RV (peer set from user input, Finnhub, or the labelled sector map)
* supplier / customer <- SPLC (10-K text mining; always approximate)
* event     <- SEC EDGAR filing list (8-K, 10-K, 10-Q), the same feed SPLC reads

Every edge carries its source, its as-of date and an ``approximate`` flag. A source
that fails or returns nothing is reported in ``source_status`` and never turns into
placeholder nodes. Labelled static reference rows from SPLC are excluded from the
graph because they are not extracted from any filing.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity.des import DESFunction
from showme.engine.functions.equity.form4 import FORM4Function
from showme.engine.functions.equity.hds import HDSFunction
from showme.engine.functions.equity.rv import RVFunction
from showme.engine.functions.equity.splc import SPLCFunction

NODE_TYPES: tuple[str, ...] = ("company", "holder", "officer", "peer", "supplier", "customer", "event")

# Maximum nodes kept per relationship type, so the graph stays readable. The
# dropped count is reported under metadata.truncated, never hidden.
TYPE_LIMITS: dict[str, int] = {
    "holder": 12,
    "officer": 8,
    "peer": 8,
    "supplier": 8,
    "customer": 8,
    "event": 8,
}

EVENT_FORMS: tuple[str, ...] = ("8-K", "8-K/A", "10-K", "10-Q")
HOLDER_TYPES: frozenset[str] = frozenset({"institutional", "institutional_13f", "mutual_fund"})

SOURCE_LABELS: dict[str, str] = {
    "holders": "Holders (HDS)",
    "officers": "Officers (DES, FORM4)",
    "peers": "Peers (RV)",
    "supply_chain": "Supply chain (SPLC, approximate)",
    "events": "Filings and events (SEC EDGAR)",
}

METHODOLOGY = (
    "RMAP is a ticker-centred graph built only from rows other ShowMe functions already return: "
    "HDS holders, DES CEO and FORM4 insiders, RV peers, SPLC 10-K customer and supplier mentions, "
    "and the SEC EDGAR filing list (8-K, 10-K, 10-Q). Each edge names its source and as-of date. "
    "Supply-chain edges are approximate text mining, not a verified bill of materials. Peers from "
    "the labelled sector map are approximate too. A source that fails or returns nothing is listed "
    "under source_status and adds no nodes. Static reference rows are excluded."
)


@dataclass
class _Outcome:
    key: str
    status: str
    items: list[dict[str, Any]] = field(default_factory=list)
    sources: list[str] = field(default_factory=list)
    reason: str | None = None
    total: int = 0


def _iso(value: Any) -> str | None:
    if isinstance(value, datetime):
        return value.isoformat()
    if value is None or value == "":
        return None
    if isinstance(value, float) and value != value:  # NaN from a pandas frame is missing, not "nan"
        return None
    if value is pd.NaT or value is pd.NA:
        return None
    return str(value)


def _text(value: Any) -> str:
    return str(value or "").strip()


def _num(value: Any) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if out != out or out in (float("inf"), float("-inf")):
        return None
    return out


def _item(
    *,
    kind: str,
    name: str,
    relation: str,
    as_of: str | None,
    source: str,
    source_key: str,
    approximate: bool = False,
    key: str | None = None,
    metrics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "type": kind,
        "name": name,
        "key": key,
        "relation": relation,
        "as_of": as_of,
        "source": source,
        "source_key": source_key,
        "approximate": approximate,
        "metrics": metrics or {},
    }


def _budget_param(value: Any) -> float:
    """Per-source budget in seconds; a missing or non-numeric value uses the default."""
    out = _num(value)
    return 12.0 if out is None else out


def _latest_10k_date(payload: dict[str, Any]) -> str | None:
    """Filing date of the most recent 10-K SPLC read, or None when SPLC named none.

    The as-of of an extracted supply-chain share is the filing it was read from,
    not the time RMAP ran.
    """
    filings = payload.get("filings")
    if isinstance(filings, pd.DataFrame):
        if filings.empty or "filingDate" not in filings.columns:
            return None
        return _iso(filings.iloc[0].get("filingDate"))
    if isinstance(filings, list):
        for item in filings:
            if isinstance(item, dict) and item.get("form") == "10-K" and item.get("filingDate"):
                return _iso(item.get("filingDate"))
    return None


def _sources_of(result: FunctionResult) -> list[str]:
    return [str(s) for s in (result.sources or [])]


def _join_sources(parts: list[str], fallback: str) -> str:
    return ", ".join(parts) if parts else fallback


@FunctionRegistry.register
class RMAPFunction(BaseFunction):
    code = "RMAP"
    name = "Relationship Map"
    description = (
        "Network of a ticker's holders, officers, peers, suppliers and customers and recent filings, "
        "each edge naming its source."
    )
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF)
    category = "equity"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            raise ValueError("RMAP requires a symbol")
        if instrument.asset_class not in {AssetClass.EQUITY, AssetClass.ETF}:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "not_applicable",
                    "reason": f"RMAP covers equities and ETFs, not {instrument.asset_class.value}.",
                    "nodes": [],
                    "edges": [],
                    "rows": [],
                    "source_status": [],
                    "methodology": METHODOLOGY,
                },
                sources=[],
                metadata={"live": False},
            )
        budget = max(2.0, min(_budget_param(params.get("timeout")), 20.0))
        outcomes = await asyncio.gather(
            self._guard("holders", self._holders(instrument, budget)),
            self._guard("officers", self._officers(instrument, budget)),
            self._guard("peers", self._peers(instrument, budget)),
            self._guard("supply_chain", self._supply_chain(instrument, budget)),
            self._guard("events", self._events(instrument, budget)),
        )
        return self._assemble(instrument, list(outcomes))

    # ── per-source collectors ─────────────────────────────────────────

    async def _guard(self, key: str, coro: Any) -> _Outcome:
        try:
            return await coro
        except asyncio.TimeoutError:
            return _Outcome(key=key, status="provider_unavailable", reason="The source timed out.")
        except Exception as exc:  # one failing source must not sink the graph
            return _Outcome(key=key, status="provider_unavailable", reason=str(exc) or type(exc).__name__)

    async def _holders(self, instrument: Instrument, budget: float) -> _Outcome:
        res = await asyncio.wait_for(HDSFunction(self.deps).execute(instrument, live=True), timeout=budget)
        payload = res.data if isinstance(res.data, dict) else {}
        rows = [r for r in (payload.get("rows") or []) if isinstance(r, dict)]
        items: list[dict[str, Any]] = []
        for row in rows:
            if row.get("holder_type") not in HOLDER_TYPES:
                continue
            name = _text(row.get("holder"))
            if not name:
                continue
            items.append(_item(
                kind="holder",
                name=name,
                relation="holds",
                as_of=_iso(row.get("quarter") or row.get("date_reported")),
                source=_join_sources(_sources_of(res), "HDS"),
                source_key="holders",
                metrics={
                    "holder_type": row.get("holder_type"),
                    "shares": _num(row.get("shares")),
                    "pct_outstanding": _num(row.get("pct_outstanding")),
                },
            ))
        items.sort(key=lambda it: -(it["metrics"].get("shares") or 0.0))
        if items:
            return _Outcome("holders", "ok", items, _sources_of(res), total=len(items))
        reason = payload.get("reason") or f"No holder rows returned for {instrument.symbol}."
        status = "provider_unavailable" if payload.get("status") == "provider_unavailable" else "empty"
        return _Outcome("holders", status, [], _sources_of(res), reason=str(reason))

    async def _officers(self, instrument: Instrument, budget: float) -> _Outcome:
        items: list[dict[str, Any]] = []
        sources: list[str] = []
        notes: list[str] = []
        des = await asyncio.wait_for(DESFunction(self.deps).execute(instrument), timeout=budget)
        des_payload = des.data if isinstance(des.data, dict) else {}
        sources += _sources_of(des)
        ceo = _text(des_payload.get("ceo"))
        if ceo:
            items.append(_item(
                kind="officer", name=ceo, relation="CEO", as_of=_iso(des.fetched_at),
                source=_join_sources(_sources_of(des), "DES"), source_key="officers",
            ))
        try:
            form4 = await asyncio.wait_for(FORM4Function(self.deps).execute(instrument), timeout=budget)
            form4_payload = form4.data if isinstance(form4.data, dict) else {}
            sources += _sources_of(form4)
            # The CEO is already a node; a Form 4 filer with the same name is the same person.
            seen: set[str] = {ceo.upper()} if ceo else set()
            for row in (form4_payload.get("rows") or []):
                if not isinstance(row, dict):
                    continue
                name = _text(row.get("filer") or row.get("insider"))
                if not name or name.upper() in seen:
                    continue
                seen.add(name.upper())
                items.append(_item(
                    kind="officer",
                    name=name,
                    relation=_text(row.get("role")) or "Form 4 insider",
                    as_of=_iso(row.get("filingDate") or row.get("date")),
                    source="FORM4",
                    source_key="officers",
                    metrics={
                        "transaction_type": row.get("transaction_type"),
                        "shares": _num(row.get("shares")),
                    },
                ))
        except asyncio.TimeoutError:
            notes.append("FORM4 timed out.")
        except Exception as exc:
            notes.append(f"FORM4: {exc or type(exc).__name__}")
        if items:
            return _Outcome("officers", "ok", items, sources, total=len(items))
        reason = "; ".join(notes) or f"No officer or insider rows returned for {instrument.symbol}."
        return _Outcome("officers", "empty", [], sources, reason=reason)

    async def _peers(self, instrument: Instrument, budget: float) -> _Outcome:
        res = await asyncio.wait_for(RVFunction(self.deps).execute(instrument), timeout=budget)
        meta = res.metadata if isinstance(res.metadata, dict) else {}
        peers = [_text(p).upper() for p in (meta.get("peers") or []) if _text(p)]
        peer_source = _text(meta.get("peer_source")) or "none"
        approximate = peer_source == "reference_sector_map"
        items = [
            _item(
                kind="peer", name=p, relation="peer", as_of=_iso(res.fetched_at),
                source=f"RV ({peer_source})", source_key="peers", approximate=approximate,
                key=p,
            )
            for p in peers if p != instrument.symbol.upper()
        ]
        if items:
            return _Outcome("peers", "ok", items, _sources_of(res), total=len(items))
        payload = res.data if isinstance(res.data, dict) else {}
        return _Outcome("peers", "empty", [], _sources_of(res),
                        reason=str(payload.get("reason") or "No peer set was resolved."))

    async def _supply_chain(self, instrument: Instrument, budget: float) -> _Outcome:
        res = await asyncio.wait_for(SPLCFunction(self.deps).execute(instrument), timeout=budget)
        payload = res.data if isinstance(res.data, dict) else {}
        if payload.get("status") == "provider_unavailable":
            errors = [str(e) for e in ((res.metadata or {}).get("provider_errors") or []) if e]
            return _Outcome("supply_chain", "provider_unavailable", [], _sources_of(res),
                            reason="; ".join(errors) or "SEC EDGAR returned no 10-K to read.")
        filed_as_of = _latest_10k_date(payload)
        items: list[dict[str, Any]] = []
        excluded = 0
        for row in (payload.get("rows") or []):
            if not isinstance(row, dict):
                continue
            relationship = _text(row.get("relationship")).lower()
            mode = _text(row.get("source_mode")).lower()
            name = _text(row.get("counterparty"))
            if "customer" in relationship:
                kind = "customer"
            elif "supplier" in relationship:
                kind = "supplier"
            else:
                continue
            if not name:
                continue
            if "reference" in mode or "unavailable" in mode:
                excluded += 1
                continue
            items.append(_item(
                kind=kind,
                name=name,
                relation=relationship,
                # No fetch-time fallback: a share read from a 10-K is as of that filing.
                as_of=_iso(row.get("filingDate")) or filed_as_of,
                source="SPLC (10-K text mining)",
                source_key="supply_chain",
                approximate=True,
                metrics={
                    "disclosed_pct": _num(row.get("disclosed_pct")),
                    "fiscal_year": row.get("fiscal_year"),
                    "confidence": _num(row.get("confidence")),
                },
            ))
        if items:
            outcome = _Outcome("supply_chain", "ok", items, _sources_of(res), total=len(items))
            outcome.reason = f"{excluded} static reference row(s) excluded." if excluded else None
            return outcome
        reason = payload.get("reason") or (
            f"{excluded} static reference row(s) were excluded; no 10-K counterparties were extracted."
            if excluded else "No 10-K counterparties were extracted."
        )
        return _Outcome("supply_chain", "empty", [], _sources_of(res), reason=str(reason))

    async def _events(self, instrument: Instrument, budget: float) -> _Outcome:
        sec = self.deps.sec_edgar
        if sec is None:
            return _Outcome("events", "provider_unavailable", reason="SEC EDGAR is not configured.")
        df = await asyncio.wait_for(
            sec.fetch(DataRequest(kind=DataKind.EVENTS, instrument=instrument)), timeout=budget,
        )
        if not isinstance(df, pd.DataFrame) or "form" not in df.columns:
            return _Outcome("events", "provider_unavailable", reason="SEC EDGAR returned no filing list.")
        picked = df[df["form"].isin(EVENT_FORMS)]
        items: list[dict[str, Any]] = []
        for _, row in picked.iterrows():
            form = _text(row.get("form"))
            date = _iso(row.get("filingDate") or row.get("reportDate"))
            accession = _text(row.get("accessionNumber"))
            items.append(_item(
                kind="event",
                name=f"{form} {date or ''}".strip(),
                key=accession or None,
                relation=form,
                as_of=date,
                source="SEC EDGAR",
                source_key="events",
                metrics={"form": form, "accession": accession or None},
            ))
        if items:
            return _Outcome("events", "ok", items, ["sec_edgar"], total=len(items))
        return _Outcome("events", "empty", [], ["sec_edgar"],
                        reason="No recent 8-K, 10-K or 10-Q filings returned.")

    # ── assembly ──────────────────────────────────────────────────────

    def _assemble(self, instrument: Instrument, outcomes: list[_Outcome]) -> FunctionResult:
        symbol = instrument.symbol.upper()
        center_id = f"company:{symbol}"
        nodes: list[dict[str, Any]] = [{
            "id": center_id, "label": symbol, "type": "company", "weight": 3.0, "sublabel": "Subject",
        }]
        edges: list[dict[str, Any]] = []
        rows: list[dict[str, Any]] = []
        seen: set[str] = {center_id}
        truncated: dict[str, int] = {}
        provider_errors: list[str] = []
        for outcome in outcomes:
            if outcome.reason and outcome.status in {"provider_unavailable", "error"}:
                provider_errors.append(f"{outcome.key}: {outcome.reason}")
            kept_per_type: dict[str, int] = {}
            for it in outcome.items:
                kind = it["type"]
                limit = TYPE_LIMITS.get(kind, 8)
                if kept_per_type.get(kind, 0) >= limit:
                    truncated[kind] = truncated.get(kind, 0) + 1
                    continue
                kept_per_type[kind] = kept_per_type.get(kind, 0) + 1
                node_id = f"{kind}:{(it.get('key') or it['name']).upper()}"
                if node_id not in seen:
                    seen.add(node_id)
                    nodes.append({
                        "id": node_id, "label": it["name"], "type": kind, "weight": 1.0,
                        "sublabel": it["relation"],
                    })
                edges.append({
                    "source": node_id, "target": center_id, "type": kind, "label": it["relation"],
                    "weight": 1.0, "source_key": it["source_key"], "provenance": it["source"],
                    "as_of": it["as_of"], "approximate": it["approximate"], "metrics": it["metrics"],
                })
                rows.append({
                    "type": kind, "name": it["name"], "relation": it["relation"],
                    "source": it["source"], "as_of": it["as_of"],
                    "approximate": it["approximate"], "metrics": it["metrics"],
                })
        source_status = [
            {
                "key": o.key,
                "label": SOURCE_LABELS.get(o.key, o.key),
                "status": o.status,
                "count": len(o.items),
                "total": o.total,
                "as_of": max((it["as_of"] for it in o.items if it["as_of"]), default=None),
                "sources": o.sources,
                "reason": o.reason,
            }
            for o in outcomes
        ]
        ok_count = sum(1 for o in outcomes if o.status == "ok")
        failing = [o for o in outcomes if o.status in {"provider_unavailable", "error"}]
        missing = [SOURCE_LABELS.get(o.key, o.key) for o in outcomes if o.status != "ok"]
        if ok_count == 0:
            status = "provider_unavailable" if failing else "empty"
        elif missing:
            status = "partial"
        else:
            status = "ok"
        reason = None
        if missing:
            reason = "Not shown: " + ", ".join(missing) + ". Each source names its own reason in source_status."
        data: dict[str, Any] = {
            "status": status,
            "reason": reason,
            "center": {"id": center_id, "label": symbol, "type": "company"},
            "nodes": nodes,
            "edges": edges,
            "rows": rows,
            "source_status": source_status,
            "node_types": list(NODE_TYPES),
            "as_of": datetime.now().astimezone().isoformat(),
            "methodology": METHODOLOGY,
        }
        sources = sorted({s for o in outcomes for s in o.sources})
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources,
            metadata={
                "live": True,
                "provider_errors": provider_errors,
                "truncated": truncated,
                "edge_count": len(edges),
                "node_count": len(nodes),
            },
        )
