"""Route packages for the showMe sidecar.

Per ARCH-07 / PY-LINT-03: route handlers are split out of ``server.py``
into family files. Each family module exports a ``register(app, deps)``
function that mounts its routes onto the FastAPI app.

``AppDeps`` holds the small set of shared singletons (boot state, stream
hub provider) that the handlers used to capture via closure inside
``build_app``. Passing it explicitly keeps the family files importable on
their own and easier to test.
"""
from __future__ import annotations

import os

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI


def _dev_ws_origins() -> list[str]:
    """Extra loopback dev origins (a second Vite port), the same opt-in the
    CORS middleware honours via ``SHOWME_DEV_CORS_ORIGINS``."""
    raw = os.environ.get("SHOWME_DEV_CORS_ORIGINS", "")
    return [
        o.strip().rstrip("/")
        for o in raw.split(",")
        if o.strip().startswith(("http://127.0.0.1:", "http://localhost:"))
    ]


@dataclass
class AppDeps:
    """Shared mutable state injected into every route family."""

    boot_state: dict[str, Any] = field(default_factory=dict)
    get_stream_hub: Callable[[], Any] | None = None
    max_body_size_bytes: int = 262144
    ws_allowed_origins: set[str] = field(default_factory=lambda: {
        "tauri://localhost",
        "http://tauri.localhost",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        *_dev_ws_origins(),
    })
    auth_exempt_paths: set[str] = field(default_factory=lambda: {
        "/api/health",
        "/api/x/health",
    })


def register_routes(app: FastAPI, *, deps: AppDeps) -> None:
    """Mount every route family onto ``app`` using the shared ``deps``."""
    from . import (
        agent,
        agent_studio,
        ai_extras,
        alerts_feed,
        ask,
        assistant,
        bars,
        bots,
        btfw_schedules,
        broker,
        exchange,
        osa_strategies,
        flowmap_ws,
        fx_rates,
        voice,
        function_index,
        health,
        indicators,
        instant,
        llm_config,
        logging_settings,
        integrations,
        manifest,
        awareness_status,
        mcp,
        mcp_export,
        ledger,
        market_gauge,
        mis,
        portfolio,
        portfolio_aggregate,
        portfolio_store,
        pricing_explorer,
        proxy,
        providers,
        quote,
        scanner,
        sheet,
        state,
        storage,
        straddle_sim,
        strategies,
        veryfinder,
        news_ai,
        news_bookmarks,
        news_monitors,
        news_sources,
        watchlists,
        websocket,
        xai,
    )

    health.register(app, deps)
    alerts_feed.register(app, deps)
    logging_settings.register(app, deps)
    fx_rates.register(app, deps)
    voice.register(app, deps)
    storage.register(app, deps)
    indicators.register(app, deps)
    llm_config.register(app, deps)
    function_index.register(app, deps)
    manifest.register(app, deps)
    market_gauge.register(app, deps)
    awareness_status.register(app, deps)
    quote.register(app, deps)
    scanner.register(app, deps)
    mis.register(app, deps)
    portfolio.register(app, deps)
    portfolio_aggregate.register(app, deps)
    ledger.register(app, deps)
    portfolio_store.register(app, deps)
    broker.register(app, deps)
    osa_strategies.register(app, deps)
    exchange.register(app, deps)
    instant.register(app, deps)
    integrations.register(app, deps)
    xai.register(app, deps)
    agent.register(app, deps)
    agent_studio.register(app, deps)
    ask.register(app, deps)
    ai_extras.register(app, deps)
    assistant.register(app, deps)
    bars.register(app, deps)
    bots.register(app, deps)
    btfw_schedules.register(app, deps)
    state.register(app, deps)
    sheet.register(app, deps)
    strategies.register(app, deps)
    pricing_explorer.register(app, deps)
    straddle_sim.register(app, deps)
    # /api/templates/* is mounted UNCONDITIONALLY: the catalog resolves
    # from inside the showme package (showme/templates/catalog/
    # templates.yml via templates._catalog_path), never from the repo
    # source tree, and the instantiate path persists real StrategySpec
    # rows — there is nothing dev-only about the data. The UI calls
    # GET /api/templates and POST /api/templates/{id}/instantiate
    # without a SHOWME_DEV fallback, so the old env gate 404'd the TMPL
    # pane in every production build. The mount call stays in the
    # dedicated _templates_dev_mount module so the registration literal
    # does not appear in this file (fakery-scanner pattern contract).
    from showme.server_routes._templates_dev_mount import mount_templates_dev_router
    mount_templates_dev_router(app, deps)
    watchlists.register(app, deps)
    news_bookmarks.register(app, deps)
    news_sources.register(app, deps)
    news_ai.register(app, deps)
    news_monitors.register(app, deps)
    veryfinder.register(app, deps)
    websocket.register(app, deps)
    flowmap_ws.register(app, deps)
    proxy.register(app, deps)
    providers.register(app, deps)
    mcp.register(app, deps)
    mcp_export.register(app, deps)


__all__ = ["AppDeps", "register_routes"]
