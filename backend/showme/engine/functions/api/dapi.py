"""DAPI — Data API for Excel/external clients (REST surface specification).

Two-tier resolution:
  1. If a live route-table provider is assigned to
     ``FunctionDeps.dapi_route_provider``, DAPI returns the actual FastAPI
     routes. NOTE: no startup code in this build assigns it (the engine's
     deps are created in ``engine/services/function_factory.py``), so every
     live call reports ``source_mode=curated_manifest``.
  2. Otherwise DAPI uses the curated manifest below, which is kept aligned
     with ``backend/showme/server_routes/*.py``. Audit gate:
     ``backend/tests/test_dapi.py::test_curated_manifest_matches_routes``
     guards the curated list against drift from the real router table (the
     drift check is a test, not a runtime comparison).

Filter resolution (2026-09 fix): the routed ``/api/fn/{code}`` layer merges
generic agent defaults into EVERY call — for a CRYPTO desk that bundle carries
``query="bitcoin cryptocurrency"``, which is a news topic, not a route filter.
DAPI used to apply it as its own filter and silently returned zero rows (the
pane showed "ROUTES 0/46" and blamed an attaching engine). The manifest is
never silently emptied: explicit filters use ``path_filter`` (or ``filter``),
and a routed legacy ``query`` that matches no route is ignored and reported
via ``warnings`` + ``summary.ignored_filter``.
"""

from __future__ import annotations

from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument


# Curated manifest — keep aligned with ``backend/showme/server_routes/*.py``.
# Each row's ``path`` MUST match the FastAPI route exactly (no /api/v1 prefix,
# the live sidecar mounts everything under /api directly).
DAPI_CURATED_ROUTES: list[dict[str, str]] = [
    # ── health / sidecar ──
    {"method": "GET", "path": "/api/health", "purpose": "Sidecar and engine health check.", "request_body": "-", "response_shape": "{ ok, engine }", "mutates_state": "no", "example": "/api/health"},
    {"method": "GET", "path": "/api/sidecar/info", "purpose": "Sidecar version, build metadata, runtime info.", "request_body": "-", "response_shape": "{ version, build, runtime }", "mutates_state": "no", "example": "/api/sidecar/info"},
    {"method": "GET", "path": "/api/sidecar/ticker", "purpose": "Cheap heartbeat for native UI keep-alive.", "request_body": "-", "response_shape": "{ tick, monotonic }", "mutates_state": "no", "example": "/api/sidecar/ticker"},
    {"method": "GET", "path": "/api/awareness/status", "purpose": "Awareness per-dataset freshness (/status) and cooling hosts.", "request_body": "-", "response_shape": "{ ok, reason, datasets[], cooling_hosts, generated_at, notes }", "mutates_state": "no", "example": "/api/awareness/status"},
    # ── function dispatch ──
    {"method": "GET", "path": "/api/function-index", "purpose": "Registered function catalog used by the native sidebar.", "request_body": "-", "response_shape": "FunctionIndexEntry[]", "mutates_state": "no", "example": "/api/function-index"},
    {"method": "GET/POST", "path": "/api/fn/{code}", "purpose": "Run any ShowMe function with JSON params.", "request_body": "{ symbol?, asset_class?, params... }", "response_shape": "FunctionCallResult", "mutates_state": "depends on function", "example": "/api/fn/BQL"},
    # ── quote / symbol ──
    {"method": "GET", "path": "/api/quote/{symbol}", "purpose": "Fast quote lookup for a symbol.", "request_body": "-", "response_shape": "{ symbol, price, change, source }", "mutates_state": "no", "example": "/api/quote/AAPL"},
    {"method": "GET", "path": "/api/symbol/resolve", "purpose": "Resolve user input (ticker, coin or company name) to a canonical symbol/asset class; says whether a plain US ticker is in the listed-company directory.", "request_body": "-", "response_shape": "{ input, symbol, asset_class, changed, known, name, suggestions[], directory }", "mutates_state": "no", "example": "/api/symbol/resolve?symbol=apple"},
    {"method": "GET", "path": "/api/symbol/search", "purpose": "Type-ahead for the symbol box: listed companies (SEC directory) and known coins by ticker prefix or company-name word.", "request_body": "-", "response_shape": "{ query, results[{ symbol, name, exchange, asset_class }], directory }", "mutates_state": "no", "example": "/api/symbol/search?q=micro&limit=8"},
    # ── portfolio / state ──
    {"method": "GET", "path": "/api/state/positions", "purpose": "Local portfolio position snapshot.", "request_body": "-", "response_shape": "Position[]", "mutates_state": "no", "example": "/api/state/positions"},
    {"method": "GET", "path": "/api/state/trades", "purpose": "Local trade-log snapshot.", "request_body": "-", "response_shape": "Trade[]", "mutates_state": "no", "example": "/api/state/trades"},
    {"method": "GET", "path": "/api/state/migrations", "purpose": "Migration status for persisted local state.", "request_body": "-", "response_shape": "{ applied, pending }", "mutates_state": "no", "example": "/api/state/migrations"},
    {"method": "GET", "path": "/api/llm/cost", "purpose": "Aggregate LLM cost telemetry for local sessions.", "request_body": "-", "response_shape": "{ total_usd, by_model }", "mutates_state": "no", "example": "/api/llm/cost"},
    {"method": "POST", "path": "/api/portfolio/positions/{symbol}/close", "purpose": "Preview or close a local portfolio position (dry_run defaults to true).", "request_body": "{ dry_run?, exit_price?, reason?, import_legacy? }", "response_shape": "{ ok, dry_run, record, remaining_positions, closed_symbols, degraded, degraded_reason }", "mutates_state": "yes when dry_run=false", "example": "/api/portfolio/positions/BTCUSDT/close"},
    # ── broker (paper) ──
    {"method": "GET", "path": "/api/broker/info", "purpose": "Paper broker identity/status.", "request_body": "-", "response_shape": "{ broker, mode }", "mutates_state": "no", "example": "/api/broker/info"},
    {"method": "GET", "path": "/api/broker/positions", "purpose": "Paper broker position snapshot.", "request_body": "-", "response_shape": "Position[]", "mutates_state": "no", "example": "/api/broker/positions"},
    {"method": "POST", "path": "/api/broker/positions/{symbol}/close", "purpose": "Submit a closing order for a broker position (typed account-label confirmation required).", "request_body": "{ confirmation_token, quantity?, broker? }", "response_shape": "{ broker, order }", "mutates_state": "yes", "example": "/api/broker/positions/AAPL/close"},
    {"method": "GET", "path": "/api/broker/orders", "purpose": "Paper broker order blotter.", "request_body": "-", "response_shape": "Order[]", "mutates_state": "no", "example": "/api/broker/orders"},
    {"method": "POST", "path": "/api/broker/orders", "purpose": "Create a paper order.", "request_body": "{ symbol, side, qty, type, tif }", "response_shape": "Order", "mutates_state": "yes", "example": "/api/broker/orders"},
    {"method": "DELETE/GET", "path": "/api/broker/orders/{order_id}", "purpose": "GET: status of one order by its broker id, from the venue's own record (404 with the reason when the venue no longer lists it). DELETE: cancel an open order.", "request_body": "-", "response_shape": "{ broker, order, source } | { cancelled, order_id }", "mutates_state": "yes", "example": "/api/broker/orders/{order_id}"},
    # ── scanner ──
    {"method": "GET", "path": "/api/scanner/universes", "purpose": "List available scanner universes.", "request_body": "-", "response_shape": "Universe[]", "mutates_state": "no", "example": "/api/scanner/universes"},
    {"method": "POST", "path": "/api/scanner/run", "purpose": "Run a scanner job synchronously.", "request_body": "{ universe, filters? }", "response_shape": "ScanResult", "mutates_state": "no", "example": "/api/scanner/run"},
    # ── MIS (Multi-Indicator Scan) ──
    {"method": "GET", "path": "/api/mis/markets", "purpose": "List MIS market presets (CRYPTO/EQUITY/...).", "request_body": "-", "response_shape": "MarketPreset[]", "mutates_state": "no", "example": "/api/mis/markets"},
    {"method": "GET", "path": "/api/mis/indicators", "purpose": "List MIS indicators with weights.", "request_body": "-", "response_shape": "Indicator[]", "mutates_state": "no", "example": "/api/mis/indicators"},
    {"method": "GET", "path": "/api/mis/config", "purpose": "Read current MIS calibration.", "request_body": "-", "response_shape": "MISConfig", "mutates_state": "no", "example": "/api/mis/config"},
    {"method": "PUT", "path": "/api/mis/config", "purpose": "Update MIS calibration.", "request_body": "MISConfig", "response_shape": "MISConfig", "mutates_state": "yes", "example": "/api/mis/config"},
    {"method": "POST", "path": "/api/mis/scan", "purpose": "Run MIS consensus scan.", "request_body": "{ market, tfs?, limit? }", "response_shape": "MISRow[]", "mutates_state": "no", "example": "/api/mis/scan"},
    # ── INSTANT line ──
    {"method": "GET", "path": "/api/instant/status", "purpose": "INSTANT line status.", "request_body": "-", "response_shape": "{ ok, sources }", "mutates_state": "no", "example": "/api/instant/status"},
    {"method": "GET", "path": "/api/instant/events", "purpose": "INSTANT recent events.", "request_body": "-", "response_shape": "InstantEvent[]", "mutates_state": "no", "example": "/api/instant/events"},
    {"method": "GET", "path": "/api/instant/health", "purpose": "INSTANT health probe.", "request_body": "-", "response_shape": "{ ok }", "mutates_state": "no", "example": "/api/instant/health"},
    {"method": "GET", "path": "/api/instant/performance", "purpose": "INSTANT latency/perf stats.", "request_body": "-", "response_shape": "{ latency_ms_p50, p95 }", "mutates_state": "no", "example": "/api/instant/performance"},
    {"method": "POST", "path": "/api/instant/backfill", "purpose": "Trigger INSTANT backfill for missed events.", "request_body": "{ since?, source? }", "response_shape": "{ inserted, scanned }", "mutates_state": "yes", "example": "/api/instant/backfill"},
    # ── watchlists ──
    {"method": "GET", "path": "/api/watchlists", "purpose": "List local watchlists.", "request_body": "-", "response_shape": "Watchlist[]", "mutates_state": "no", "example": "/api/watchlists"},
    {"method": "PUT", "path": "/api/watchlists/{name}", "purpose": "Create/replace a watchlist.", "request_body": "{ symbols, meta? }", "response_shape": "Watchlist", "mutates_state": "yes", "example": "/api/watchlists/default"},
    {"method": "DELETE", "path": "/api/watchlists/{name}", "purpose": "Delete a watchlist.", "request_body": "-", "response_shape": "{ deleted }", "mutates_state": "yes", "example": "/api/watchlists/default"},
    # ── agent / ASK ──
    {"method": "POST", "path": "/api/agent/best-symbol", "purpose": "Rank open function set for a chosen symbol.", "request_body": "{ symbol }", "response_shape": "RankedFn[]", "mutates_state": "no", "example": "/api/agent/best-symbol"},
    {"method": "POST", "path": "/api/ask", "purpose": "Conversational research assistant.", "request_body": "{ q, history? }", "response_shape": "{ answer, citations }", "mutates_state": "no", "example": "/api/ask"},
    # ── veryfinder ──
    {"method": "GET", "path": "/api/veryfinder/health", "purpose": "VeryFinder health probe.", "request_body": "-", "response_shape": "{ ok }", "mutates_state": "no", "example": "/api/veryfinder/health"},
    {"method": "GET", "path": "/api/veryfinder/query", "purpose": "VeryFinder lookup.", "request_body": "-", "response_shape": "VeryFinderHit[]", "mutates_state": "no", "example": "/api/veryfinder/query?q=mil"},
    {"method": "POST", "path": "/api/veryfinder/article", "purpose": "Submit an article for VeryFinder analysis.", "request_body": "{ url|text }", "response_shape": "VeryFinderArticle", "mutates_state": "yes", "example": "/api/veryfinder/article"},
    {"method": "POST", "path": "/api/veryfinder/batch", "purpose": "Batch VeryFinder analyses.", "request_body": "Article[]", "response_shape": "VeryFinderArticle[]", "mutates_state": "yes", "example": "/api/veryfinder/batch"},
    # ── X sentiment ──
    {"method": "GET", "path": "/api/x/health", "purpose": "X (Twitter) scraper health probe.", "request_body": "-", "response_shape": "{ ok }", "mutates_state": "no", "example": "/api/x/health"},
    {"method": "POST", "path": "/api/x/analyze", "purpose": "Analyse X posts for a symbol.", "request_body": "{ symbol, limit? }", "response_shape": "XSentiment", "mutates_state": "no", "example": "/api/x/analyze"},
    {"method": "POST", "path": "/api/x/classify", "purpose": "Classify ad-hoc posts.", "request_body": "{ posts }", "response_shape": "XClassification[]", "mutates_state": "no", "example": "/api/x/classify"},
    {"method": "GET", "path": "/api/x/symbol_chip", "purpose": "Compact symbol-level sentiment chip data.", "request_body": "-", "response_shape": "{ bullish, mentions }", "mutates_state": "no", "example": "/api/x/symbol_chip?symbol=AAPL"},
    {"method": "GET", "path": "/api/x/instant_events", "purpose": "X-derived events for INSTANT feed.", "request_body": "-", "response_shape": "InstantEvent[]", "mutates_state": "no", "example": "/api/x/instant_events"},
    {"method": "GET", "path": "/api/sentiment/market-gauge", "purpose": "CNN Fear & Greed gauge for the Welcome screen, read from Awareness.", "request_body": "-", "response_shape": "{ ok, score?, rating?, as_of?, source?, previous_close? } | { ok: false, reason }", "mutates_state": "no", "example": "/api/sentiment/market-gauge"},
    # ── streaming ──
    {"method": "GET", "path": "/api/stream/stats", "purpose": "WebSocket stream statistics.", "request_body": "-", "response_shape": "{ connections, by_topic }", "mutates_state": "no", "example": "/api/stream/stats"},
    # ── proxy ──
    {"method": "GET/POST/DELETE", "path": "/api/proxy/{path}", "purpose": "Auth-aware proxy to a configured upstream (legacy stub returns 410).", "request_body": "(passthrough)", "response_shape": "(passthrough)", "mutates_state": "depends", "example": "/api/proxy/some/upstream"},
    # ── assistant ──
    {"method": "POST", "path": "/api/assistant/strategy-from-text", "purpose": "Parse natural-language text into a strategy spec (optionally persisting it).", "request_body": "{ text, save? }", "response_shape": "{ spec, notes, saved_id }", "mutates_state": "yes when save=true", "example": "/api/assistant/strategy-from-text"},
    {"method": "POST", "path": "/api/assistant/explain-strategy", "purpose": "Plain-language explanation for a stored strategy id.", "request_body": "{ strategy_id }", "response_shape": "{ explanation }", "mutates_state": "no", "example": "/api/assistant/explain-strategy"},
    # ── bars ──
    {"method": "GET", "path": "/api/bars", "purpose": "OHLCV bars (last N, ascending) for the chart engine; `before` (epoch ms) pages back through history; honest empty + reason on provider failure.", "request_body": "-", "response_shape": "{ symbol, interval, bars[], source, asOf, reason? }", "mutates_state": "no", "example": "/api/bars?symbol=BTCUSDT&interval=1m&limit=500"},
    # ── bots ──
    {"method": "GET", "path": "/api/bots", "purpose": "List configured bots with supervision health (running state, last event/action).", "request_body": "-", "response_shape": "{ records[] }", "mutates_state": "no", "example": "/api/bots"},
    {"method": "POST", "path": "/api/bots", "purpose": "Create a bot (forced to shadow mode and disabled on create).", "request_body": "BotRecord fields", "response_shape": "BotRecord", "mutates_state": "yes", "example": "/api/bots"},
    {"method": "GET", "path": "/api/bots/feed", "purpose": "Newest signals aggregated across all bots.", "request_body": "-", "response_shape": "{ generated_at, signals[], per_bot_signal_count }", "mutates_state": "no", "example": "/api/bots/feed?limit=50"},
    {"method": "GET", "path": "/api/bots/performance", "purpose": "Bot performance leaderboard (simulated order sizing, honest provenance).", "request_body": "-", "response_shape": "{ records[], generated_at }", "mutates_state": "no", "example": "/api/bots/performance"},
    {"method": "GET", "path": "/api/bots/{bot_id}", "purpose": "Single bot record plus KAOS per-venue lane status.", "request_body": "-", "response_shape": "BotRecord", "mutates_state": "no", "example": "/api/bots/<bot_id>"},
    {"method": "PUT", "path": "/api/bots/{bot_id}", "purpose": "Update a bot (runtime fields stripped; live mode needs trade perm + label confirmation).", "request_body": "BotRecord fields", "response_shape": "BotRecord", "mutates_state": "yes", "example": "/api/bots/<bot_id>"},
    {"method": "DELETE", "path": "/api/bots/{bot_id}", "purpose": "Delete a bot (disables its runner task first).", "request_body": "-", "response_shape": "{ ok }", "mutates_state": "yes", "example": "/api/bots/<bot_id>"},
    {"method": "POST", "path": "/api/bots/{bot_id}/enable", "purpose": "Enable a bot after broker/credential and live-label checks.", "request_body": "{ confirm_account_label? }", "response_shape": "BotRecord", "mutates_state": "yes", "example": "/api/bots/<bot_id>/enable"},
    {"method": "POST", "path": "/api/bots/{bot_id}/disable", "purpose": "Disable a running bot (cancels its task).", "request_body": "-", "response_shape": "BotRecord", "mutates_state": "yes", "example": "/api/bots/<bot_id>/disable"},
    {"method": "GET", "path": "/api/bots/{bot_id}/performance", "purpose": "Per-bot performance detail with trades and a simulated equity curve.", "request_body": "-", "response_shape": "{ metrics, trades[], equity_curve[], starting_equity }", "mutates_state": "no", "example": "/api/bots/<bot_id>/performance"},
    {"method": "GET", "path": "/api/bots/{bot_id}/signals", "purpose": "Per-bot signal log (FIFO-capped) plus last processed event.", "request_body": "-", "response_shape": "{ bot_id, signals[], last_processed_event }", "mutates_state": "no", "example": "/api/bots/<bot_id>/signals"},
    # ── exchange / credentials ──
    {"method": "GET", "path": "/api/exchange/catalog", "purpose": "Exchange catalog: supported venues and their required secret fields.", "request_body": "-", "response_shape": "ExchangeEntry[]", "mutates_state": "no", "example": "/api/exchange/catalog"},
    {"method": "GET", "path": "/api/exchange/credentials", "purpose": "List stored exchange credentials (secrets are never returned).", "request_body": "-", "response_shape": "{ records[] }", "mutates_state": "no", "example": "/api/exchange/credentials"},
    {"method": "POST", "path": "/api/exchange/credentials", "purpose": "Store a credential after a live auth test (skippable).", "request_body": "{ exchange_id, account_label, secrets, permissions?, skip_test? }", "response_shape": "CredentialRecord", "mutates_state": "yes", "example": "/api/exchange/credentials"},
    {"method": "GET", "path": "/api/exchange/credentials/{credential_id}/dependents", "purpose": "Bots referencing a credential (delete-confirmation warning).", "request_body": "-", "response_shape": "{ credential_id, bot_count, bot_ids[], bots[] }", "mutates_state": "no", "example": "/api/exchange/credentials/<id>/dependents"},
    {"method": "DELETE", "path": "/api/exchange/credentials/{credential_id}", "purpose": "Delete a credential; force=true cascade-disables referencing bots first.", "request_body": "-", "response_shape": "{ ok, cascade[], bots_affected }", "mutates_state": "yes", "example": "/api/exchange/credentials/<id>?force=true"},
    {"method": "PATCH", "path": "/api/exchange/credentials/{credential_id}", "purpose": "Update credential permissions (trade escalation needs label confirmation).", "request_body": "{ permissions?, confirm_account_label? }", "response_shape": "CredentialRecord", "mutates_state": "yes", "example": "/api/exchange/credentials/<id>"},
    {"method": "POST", "path": "/api/exchange/credentials/{credential_id}/test", "purpose": "Live auth test against the venue; stamps last_verified only on success.", "request_body": "-", "response_shape": "{ ok, account?, last_verified?, error? }", "mutates_state": "no", "example": "/api/exchange/credentials/<id>/test"},
    # ── indicators ──
    {"method": "GET", "path": "/api/indicators/catalog", "purpose": "Indicator catalog: ids, parameters and defaults.", "request_body": "-", "response_shape": "IndicatorEntry[]", "mutates_state": "no", "example": "/api/indicators/catalog"},
    {"method": "GET", "path": "/api/indicators/{indicator_id}", "purpose": "Detail for one indicator catalog id.", "request_body": "-", "response_shape": "IndicatorEntry", "mutates_state": "no", "example": "/api/indicators/rsi"},
    # ── integrations ──
    {"method": "GET", "path": "/api/integrations/github/search", "purpose": "GitHub code search; degrades honestly when anonymous access is blocked.", "request_body": "-", "response_shape": "{ q, language, hits[], metadata }", "mutates_state": "no", "example": "/api/integrations/github/search?q=showme"},
    {"method": "POST", "path": "/api/integrations/hf/classify", "purpose": "Classifier inference for ad-hoc text.", "request_body": "{ text }", "response_shape": "{ label, score, ... }", "mutates_state": "no", "example": "/api/integrations/hf/classify"},
    {"method": "POST", "path": "/api/integrations/hf/explain", "purpose": "Plain-language explanation for a strategy id or raw spec.", "request_body": "{ strategy_id | spec }", "response_shape": "{ explanation }", "mutates_state": "no", "example": "/api/integrations/hf/explain"},
    # ── manifest ──
    {"method": "GET", "path": "/api/manifest", "purpose": "List every registered FunctionManifest seed.", "request_body": "-", "response_shape": "FunctionManifest[]", "mutates_state": "no", "example": "/api/manifest"},
    {"method": "GET", "path": "/api/manifest/{code}", "purpose": "Full manifest for one function code.", "request_body": "-", "response_shape": "FunctionManifest", "mutates_state": "no", "example": "/api/manifest/DAPI"},
    # ── MIS progress ──
    {"method": "GET", "path": "/api/mis/scan/progress", "purpose": "Pollable live progress for an in-flight MIS scan (idle/running/done/error).", "request_body": "-", "response_shape": "{ status, ... }", "mutates_state": "no", "example": "/api/mis/scan/progress"},
    # ── portfolio ──
    {"method": "GET", "path": "/api/portfolio/aggregate", "purpose": "Aggregate positions/orders across registered broker credentials.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/portfolio/aggregate"},
    {"method": "POST", "path": "/api/portfolio/positions", "purpose": "Add a manual position to the local portfolio book.", "request_body": "{ symbol, quantity, avg_cost, account?, notes? }", "response_shape": "{ ok, position, positions_count }", "mutates_state": "yes", "example": "/api/portfolio/positions"},
    # ── templates ──
    {"method": "GET", "path": "/api/templates", "purpose": "List workflow templates from the bundled catalog.", "request_body": "-", "response_shape": "{ templates[] }", "mutates_state": "no", "example": "/api/templates"},
    {"method": "GET", "path": "/api/templates/{template_id}", "purpose": "Detail for one workflow template.", "request_body": "-", "response_shape": "TemplateDetail", "mutates_state": "no", "example": "/api/templates/kaos-multibot"},
    {"method": "POST", "path": "/api/templates/{template_id}/instantiate", "purpose": "Instantiate a template into a persisted strategy spec.", "request_body": "{ symbol_override?, params? }", "response_shape": "{ strategy_id, spec }", "mutates_state": "yes", "example": "/api/templates/kaos-multibot/instantiate"},
    # ── strategies ──
    {"method": "GET", "path": "/api/strategies", "purpose": "List stored strategy specs.", "request_body": "-", "response_shape": "{ records[] }", "mutates_state": "no", "example": "/api/strategies"},
    {"method": "POST", "path": "/api/strategies", "purpose": "Create a strategy spec (indicator-catalog validated).", "request_body": "StrategySpec", "response_shape": "StrategySpec", "mutates_state": "yes", "example": "/api/strategies"},
    {"method": "GET", "path": "/api/strategies/{strategy_id}", "purpose": "Single strategy spec.", "request_body": "-", "response_shape": "StrategySpec", "mutates_state": "no", "example": "/api/strategies/<id>"},
    {"method": "PUT", "path": "/api/strategies/{strategy_id}", "purpose": "Update a strategy spec.", "request_body": "StrategySpec", "response_shape": "StrategySpec", "mutates_state": "yes", "example": "/api/strategies/<id>"},
    {"method": "DELETE", "path": "/api/strategies/{strategy_id}", "purpose": "Delete a strategy; force=true cascade-disables dependent bots first.", "request_body": "-", "response_shape": "{ ok, cascade[], bots_affected }", "mutates_state": "yes", "example": "/api/strategies/<id>?force=true"},
    {"method": "POST", "path": "/api/strategies/{strategy_id}/backtest", "purpose": "Run a stored strategy on real OHLCV from the bars provider: equity, drawdown, trades, metrics and a random-signal null baseline.", "request_body": "{ symbol?, interval?, ... }", "response_shape": "{ status, equity[], drawdown[], trades[], metrics, null_baseline, source }", "mutates_state": "no", "example": "/api/strategies/<id>/backtest"},
    {"method": "GET", "path": "/api/strategies/{strategy_id}/dependents", "purpose": "Bots referencing a strategy (cascade-delete warning).", "request_body": "-", "response_shape": "{ strategy_id, bot_count, bot_ids[], bots[] }", "mutates_state": "no", "example": "/api/strategies/<id>/dependents"},
    {"method": "POST", "path": "/api/strategies/{strategy_id}/preview", "purpose": "Run evaluate() on real bars from the bars provider; an explicit no-data state names the provider when none are available (no synthetic series).", "request_body": "{ symbol?, timeframe?, limit? }", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/strategies/<id>/preview"},
    {"method": "GET/POST", "path": "/api/agents/studio/agents", "purpose": "List saved agents, or create one (name, model, allowed functions, prompt).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/agents"},
    {"method": "POST", "path": "/api/agents/studio/agents/import", "purpose": "Import agents from an exported JSON bundle.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/agents/import"},
    {"method": "PUT/DELETE", "path": "/api/agents/studio/agents/{agent_id}", "purpose": "Update or delete one saved agent.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/agents/<agent_id>"},
    {"method": "GET", "path": "/api/agents/studio/agents/{agent_id}/export", "purpose": "Export one agent as a JSON bundle.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/agents/studio/agents/<agent_id>/export"},
    {"method": "POST", "path": "/api/agents/studio/agents/{agent_id}/test", "purpose": "Run the agent's allowed functions and return the trace.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/agents/<agent_id>/test"},
    {"method": "GET/POST", "path": "/api/agents/studio/memory", "purpose": "List agent memory entries, or add one.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/memory"},
    {"method": "POST", "path": "/api/agents/studio/memory/clear", "purpose": "Clear agent memory (all entries or one agent's).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/memory/clear"},
    {"method": "PATCH/DELETE", "path": "/api/agents/studio/memory/{entry_id}", "purpose": "Enable/disable or delete one memory entry.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/memory/<entry_id>"},
    {"method": "GET/POST", "path": "/api/agents/studio/schedules", "purpose": "List agent schedules, or create one (agent, cadence).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/schedules"},
    {"method": "PATCH/DELETE", "path": "/api/agents/studio/schedules/{schedule_id}", "purpose": "Pause/resume or delete one agent schedule.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/schedules/<schedule_id>"},
    {"method": "GET/POST", "path": "/api/agents/studio/schedules/{schedule_id}/runs", "purpose": "List a schedule's past runs, or store the outcome of one run.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/schedules/<schedule_id>/runs"},
    {"method": "GET/POST", "path": "/api/ask/sessions", "purpose": "List Ask chat sessions, or create one.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/sessions"},
    {"method": "GET/PATCH/DELETE", "path": "/api/ask/sessions/{session_id}", "purpose": "Read, rename or delete one Ask chat session.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/sessions/<session_id>"},
    {"method": "GET", "path": "/api/ask/sessions/{session_id}/export", "purpose": "Export one Ask chat session (Markdown or JSON).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/ask/sessions/<session_id>/export"},
    {"method": "POST", "path": "/api/ask/stream", "purpose": "Stream an Ask answer (server-sent events) with the function calls it made.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/stream"},
    {"method": "GET", "path": "/api/keys", "purpose": "List configured provider API keys (masked; never the secret).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/keys"},
    {"method": "PUT/DELETE", "path": "/api/keys/{provider_id}", "purpose": "Store or delete one provider API key in the credential store.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/keys/<provider_id>"},
    {"method": "POST", "path": "/api/keys/{provider_id}/test", "purpose": "Test one provider API key against the provider.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/keys/<provider_id>/test"},
    {"method": "GET/PUT", "path": "/api/llm/config", "purpose": "Read or update the LLM provider, model and generation settings.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/llm/config"},
    {"method": "GET", "path": "/api/llm/models", "purpose": "List models the configured LLM provider offers.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/llm/models"},
    {"method": "POST", "path": "/api/llm/test", "purpose": "Send a short test prompt to the configured LLM provider.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/llm/test"},
    {"method": "POST", "path": "/api/mcp/call", "purpose": "Call one tool on a running external MCP server.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/call"},
    {"method": "GET/PUT", "path": "/api/mcp/export", "purpose": "Read or set which showMe function categories are exported to MCP clients.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/export"},
    {"method": "GET", "path": "/api/mcp/export/config", "purpose": "Client config snippet for connecting an MCP client to showMe.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/mcp/export/config"},
    {"method": "POST", "path": "/api/mcp/export/http", "purpose": "MCP JSON-RPC endpoint (streamable HTTP) serving the exported showMe functions.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/export/http"},
    {"method": "GET", "path": "/api/mcp/results/{result_id}", "purpose": "Read a stored large MCP tool result by id.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/mcp/results/<result_id>"},
    {"method": "GET/POST", "path": "/api/mcp/servers", "purpose": "List registered external MCP servers with status, or register one.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/servers"},
    {"method": "GET/PUT/DELETE", "path": "/api/mcp/servers/{sid}", "purpose": "Read, update or remove one registered MCP server.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/servers/<sid>"},
    {"method": "GET", "path": "/api/mcp/servers/{sid}/logs", "purpose": "Recent stderr/log lines of one MCP server.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/mcp/servers/<sid>/logs"},
    {"method": "POST", "path": "/api/mcp/servers/{sid}/restart", "purpose": "Restart one MCP server process.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/servers/<sid>/restart"},
    {"method": "POST", "path": "/api/mcp/servers/{sid}/start", "purpose": "Start one MCP server process.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/servers/<sid>/start"},
    {"method": "POST", "path": "/api/mcp/servers/{sid}/stop", "purpose": "Stop one MCP server process.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/servers/<sid>/stop"},
    {"method": "GET", "path": "/api/mcp/tools", "purpose": "List tools exposed by running MCP servers (with enabled flags).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/mcp/tools"},
    {"method": "POST", "path": "/api/mcp/tools/{sid}/bulk", "purpose": "Enable or disable many tools of one MCP server at once.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/tools/<sid>/bulk"},
    {"method": "PUT", "path": "/api/mcp/tools/{sid}/{tool_name}", "purpose": "Enable or disable one MCP tool.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/tools/<sid>/<tool_name>"},
    {"method": "GET", "path": "/api/trading/events", "purpose": "Trading-safety event log (risk rejections, queue decisions, kill switch).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/trading/events"},
    {"method": "POST", "path": "/api/trading/kill-switch", "purpose": "Kill switch: cancel working orders, optionally flatten live positions and stop bots; needs KILL plus each account label.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/trading/kill-switch"},
    {"method": "GET", "path": "/api/trading/latency", "purpose": "Per-order broker round-trip latency (risk check, sent, acknowledged).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/trading/latency"},
    {"method": "GET", "path": "/api/trading/queue", "purpose": "Approval queue of bot, agent and workflow orders (pending and recent).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/trading/queue"},
    {"method": "POST", "path": "/api/trading/queue/{item_id}/approve", "purpose": "Approve one queued order (re-types the account label, re-checks limits, then submits).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/trading/queue/<item_id>/approve"},
    {"method": "POST", "path": "/api/trading/queue/{item_id}/reject", "purpose": "Reject one queued order with a reason.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/trading/queue/<item_id>/reject"},
    {"method": "GET/PUT", "path": "/api/trading/risk-limits", "purpose": "Read or update pre-trade risk limits (null field = limit off).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/trading/risk-limits"},
    {"method": "GET/POST", "path": "/api/news/bookmarks", "purpose": "List saved news bookmarks (reading list), or save one.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/bookmarks"},
    {"method": "DELETE", "path": "/api/news/bookmarks/{article_id}", "purpose": "Remove one saved news bookmark.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/bookmarks/<article_id>"},
    {"method": "GET/PUT", "path": "/api/sheet/workspace", "purpose": "Read or save the autosaved spreadsheet workspace (sheets, cells, formulas) in the app data folder.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/sheet/workspace"},
    {"method": "POST", "path": "/api/sheet/xlsx/export", "purpose": "Export spreadsheet sheets to an .xlsx file (values and formulas).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/sheet/xlsx/export"},
    {"method": "POST", "path": "/api/sheet/xlsx/import", "purpose": "Import an .xlsx file into spreadsheet sheets (size and cell caps apply).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/sheet/xlsx/import"},
    {"method": "POST", "path": "/api/broker/order-preview", "purpose": "Read-only equity order preview: product types, lot size, margin.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/broker/order-preview"},
    {"method": "POST", "path": "/api/ai/guard", "purpose": "Check a prompt or tool input against the prompt-injection guardrails (flags and reasons; nothing is sent to an LLM).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ai/guard"},
    {"method": "POST", "path": "/api/ai/optimize-prompt", "purpose": "Rewrite a prompt for clarity with the configured LLM (needs an LLM key; returns the original with a reason otherwise).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ai/optimize-prompt"},
    {"method": "GET", "path": "/api/ask/gate", "purpose": "Backend category gate verdict for plan steps: one decision per requested code.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/ask/gate"},
    {"method": "DELETE", "path": "/api/ask/sessions/{session_id}/turns", "purpose": "Remove every stored turn so Clear in the pane matches the saved conversation.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/sessions/<session_id>/turns"},
    {"method": "DELETE", "path": "/api/ask/sessions/{session_id}/turns/last", "purpose": "Drop the newest stored question/answer pair (Regenerate replaces it instead of appending).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/sessions/<session_id>/turns/last"},
    {"method": "POST", "path": "/api/news/analyze", "purpose": "Analyse one story with the configured LLM (summary, entities, market relevance); returns a not-configured state without an LLM key.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/analyze"},
    {"method": "POST", "path": "/api/news/translate", "purpose": "Translate one story's headline and summary with the configured LLM; returns a not-configured state without an LLM key.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/translate"},
    {"method": "GET", "path": "/api/alerts/fires", "purpose": "Recent alert fires from the background evaluator (rule, value, time) for the notification centre.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/alerts/fires"},
    {"method": "GET/PUT", "path": "/api/logging/settings", "purpose": "Read or set log level and retention for the app log files.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/logging/settings"},
    {"method": "POST", "path": "/api/storage/clear", "purpose": "Clear one storage category (caches or rotated logs only; user data is never removed).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/storage/clear"},
    {"method": "POST", "path": "/api/storage/sql", "purpose": "Run one read-only SELECT on a listed local SQLite database (time and row capped; secret stores are never listed).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/storage/sql"},
    {"method": "GET", "path": "/api/storage/usage", "purpose": "Disk usage of the app data folder by category, with the local databases the SQL console may read.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/storage/usage"},
    {"method": "GET/POST", "path": "/api/agents/studio/teams", "purpose": "List saved agent teams (with whether a model provider is configured), or create one.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/teams"},
    {"method": "POST", "path": "/api/agents/studio/teams/import", "purpose": "Import agent teams from an exported JSON bundle.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/teams/import"},
    {"method": "PUT/DELETE", "path": "/api/agents/studio/teams/{team_id}", "purpose": "Update or delete one agent team.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/teams/<team_id>"},
    {"method": "GET", "path": "/api/agents/studio/teams/{team_id}/export", "purpose": "Export one agent team as a JSON bundle.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/agents/studio/teams/<team_id>/export"},
    {"method": "POST", "path": "/api/agents/studio/teams/{team_id}/run", "purpose": "Run a team in its mode (parallel members, or a leader that delegates and synthesises).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/teams/<team_id>/run"},
    {"method": "POST", "path": "/api/mcp/jobs", "purpose": "Queue a gated MCP tool call as a background job.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/mcp/jobs"},
    {"method": "GET", "path": "/api/mcp/jobs/{job_id}", "purpose": "Read the status and result of one queued MCP tool job.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/mcp/jobs/<job_id>"},
    {"method": "GET", "path": "/api/agents/studio/portfolios", "purpose": "Portfolios a workflow can run against (the local book today).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/agents/studio/portfolios"},
    {"method": "GET/POST", "path": "/api/agents/studio/workflows", "purpose": "List saved portfolio workflow templates, or save a new one (text with {SYMBOL}/{PORTFOLIO} placeholders).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/workflows"},
    {"method": "PUT/DELETE", "path": "/api/agents/studio/workflows/{workflow_id}", "purpose": "Edit or delete one saved workflow template.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/workflows/<workflow_id>"},
    {"method": "POST", "path": "/api/agents/studio/workflows/{workflow_id}/run", "purpose": "Run a saved workflow once per holding of a portfolio and return the comparison table.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/agents/studio/workflows/<workflow_id>/run"},
    {"method": "PUT", "path": "/api/alerts/monitors", "purpose": "Replace the pane-owned monitor rules with the list the ALRT pane sends.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/alerts/monitors"},
    {"method": "PUT", "path": "/api/ask/sessions/{session_id}/turns/{turn_id}/plan", "purpose": "Persist the edited plan steps and run history of a saved answer (survives reload).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/sessions/<session_id>/turns/<turn_id>/plan"},
    {"method": "GET/POST", "path": "/api/ask/tasks", "purpose": "List background ASK tasks with their state, or start one (lite or deep) that keeps running in the server.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/tasks"},
    {"method": "GET/DELETE", "path": "/api/ask/tasks/{task_id}", "purpose": "Read one background ASK task with its progress and result, or delete a finished one.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/tasks/<task_id>"},
    {"method": "POST", "path": "/api/ask/tasks/{task_id}/cancel", "purpose": "Cancel a queued, running or paused background ASK task.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/tasks/<task_id>/cancel"},
    {"method": "POST", "path": "/api/ask/tasks/{task_id}/pause", "purpose": "Pause a running background ASK task between steps.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/tasks/<task_id>/pause"},
    {"method": "POST", "path": "/api/ask/tasks/{task_id}/reply", "purpose": "Answer the question a background ASK task is waiting on, then let it continue.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/tasks/<task_id>/reply"},
    {"method": "POST", "path": "/api/ask/tasks/{task_id}/resume", "purpose": "Resume a paused background ASK task.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ask/tasks/<task_id>/resume"},
    {"method": "GET", "path": "/api/ask/tools/usage", "purpose": "Calls per function code, counted from saved answers' traces only.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/ask/tools/usage"},
    {"method": "GET", "path": "/api/ask/tools/{code}", "purpose": "Parameters, provider chain and read-only status for one function code.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/ask/tools/<code>"},
    {"method": "GET", "path": "/api/osa/straddle-sim", "purpose": "Straddle Sim", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/osa/straddle-sim"},
    {"method": "GET", "path": "/api/pricing-explorer/catalogue", "purpose": "Catalogue", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/pricing-explorer/catalogue"},
    {"method": "GET", "path": "/api/pricing-explorer/fred-rate", "purpose": "Fred Rate", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/pricing-explorer/fred-rate"},
    {"method": "GET", "path": "/api/pricing-explorer/live-spot", "purpose": "Live Spot", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/pricing-explorer/live-spot"},
    {"method": "POST", "path": "/api/pricing-explorer/run", "purpose": "Run", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/pricing-explorer/run"},
    {"method": "GET/PUT", "path": "/api/news/alert-settings", "purpose": "GET: Get Alert Settings PUT: Put Alert Settings", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/alert-settings"},
    {"method": "GET", "path": "/api/news/alerts", "purpose": "News Alerts", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/news/alerts"},
    {"method": "POST", "path": "/api/news/monitors", "purpose": "Create Monitor", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/monitors"},
    {"method": "GET", "path": "/api/news/monitors/state", "purpose": "Monitors State", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/news/monitors/state"},
    {"method": "PATCH/DELETE", "path": "/api/news/monitors/{monitor_id}", "purpose": "PATCH: Update Monitor DELETE: Delete Monitor", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/monitors/<monitor_id>"},
    {"method": "GET/POST", "path": "/api/news/sources", "purpose": "GET: List Sources POST: Add Source", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/sources"},
    {"method": "GET", "path": "/api/news/sources/items", "purpose": "Source Items", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/news/sources/items"},
    {"method": "POST", "path": "/api/news/sources/probe", "purpose": "Probe Source", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/sources/probe"},
    {"method": "PATCH/DELETE", "path": "/api/news/sources/{source_id}", "purpose": "PATCH: Edit Source DELETE: Delete Source", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/sources/<source_id>"},
    {"method": "POST", "path": "/api/news/sources/{source_id}/test", "purpose": "Test Source", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/news/sources/<source_id>/test"},
    {"method": "GET/POST", "path": "/api/ledger/dividends", "purpose": "List dividend rows in the local ledger, or record a received dividend for a held symbol.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ledger/dividends"},
    {"method": "DELETE", "path": "/api/ledger/dividends/{dividend_id}", "purpose": "Delete one recorded dividend row from the local ledger.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ledger/dividends/<dividend_id>"},
    {"method": "GET", "path": "/api/ledger/income", "purpose": "Income from the local ledger: recorded dividends by symbol and period, with totals.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/ledger/income"},
    {"method": "GET", "path": "/api/ledger/paper-gap", "purpose": "Paper-book positions the journal does not fully hold (read-only).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/ledger/paper-gap"},
    {"method": "POST", "path": "/api/ledger/paper-sync", "purpose": "Book every paper-only quantity into the journal at its average cost (explicit action).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ledger/paper-sync"},
    {"method": "GET/POST", "path": "/api/ledger/transactions", "purpose": "List local ledger transactions, or record a buy or sell with quantity, price and date.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ledger/transactions"},
    {"method": "PUT/DELETE", "path": "/api/ledger/transactions/{row_id}", "purpose": "Edit or delete one local ledger transaction.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/ledger/transactions/<row_id>"},
    {"method": "GET/POST", "path": "/api/portfolio/cidx-definitions", "purpose": "List saved custom index definitions, or save a new one (members, weights, base date).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/cidx-definitions"},
    {"method": "GET/PUT/DELETE", "path": "/api/portfolio/cidx-definitions/{definition_id}", "purpose": "Read, edit or delete one saved custom index definition.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/cidx-definitions/<definition_id>"},
    {"method": "GET/POST", "path": "/api/portfolio/named", "purpose": "List named local portfolios, or create one.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/named"},
    {"method": "GET", "path": "/api/portfolio/named/template", "purpose": "CSV template for importing positions into a named portfolio.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/portfolio/named/template"},
    {"method": "GET/PATCH/DELETE", "path": "/api/portfolio/named/{portfolio_id}", "purpose": "Read, rename or delete one named local portfolio.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/named/<portfolio_id>"},
    {"method": "GET", "path": "/api/portfolio/named/{portfolio_id}/export", "purpose": "Export a named portfolio's positions as CSV.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/portfolio/named/<portfolio_id>/export"},
    {"method": "POST", "path": "/api/portfolio/named/{portfolio_id}/import", "purpose": "Commit a previewed CSV import into a named portfolio.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/named/<portfolio_id>/import"},
    {"method": "POST", "path": "/api/portfolio/named/{portfolio_id}/import/preview", "purpose": "Preview a CSV import into a named portfolio: parsed rows, problems and what would change.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/named/<portfolio_id>/import/preview"},
    {"method": "GET/POST", "path": "/api/btfw/schedules", "purpose": "List scheduled walk-forward backtests, or schedule one (strategy, universe, cadence).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/btfw/schedules"},
    {"method": "POST", "path": "/api/btfw/schedules/run-due", "purpose": "Run every scheduled walk-forward backtest whose next run time has passed.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/btfw/schedules/run-due"},
    {"method": "GET/DELETE", "path": "/api/btfw/schedules/{schedule_id}", "purpose": "Read or delete one scheduled walk-forward backtest.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/btfw/schedules/<schedule_id>"},
    {"method": "GET", "path": "/api/btfw/schedules/{schedule_id}/history", "purpose": "Past runs of one scheduled backtest with their metrics and timestamps.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/btfw/schedules/<schedule_id>/history"},
    {"method": "POST", "path": "/api/btfw/schedules/{schedule_id}/run", "purpose": "Run one scheduled walk-forward backtest now.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/btfw/schedules/<schedule_id>/run"},
    {"method": "GET", "path": "/api/btfw/windows/preview", "purpose": "Preview the train and test windows a walk-forward configuration would produce, without running it.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/btfw/windows/preview"},
    {"method": "GET", "path": "/api/trading/kill-switch/preview", "purpose": "What the kill switch would do now: positions to close, bots to stop, queued orders.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/trading/kill-switch/preview"},
    {"method": "GET", "path": "/api/mcp/export/activity", "purpose": "Recent MCP tool calls made by connected agents: tool, caller label, time and outcome (local log).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/mcp/export/activity"},
    {"method": "GET", "path": "/api/fx/rates", "purpose": "Reference FX rates for the display-currency setting, with source and as-of (no conversion is invented when a rate is missing).", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/fx/rates"},
    {"method": "GET", "path": "/api/voice/status", "purpose": "Which speech-to-text engines are available for gained dictation (local first) and what is missing.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/voice/status"},
    {"method": "POST", "path": "/api/voice/transcribe", "purpose": "Transcribe one recorded dictation clip with the local speech engine; the clip is deleted after the call.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/voice/transcribe"},
    {"method": "GET/POST", "path": "/api/osa/strategies", "purpose": "List saved OSA option strategies (legs, strikes, expiries), or save one; kept in the app home.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/osa/strategies"},
    {"method": "DELETE", "path": "/api/osa/strategies/{name}", "purpose": "Delete one saved OSA option strategy.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/osa/strategies/<name>"},
    {"method": "POST", "path": "/api/scanner/rules", "purpose": "Rule scan over a universe: bars per symbol through the keyless providers, STRA indicators and rule semantics, one row per matching symbol.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/scanner/rules"},
    {"method": "GET/POST", "path": "/api/portfolio/named/{portfolio_id}/cash", "purpose": "Cash ledger of a named portfolio (deposits, dividends, interest, withdrawals, fees) with the signed balance per currency, or add one entry; kept in local SQLite.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/named/<portfolio_id>/cash"},
    {"method": "DELETE", "path": "/api/portfolio/named/{portfolio_id}/cash/{entry_id}", "purpose": "Delete one cash ledger entry of a named portfolio and return the updated balances.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/portfolio/named/<portfolio_id>/cash/<entry_id>"},
    {"method": "GET", "path": "/api/broker/product-types", "purpose": "Equity product types this venue places, read from the adapter's own declaration.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/broker/product-types"},
    {"method": "GET/POST", "path": "/api/scanner/watches", "purpose": "Saved scan watches (a rule scan re-run on a schedule) with last and next run and whether the background evaluator runs, or save a new watch.", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/scanner/watches"},
    {"method": "DELETE", "path": "/api/scanner/watches/{watch_id}", "purpose": "Delete one saved scan watch.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/scanner/watches/<watch_id>"},
    {"method": "POST", "path": "/api/scanner/watches/{watch_id}/enabled", "purpose": "Pause or resume one saved scan watch (body: enabled true or false).", "request_body": "{ ... }", "response_shape": "{ ... }", "mutates_state": "yes", "example": "/api/scanner/watches/<watch_id>/enabled"},
    {"method": "GET", "path": "/api/providers", "purpose": "Sources listing of the provider adapter registry: each adapter with its data mode, keyed or keyless state and last successful call. Makes no provider request.", "request_body": "-", "response_shape": "{ ... }", "mutates_state": "no", "example": "/api/providers"},
]


def _resolve_routes(provider: Any) -> list[dict[str, Any]] | None:
    """If a live ``deps.dapi_route_provider`` callable or list is assigned
    (none is in this build), prefer that over the curated table. The provider must yield
    rows in the same shape as ``DAPI_CURATED_ROUTES``."""
    if provider is None:
        return None
    try:
        candidate = provider() if callable(provider) else provider
    except Exception:
        return None
    if isinstance(candidate, list) and all(isinstance(r, dict) for r in candidate):
        return [dict(r) for r in candidate]
    return None


#: Explicit filter keys. The routed ``/api/fn`` merge never injects these,
#: so they are safe for callers that want to narrow the route table.
EXPLICIT_FILTER_KEYS = ("path_filter", "filter")

#: Sentinel the routed ``/api/fn`` layer adds to every merged call
#: (``_agent_runtime._route_function_params``). Direct engine calls do not
#: carry it, so DAPI can tell an explicit invocation from a routed one.
ROUTED_CALL_SENTINEL = "__explicit_symbol"


def _row_matches(row: dict[str, Any], query: str) -> bool:
    """Substring match on path or purpose (the documented filter contract)."""
    return (
        query in str(row.get("path", "")).lower()
        or query in str(row.get("purpose", "")).lower()
    )


def _is_mutating(row: dict[str, Any]) -> bool:
    """True when a route can change local state (``yes`` or ``depends``)."""
    return str(row.get("mutates_state", "")).strip().lower().startswith(("yes", "depends"))


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or "").strip().lower() in {"1", "true", "yes", "y", "on"}


def _explicit_filter(params: dict[str, Any]) -> str:
    """Return the caller-supplied route filter (collision-free keys first)."""
    for key in EXPLICIT_FILTER_KEYS:
        raw = params.get(key)
        if raw is not None and str(raw).strip():
            return str(raw).strip().lower()
    return ""


def _resolve_query(
    params: dict[str, Any],
    endpoints: list[dict[str, Any]],
) -> tuple[str, str | None, list[str]]:
    """Resolve the effective filter without ever silently emptying the table.

    Returns ``(query, ignored_query, warnings)``. ``path_filter``/``filter``
    are always honored. The legacy ``query`` alias is honored unless the call
    was routed AND the value matches no mounted route — that is the generic
    agent default the routing layer injects (a news query), which must not be
    mistaken for user intent.
    """
    query = _explicit_filter(params)
    if query:
        return query, None, []
    legacy = str(params.get("query") or "").strip().lower()
    if not legacy:
        return "", None, []
    if ROUTED_CALL_SENTINEL in params and not any(
        _row_matches(row, legacy) for row in endpoints
    ):
        warning = (
            f"Ignored query filter '{legacy}': the routed /api/fn layer merges "
            "the desk's generic agent defaults (news query) into every call and "
            "this value matches no mounted route. The route manifest is never "
            "silently emptied — pass path_filter=... (or filter=...) for an "
            "explicit route filter."
        )
        return "", legacy, [warning]
    return legacy, None, []


@FunctionRegistry.register
class DAPIFunction(BaseFunction):
    code = "DAPI"
    name = "ShowMe Data API"
    category = "api"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        live = _resolve_routes(getattr(self.deps, "dapi_route_provider", None))
        endpoints = live if live is not None else [dict(row) for row in DAPI_CURATED_ROUTES]
        source_mode = "live_router_introspection" if live is not None else "curated_manifest"
        query, ignored_filter, warnings = _resolve_query(params, endpoints)
        rows = [row for row in endpoints if not query or _row_matches(row, query)]
        if _truthy(params.get("mutates_only")):
            rows = [row for row in rows if _is_mutating(row)]
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "rows": rows,
                "summary": {
                    # The engine does not know the port the sidecar bound, so no
                    # base URL is invented here; the pane resolves the real one
                    # from its sidecar connection.
                    "base_url": None,
                    "base_url_note": "Base URL is resolved by the client from its sidecar connection.",
                    "endpoints": len(rows),
                    "total_routes": len(endpoints),
                    # F9 [L]: the pane's "mutating" filter also counts
                    # "depends ..." rows, so the summary must agree with the
                    # filter it labels (yes + depends), not just "yes".
                    "state_changing": sum(1 for row in rows if _is_mutating(row)),
                    "filter": query or "all",
                    # Routed-call honesty: when the generic agent-default
                    # query was ignored, surface exactly which value was
                    # dropped (never a silent zero-row response).
                    "ignored_filter": ignored_filter,
                    "source_mode": source_mode,
                },
                "methodology": (
                    "DAPI surfaces the ShowMe sidecar's REST manifest. If a live route-introspection "
                    "callable is assigned to deps.dapi_route_provider, DAPI returns the actual FastAPI "
                    "router table; in this build nothing assigns it, so source_mode stays "
                    "curated_manifest. Otherwise DAPI uses the curated manifest in "
                    "showme/engine/functions/api/dapi.py::DAPI_CURATED_ROUTES — kept aligned with "
                    "backend/showme/server_routes/*.py and audited by tests/test_dapi.py. "
                    "Filtering: pass path_filter=... (or filter=...) to narrow by substring on "
                    "path/purpose; legacy query=... is honored for direct calls and for routed "
                    "calls only when it matches a route — the /api/fn routing layer injects a "
                    "generic news query into every call, and an ignored injected value is reported "
                    "in warnings + summary.ignored_filter instead of silently emptying the table. "
                    "Auth: X-ShowMe-Token (or Authorization: Bearer ...) gates /api/* when "
                    "SHOWME_AUTH_TOKEN is set; /api/health and the sidecar info endpoints stay open."
                ),
                "field_dictionary": {
                    "method": "HTTP verb; slash-joined when a single path accepts multiple verbs.",
                    "path": "Mounted sidecar route.",
                    "purpose": "User-facing action exposed by the route.",
                    "request_body": "JSON body shape when required.",
                    "response_shape": "High-level response contract.",
                    "mutates_state": "Whether the endpoint can change local portfolio/broker state.",
                    "source_mode": "curated_manifest vs live_router_introspection.",
                    "summary.ignored_filter": (
                        "Routed agent-default query dropped because it matched no route "
                        "(null when no filter was ignored)."
                    ),
                },
            },
            warnings=warnings,
            sources=["showme_fastapi_routes_live" if live is not None else "showme_fastapi_routes_curated"],
        )
