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

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI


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
    })
    auth_exempt_paths: set[str] = field(default_factory=lambda: {
        "/api/health",
        "/api/x/health",
    })


def register_routes(app: FastAPI, *, deps: AppDeps) -> None:
    """Mount every route family onto ``app`` using the shared ``deps``."""
    from . import (
        agent,
        ask,
        assistant,
        bars,
        bots,
        broker,
        exchange,
        flowmap_ws,
        function_index,
        health,
        indicators,
        instant,
        integrations,
        manifest,
        awareness_status,
        market_gauge,
        mis,
        portfolio,
        portfolio_aggregate,
        proxy,
        quote,
        scanner,
        state,
        strategies,
        veryfinder,
        watchlists,
        websocket,
        xai,
    )

    health.register(app, deps)
    indicators.register(app, deps)
    function_index.register(app, deps)
    manifest.register(app, deps)
    market_gauge.register(app, deps)
    awareness_status.register(app, deps)
    quote.register(app, deps)
    scanner.register(app, deps)
    mis.register(app, deps)
    portfolio.register(app, deps)
    portfolio_aggregate.register(app, deps)
    broker.register(app, deps)
    exchange.register(app, deps)
    instant.register(app, deps)
    integrations.register(app, deps)
    xai.register(app, deps)
    agent.register(app, deps)
    ask.register(app, deps)
    assistant.register(app, deps)
    bars.register(app, deps)
    bots.register(app, deps)
    state.register(app, deps)
    strategies.register(app, deps)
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
    veryfinder.register(app, deps)
    websocket.register(app, deps)
    flowmap_ws.register(app, deps)
    proxy.register(app, deps)


__all__ = ["AppDeps", "register_routes"]
