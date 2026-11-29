"""Label results that come from a local store on this machine (notes, files,
docs, the spreadsheet workspace): never a market feed, never live."""

from __future__ import annotations

from showme.engine.core.base_function import FunctionResult


def mark_local(result: FunctionResult) -> FunctionResult:
    metadata = dict(result.metadata or {})
    metadata.setdefault("data_mode", "user_supplied")
    metadata.setdefault("live", False)
    result.metadata = metadata
    return result
