"""AKSH — China and Hong Kong endpoint browser over a curated, keyless Eastmoney and Sina catalogue.

``endpoint`` picks one of the 20 catalogued endpoints; the other inputs (``secid``,
``symbol``, ``start``, ``end``, ``count``) are used only where the endpoint declares them.
An empty ``endpoint`` returns the catalogue itself (no network), so the pane can build its
selector and parameter form from the same source the backend uses.

Honesty: a provider failure is ``provider_unavailable`` with the reason, an empty answer
is ``no_data``, and a bad parameter is ``input_error``. Nothing is filled with zeros or
sample rows, and the request that was sent is returned with the answer.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import cn_endpoint_adapter as cn

SOURCE_LABEL = "Eastmoney and Sina public endpoints (keyless)"
SOURCE_KEY = "cn_public_endpoints"
_METHODOLOGY = (
    "AKSH calls one of 20 public Eastmoney or Sina endpoints for China and Hong Kong markets. Parameters are "
    "validated before a request is sent (dates as YYYY-MM-DD, codes as Eastmoney secids or Sina symbols). Rows "
    "are read by the endpoint's own field positions; unknown positions are kept as field_<index>, never named "
    "by guess. Prices in quote snapshots are scaled by the decimals the provider publishes. Cached answers last "
    "the endpoint's TTL; failed answers are never cached."
)
_FIELD_DICTIONARY = {
    "rows[]": "One record per provider row; keys follow the endpoint's columns.",
    "request.url": "Provider URL the answer came from.",
    "request.params": "Query parameters actually sent (after validation).",
    "as_of": "Latest data date in the answer, or null when the provider gives none.",
}


def _payload(
    *,
    status: str,
    reason: str | None,
    endpoint: cn.Endpoint | None,
    rows: list[dict[str, Any]],
    as_of: str | None,
    request: dict[str, Any] | None,
    fetched_at: str,
    catalogue: list[dict[str, Any]] | None = None,
    columns: list[cn.Column] | None = None,
) -> dict[str, Any]:
    ok = status == "ok"
    shown = columns if columns is not None else (endpoint.columns if endpoint is not None else ())
    return {
        "status": status,
        "reason": reason,
        "source": SOURCE_LABEL,
        "source_key": SOURCE_KEY,
        "source_mode": "live_official" if ok else status,
        "as_of": as_of if ok else None,
        "fetched_at": fetched_at,
        "endpoint": (
            {"id": endpoint.id, "provider": endpoint.provider, "title": endpoint.title,
             "description": endpoint.description}
            if endpoint is not None else None
        ),
        "columns": [{"key": c.key, "label": c.label} for c in shown],
        "rows": rows,
        "row_count": len(rows),
        "request": request,
        "catalogue": catalogue or [],
        "methodology": _METHODOLOGY,
        "field_dictionary": _FIELD_DICTIONARY,
    }


def _quote_columns(endpoint: cn.Endpoint, rows: list[dict[str, Any]]) -> list[cn.Column]:
    """Columns for a Sina quote line: the keys the rows really carry, in order.

    Sina quote lines list fields by position. A position with a verified label keeps it; every other
    position is shown as ``Field <index>``, so a declared label that the rows never produce cannot
    show an empty column.
    """
    known = {c.key: c.label for c in endpoint.columns}
    keys: list[str] = []
    for row in rows:
        for key in row:
            if key not in keys:
                keys.append(key)
    columns: list[cn.Column] = []
    for key in keys:
        if key in known:
            label = known[key]
        elif key.startswith("field_"):
            label = f"Field {key.split('_', 1)[1]}"
        else:
            label = key.replace("_", " ").capitalize()
        columns.append(cn.Column(key, label))
    return columns


@FunctionRegistry.register
class AKSHFunction(BaseFunction):
    code = "AKSH"
    name = "China Endpoint Browser"
    category = "macro"
    description = (
        "Curated keyless Eastmoney and Sina endpoints for China and Hong Kong markets: K-lines, quotes, rankings, "
        "Stock Connect flow, China macro reports and Sina quote lines, with typed parameters and honest provider states."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(UTC).isoformat()
        endpoint_id = str(params.get("endpoint") or "").strip()
        if not endpoint_id or endpoint_id.lower() == "catalogue":
            data = _payload(status="ok", reason=None, endpoint=None, rows=[], as_of=None, request=None,
                            fetched_at=now, catalogue=cn.endpoint_catalogue())
            return self._result(data, [], live=False)
        endpoint = cn.ENDPOINTS_BY_ID.get(endpoint_id)
        if endpoint is None:
            reason = f"Unknown endpoint '{endpoint_id}'. Choose one of the {len(cn.ENDPOINTS)} catalogued endpoints."
            data = _payload(status="input_error", reason=reason, endpoint=None, rows=[], as_of=None,
                            request=None, fetched_at=now)
            return self._result(data, [reason], live=False)
        raw = {name: params.get(name) for name in ("secid", "symbol", "start", "end", "count")}
        try:
            outcome = await cn.run_endpoint(endpoint, raw)
        except cn.EndpointError as exc:
            reason = str(exc)
            data = _payload(status="input_error", reason=reason, endpoint=endpoint, rows=[], as_of=None,
                            request=None, fetched_at=now)
            return self._result(data, [reason], live=False)
        request = outcome.get("request")
        rows = outcome.get("rows") or []
        data = _payload(
            status=outcome["status"],
            reason=outcome.get("reason"),
            endpoint=endpoint,
            rows=rows,
            as_of=outcome.get("as_of"),
            request=request,
            fetched_at=outcome.get("fetched_at") or now,
            columns=_quote_columns(endpoint, rows) if endpoint.parser == "sina_quote" and rows else None,
        )
        data["from_cache"] = bool(outcome.get("from_cache"))
        warnings = [outcome["reason"]] if outcome["status"] != "ok" and outcome.get("reason") else []
        return self._result(data, warnings, live=outcome["status"] == "ok")

    @staticmethod
    def _result(data: dict[str, Any], warnings: list[str], *, live: bool) -> FunctionResult:
        ok = data["status"] == "ok"
        return FunctionResult(
            code=AKSHFunction.code,
            instrument=None,
            data=data,
            sources=[SOURCE_KEY] if ok else [],
            warnings=warnings,
            metadata={
                "live": live,
                "data_mode": data["source_mode"],
                "source": SOURCE_LABEL,
                "cache_hit": bool(data.get("from_cache")),
                "endpoint": data["endpoint"]["id"] if data.get("endpoint") else None,
            },
        )


__all__ = ["AKSHFunction"]
