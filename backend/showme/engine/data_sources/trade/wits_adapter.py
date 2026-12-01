"""Keyless WITS tariff client for the trade-policy feed.

Thin re-export of the shared WITS client in ``macro.wits_adapter`` so the trade feed and the
trade-flow panel use one cache, one pacing rule and one parser. See that module for the
verification status of the endpoint and indicator codes.
"""

from __future__ import annotations

from showme.engine.data_sources.macro.wits_adapter import (  # noqa: F401 - re-exported API
    INDICATORS,
    PROVIDER_LABEL,
    WitsError,
    build_url,
    fetch_tariffs,
    parse_rows,
)
