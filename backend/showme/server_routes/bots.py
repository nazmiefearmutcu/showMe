"""Routes: /api/bots/* — CRUD + enable/disable + signals."""
from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query

from . import AppDeps

LOG = logging.getLogger("showme.server_routes.bots")


# Faz 2 / M-1 — explicit allowlist; "yolo" etc. are now rejected with a
# 400 instead of being silently coerced to "shadow" on create.
_VALID_MODES = ("shadow", "live")

# KAOS multibot (2026-09-09): engine-kind allowlist + venue vocabularies.
# Records persisted before the ``engine`` field carry no key and default to
# "spec" at the model layer (zero regression); unknown engine ids are
# rejected here with a 400.
_VALID_ENGINES = ("kaos", "spec")
_VALID_VENUE_MARKETS = ("crypto-futures", "us-equities")
_VALID_RISK_PROFILES = ("crypto", "equity")


# C-API-3 / FIX_CONTRACT.md C8 — PUT /api/bots/{id} MUST NOT accept these
# fields from the request body. They're either server-controlled runtime
# state (signal_log, last_processed_event, closed_trades_log) or audit
# metadata (created_at/updated_at) or have a dedicated route (/enable,
# /disable). Stripped BEFORE pydantic validation runs.
_PUT_STRIPPED_FIELDS = (
    "signal_log",
    "last_processed_event",
    "closed_trades_log",
    "created_at",
    "updated_at",
    "enabled",
    "risk_halt_date",
    "halt_reason",
)


def _carry_stored_risk_state(payload: dict[str, Any], existing: Any) -> None:
    """Keep server-owned risk state on a PUT.

    ``risk_halt_date`` is never client-settable. The per-bot caps keep the
    stored value when the body omits them (so an edit from a pane that predates
    the caps cannot silently remove one); an explicit ``null`` clears a cap.
    """
    payload["risk_halt_date"] = existing.risk_halt_date
    payload["halt_reason"] = getattr(existing, "halt_reason", None)
    for cap in ("max_daily_loss", "max_order_value"):
        if cap not in payload:
            payload[cap] = getattr(existing, cap)


def _broker_registered(exchange_id: str, credential_id: str) -> bool:
    """Return True iff a broker is registered under ``exchange:cred``.

    H-API-1 (BOT_AUDIT_REPORT.md): /enable used to consult only the
    credential-store; an enable could succeed without a corresponding
    broker registration, leaving the bot to fire "broker unavailable"
    skipped signals forever. We now require the factory entry too.
    """
    try:
        from showme.brokers import factory as factory_mod
        name = f"{exchange_id}:{credential_id}"
        return name in factory_mod._REGISTRY
    except Exception as exc:  # noqa: BLE001
        LOG.debug("broker registry lookup failed for %s:%s — %s",
                  exchange_id, credential_id, exc)
        return False


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    def _store():
        from showme.bots.store import BotStore
        return BotStore.fresh()

    def _runner():
        from showme.bots.lifespan import get_runner
        return get_runner()

    def _credential_perm(credential_id: str) -> tuple[bool, str]:
        """Returns (has_trade_perm, account_label) — used by live-mode gates."""
        try:
            from showme.brokers import CredentialStore
            store = CredentialStore.fresh()
            rec, _ = store.get(credential_id)
            return ("trade" in rec.permissions, rec.account_label)
        except Exception as exc:  # noqa: BLE001
            LOG.debug("credential perm lookup failed for %s: %s", credential_id, exc)
            return (False, "")

    def _credential_exists(credential_id: str) -> bool:
        """Truthy if credential_id resolves in the vault. Used by S5 FK check."""
        try:
            from showme.brokers import CredentialStore, UnknownCredential
            store = CredentialStore.fresh()
            store.get(credential_id)
            return True
        except UnknownCredential:
            return False
        except Exception as exc:  # noqa: BLE001
            # CredentialError (e.g. secrets missing) still means the
            # record is in the index — that's a server problem, not a
            # 'foreign key' problem. Treat as "exists" so callers can
            # surface the underlying broker error instead of a 400.
            LOG.debug("credential lookup non-fatal for %s: %s", credential_id, exc)
            return True

    def _exchange_in_catalog(exchange_id: str) -> bool:
        """Truthy if exchange_id is in the broker catalog (used by S5)."""
        try:
            from showme.brokers import factory as factory_mod
            factory_mod._ensure_catalog()
            factory_mod._CATALOG.by_id(exchange_id)
            return True
        except KeyError:
            return False
        except Exception as exc:  # noqa: BLE001
            LOG.debug("catalog lookup failed for %s: %s", exchange_id, exc)
            return False

    def _validate_fks(payload: dict[str, Any]) -> None:
        """Faz 2 / S5 — make POST/PUT /api/bots reject non-existent
        strategy_id / credential_id / exchange_id with a 400 instead of
        persisting permanently-broken records."""
        from showme.strategies.store import StrategyStore, UnknownStrategy
        sid = payload.get("strategy_id")
        if not isinstance(sid, str) or not sid:
            raise HTTPException(400, detail="strategy_id is required")
        try:
            StrategyStore.fresh().get(sid)
        except UnknownStrategy:
            raise HTTPException(400, detail="strategy_id not found")
        except ValueError:
            # _validate_id rejected the shape
            raise HTTPException(400, detail="strategy_id not found")

        cid = payload.get("credential_id")
        if not isinstance(cid, str) or not cid:
            raise HTTPException(400, detail="credential_id is required")
        if not _credential_exists(cid):
            raise HTTPException(400, detail="credential_id not found")

        eid = payload.get("exchange_id")
        if not isinstance(eid, str) or not eid:
            raise HTTPException(400, detail="exchange_id is required")
        if not _exchange_in_catalog(eid):
            raise HTTPException(400, detail="exchange_id not in catalog")

    def _validate_engine_and_venues(payload: dict[str, Any]) -> None:
        """KAOS multibot (2026-09-09): engine + venues validation.

        * ``engine`` must be a known engine id (or absent → model default
          "spec").
        * Each venue must be a well-formed object whose ``exchange_id`` is
          a known factory/catalog exchange and whose ``market`` /
          ``risk_profile`` use the frozen vocabulary, with a non-empty
          unique symbol list and unique venue ids.
        * A kaos bot must carry at least one venue.
        """
        engine = payload.get("engine")
        if engine is None:
            return
        if engine not in _VALID_ENGINES:
            raise HTTPException(
                400,
                detail=f"invalid engine {engine!r}; must be one of {_VALID_ENGINES}",
            )
        venues = payload.get("venues")
        if venues is None:
            payload["venues"] = []
            venues = []
        if not isinstance(venues, list):
            raise HTTPException(400, detail="venues must be a list")
        seen_ids: set[str] = set()
        for v in venues:
            if not isinstance(v, dict):
                raise HTTPException(400, detail="each venue must be an object")
            vid = v.get("id")
            eid = v.get("exchange_id")
            market = v.get("market")
            symbols = v.get("symbols")
            profile = v.get("risk_profile")
            if not isinstance(vid, str) or not vid.strip():
                raise HTTPException(400, detail="venue.id is required")
            if vid in seen_ids:
                raise HTTPException(400, detail=f"duplicate venue id: {vid}")
            seen_ids.add(vid)
            if not isinstance(eid, str) or not eid.strip():
                raise HTTPException(400, detail=f"venue {vid}: exchange_id is required")
            if not _exchange_in_catalog(eid):
                raise HTTPException(
                    400,
                    detail=f"venue {vid}: exchange_id {eid!r} not in catalog",
                )
            if market not in _VALID_VENUE_MARKETS:
                raise HTTPException(
                    400,
                    detail=(
                        f"venue {vid}: market {market!r} must be one of "
                        f"{_VALID_VENUE_MARKETS}"
                    ),
                )
            if profile is None:
                profile = "equity" if market == "us-equities" else "crypto"
            if profile not in _VALID_RISK_PROFILES:
                raise HTTPException(
                    400,
                    detail=(
                        f"venue {vid}: risk_profile {profile!r} must be one of "
                        f"{_VALID_RISK_PROFILES}"
                    ),
                )
            expected = "equity" if market == "us-equities" else "crypto"
            if profile != expected:
                raise HTTPException(
                    400,
                    detail=(
                        f"venue {vid}: risk_profile {profile!r} does not match "
                        f"market {market!r} (expected {expected!r})"
                    ),
                )
            if (not isinstance(symbols, list) or not symbols
                    or not all(isinstance(s, str) and s.strip() for s in symbols)):
                raise HTTPException(
                    400,
                    detail=(
                        f"venue {vid}: symbols must be a non-empty list of "
                        "non-empty strings"
                    ),
                )
        if engine == "kaos" and not venues:
            raise HTTPException(
                400, detail="engine='kaos' requires at least one venue",
            )

    def _credential_is_alpaca(credential_id: str) -> bool:
        """True iff the vault credential was created for the Alpaca exchange.

        Used by the equities live gate: a NASDAQ venue may only go live
        when a REAL alpaca credential (not a crypto key) is attached.
        """
        try:
            from showme.brokers import CredentialStore
            rec, _ = CredentialStore.fresh().get(credential_id)
            return rec.exchange_id == "alpaca"
        except Exception as exc:  # noqa: BLE001
            LOG.debug("alpaca credential lookup failed for %s: %s",
                      credential_id, exc)
            return False

    def _enforce_equities_live_gate(payload: dict[str, Any], default_mode: str) -> None:
        """Equity venues live only with a real Alpaca trade credential.

        The generic live gates (trade perm + confirm_account_label) stay
        untouched; this adds the venue-specific honesty rule: a bot with a
        ``us-equities`` venue may only run ``mode="live"`` when the request
        explicitly asks for live AND the attached credential is a real
        Alpaca credential with trade permission. Otherwise → 400 (the
        client keeps the shadow default).
        """
        mode = payload.get("mode", default_mode)
        if mode != "live":
            return
        venues = payload.get("venues") or []
        has_equities = any(
            isinstance(v, dict) and v.get("market") == "us-equities"
            for v in venues
        )
        if not has_equities:
            return
        cid = payload.get("credential_id")
        has_trade, _label = _credential_perm(cid if isinstance(cid, str) else "")
        if not (has_trade and cid and _credential_is_alpaca(cid)):
            raise HTTPException(
                400,
                detail=(
                    "live mode with a us-equities venue requires a real "
                    "Alpaca credential with 'trade' permission; the venue "
                    "stays shadow otherwise"
                ),
            )

    @router.get("/api/bots")
    async def list_bots() -> dict[str, Any]:
        """List bots with per-bot supervision health fields.

        H-SUP-2 (BOT_AUDIT_REPORT.md): the supervisor UI used to derive
        "Sinyaller" from the feed window which capped the count; this
        endpoint now reports the real per-bot length so the table can
        show an accurate per-row tally.

        Supervision health (terminal-grade pass): each record also carries

        * ``is_running``    — whether the runner's asyncio task is alive.
          ``runner.is_running`` is CHEAP (it only checks ``task.done()``;
          no network, no broker round-trip), so it's safe on the poll
          endpoint. An ``enabled`` bot with ``is_running == False`` is
          STUCK (task crashed / never spawned).
        * ``last_event_at`` — timestamp of the most recent signal_log
          entry (its ``timestamp`` field — wall-clock when the entry was
          minted; always present via the model default_factory). Falls
          back to ``bar_close_time`` / ``bar_time`` then
          ``last_processed_event.timestamp``. ``None`` when the bot has
          never produced a signal. Used by the UI for last-tick
          freshness.
        * ``last_action``   — the ``action`` ("placed"/"shadow"/"skipped")
          of that same most-recent entry. Lets the UI flag a DEGRADED bot
          whose latest tick did nothing (broker / permission issue).

        NOTE: no broker / credential / network call is made here. The
        per-bot loop only touches the already-loaded ``rec`` and the
        cheap ``runner.is_running`` task check. ``_has_trade_perm`` and
        any live permission re-probe are deliberately NOT called.
        """
        store = _store()
        runner = _runner()
        out: list[dict[str, Any]] = []
        for meta in store.list():
            d = dict(meta.to_dict())
            try:
                rec = store.get(meta.id)
                d["signal_count"] = len(rec.signal_log)
                last = rec.signal_log[-1] if rec.signal_log else None
                if last is not None:
                    d["last_event_at"] = (
                        last.timestamp or last.bar_close_time or last.bar_time or None
                    )
                    d["last_action"] = last.action
                elif rec.last_processed_event is not None:
                    lpe = rec.last_processed_event
                    d["last_event_at"] = (
                        lpe.timestamp or lpe.bar_close_time or lpe.bar_time or None
                    )
                    d["last_action"] = lpe.action
                else:
                    d["last_event_at"] = None
                    d["last_action"] = None
            except Exception as exc:  # noqa: BLE001
                LOG.debug("signal_count lookup failed for %s: %s", meta.id, exc)
                d["signal_count"] = 0
                d["last_event_at"] = None
                d["last_action"] = None
            try:
                # CHEAP: only checks whether the asyncio task is done; no I/O.
                d["is_running"] = runner.is_running(meta.id)
            except Exception as exc:  # noqa: BLE001
                # P2-B — on a transient runner-introspection failure (e.g.
                # sidecar restart) report None ("unknown"), NOT False. False
                # makes the UI paint EVERY enabled bot as STUCK; None falls
                # back to the honest legacy LIVE/SHADOW-by-mode rendering.
                # WARNING (not debug) so operators see the introspection error.
                LOG.warning("is_running lookup failed for %s: %s", meta.id, exc)
                d["is_running"] = None
            out.append(d)
        return {"records": out}

    @router.post("/api/bots")
    async def create_bot(payload: dict[str, Any]) -> dict[str, Any]:
        from showme.bots.record import BotRecord
        if not isinstance(payload, dict):
            raise HTTPException(400, detail="payload must be a JSON object")
        for k in ("id", "created_at", "updated_at", "signal_log", "last_processed_event", "risk_halt_date", "halt_reason"):
            payload.pop(k, None)
        # Faz 2 / M-1 — reject unknown ``mode`` instead of silently
        # coercing to "shadow"; users typing "yolo" should learn about it.
        # The ``enabled`` clamp stays defensive (force off on create).
        mode = payload.get("mode", "shadow")
        if mode not in _VALID_MODES:
            raise HTTPException(
                400, detail=f"invalid mode {mode!r}; must be one of {_VALID_MODES}",
            )
        # Force mode=shadow on create — escalation to live happens via PUT or /enable.
        payload["mode"] = "shadow"
        payload["enabled"] = False
        # Faz 2 / S5 — refuse to persist orphan / fake FKs.
        _validate_fks(payload)
        # KAOS multibot: engine id + venue schema validation (equity venues
        # can never flip live on POST — mode was just forced to shadow).
        _validate_engine_and_venues(payload)
        try:
            rec = BotRecord(**payload)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, detail=f"invalid bot: {str(exc) or type(exc).__name__}")
        try:
            saved = _store().save(rec)
        except ValueError as exc:
            # Defence in depth: BotRecord.id is uuid4().hex which passes
            # the store regex, but if a caller smuggled a weird id past
            # the model we still want a 400.
            raise HTTPException(400, detail=str(exc))
        return saved.model_dump()

    @router.get("/api/bots/feed")
    async def bots_feed(
        # H-API-4 (BOT_AUDIT_REPORT.md): limit=-1 / limit=0 used to silently
        # return an empty list with 200 OK. Pinning ge=1/le=500 makes the
        # invariant match /api/strategies/{id}/preview (already ge=1/le=10000)
        # and returns a 422 with a useful field error instead of silent
        # empty success.
        limit: int = Query(50, ge=1, le=500),
    ) -> dict[str, Any]:
        """Aggregate latest signals across all bots, newest first."""
        from datetime import datetime, timezone
        store = _store()
        all_signals: list[dict[str, Any]] = []
        per_bot_counts: dict[str, int] = {}
        for meta in store.list():
            try:
                rec = store.get(meta.id)
            except Exception:  # noqa: BLE001
                continue
            per_bot_counts[rec.id] = len(rec.signal_log)
            for entry in rec.signal_log:
                d = entry.model_dump()
                d["bot_id"] = rec.id
                # KAOS multibot entries carry per-decision symbol provenance;
                # spec-bot entries fall back to the record's single symbol.
                d["bot_symbol"] = getattr(entry, "symbol", None) or rec.symbol
                d["bot_strategy_id"] = rec.strategy_id
                d["bot_exchange_id"] = rec.exchange_id
                d["bot_mode"] = rec.mode
                all_signals.append(d)
        all_signals.sort(
            key=lambda s: s.get("timestamp") or s.get("bar_time") or "",
            reverse=True,
        )
        return {
            "generated_at": datetime.now(tz=timezone.utc).isoformat(),
            "signals": all_signals[:limit],
            # H-SUP-2 — per-bot real signal counts (not window-truncated).
            "per_bot_signal_count": per_bot_counts,
        }

    @router.get("/api/bots/performance")
    async def bots_performance_leaderboard() -> dict[str, Any]:
        from datetime import datetime, timezone
        from showme.bots.performance import (
            compute_trades, compute_trades_from_closed, compute_metrics,
        )
        from showme.strategies.store import StrategyStore, UnknownStrategy
        store = _store()
        sstore = StrategyStore.fresh()
        records = []
        for meta in store.list():
            try:
                rec = store.get(meta.id)
            except Exception:  # noqa: BLE001
                continue
            sizing = 100.0
            try:
                spec = sstore.get(rec.strategy_id)
                sizing = float(spec.position.sizing_value or 100.0)
            except UnknownStrategy:
                pass
            # P1 correctness: signal_log is FIFO-capped at 100, so a bot with
            # >100 signals computes wrong/incomplete PnL. Prefer the uncapped
            # closed_trades_log when it has any entries; only fall back to the
            # legacy signal_log path for bots that pre-date the C4 split.
            if rec.closed_trades_log:
                trades = compute_trades_from_closed(rec.closed_trades_log)
            else:
                trades = compute_trades(rec.signal_log, sizing_value=sizing)
            metrics = compute_metrics(trades)
            records.append({
                "bot_id": rec.id,
                "symbol": rec.symbol,
                "strategy_id": rec.strategy_id,
                "mode": rec.mode,
                "enabled": rec.enabled,
                **metrics,
            })
        # Sort by total_pnl desc (best first), then by trade_count desc for stable tie-break.
        records.sort(key=lambda r: (-r["total_pnl"], -r["trade_count"]))
        # B1 — freshness stamp, mirroring the feed route (/api/bots/feed). Lets
        # the UI show a "last updated" indicator for the polling leaderboard.
        return {
            "records": records,
            "generated_at": datetime.now(tz=timezone.utc).isoformat(),
        }

    @router.get("/api/bots/{bot_id}/performance")
    async def bot_performance_detail(bot_id: str) -> dict[str, Any]:
        from datetime import datetime, timezone
        from showme.bots.performance import (
            compute_trades, compute_trades_from_closed, compute_metrics,
            compute_equity_curve,
        )
        from showme.bots.store import UnknownBot
        from showme.strategies.store import StrategyStore, UnknownStrategy
        store = _store()
        try:
            rec = store.get(bot_id)
        except UnknownBot:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        except ValueError:
            raise HTTPException(400, detail="invalid bot id")
        sizing = 100.0
        try:
            spec = StrategyStore.fresh().get(rec.strategy_id)
            sizing = float(spec.position.sizing_value or 100.0)
        except UnknownStrategy:
            pass
        # P1 correctness: prefer the uncapped closed_trades_log (the
        # signal_log is FIFO-capped at 100). See leaderboard route above.
        if rec.closed_trades_log:
            trades = compute_trades_from_closed(rec.closed_trades_log)
        else:
            trades = compute_trades(rec.signal_log, sizing_value=sizing)
        # B2 — honest equity provenance. The equity curve is a SIMULATED,
        # relative curve seeded at this baseline (NOT the user's real account
        # balance), so we expose it explicitly. We also surface the live order
        # sizing source from the most-recent signal_log entry that carries one
        # ("broker" or "fallback_10k"); None for shadow bots / no live sizing.
        # Defensive: a malformed signal_log must never 500 this read route.
        starting_equity = 10_000
        equity_source: str | None = None
        try:
            for entry in reversed(rec.signal_log):
                src = getattr(entry, "equity_source", None)
                if src:
                    equity_source = src
                    break
        except Exception:  # noqa: BLE001
            equity_source = None
        return {
            "bot_id": bot_id,
            "symbol": rec.symbol,
            "strategy_id": rec.strategy_id,
            "metrics": compute_metrics(trades),
            "trades": [t.to_dict() for t in trades],
            "equity_curve": compute_equity_curve(trades, starting_equity=starting_equity),
            # B2 — the exact simulated baseline the curve uses (honesty: not a
            # real balance) + the live-sizing equity source (warn flag on UI).
            "starting_equity": starting_equity,
            "equity_source": equity_source,
            "generated_at": datetime.now(tz=timezone.utc).isoformat(),
        }

    @router.get("/api/bots/{bot_id}")
    async def get_bot(bot_id: str) -> dict[str, Any]:
        from showme.bots.store import UnknownBot
        try:
            d = _store().get(bot_id).model_dump()
        except UnknownBot:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        except ValueError:
            # Faz 2 / S7 — invalid id shape → 400, not 404 or 5xx.
            raise HTTPException(400, detail="invalid bot id")
        # KAOS multibot status: per-venue rows {venue_id, market, bars_age,
        # last_eval, decisions, lane_status}. lane_status is honest by
        # construction — a NASDAQ venue without an Alpaca broker reports
        # "PAPER (no Alpaca keys)" and is never evaluated on fake bars.
        if d.get("engine") == "kaos":
            try:
                runner = _runner()
                d["venue_rows"] = runner.kaos_lane_rows(bot_id, d.get("venues") or [])
            except Exception as exc:  # noqa: BLE001
                LOG.debug("venue_rows lookup failed for %s: %s", bot_id, exc)
                d["venue_rows"] = [
                    {
                        "venue_id": (v.get("id") if isinstance(v, dict) else "?"),
                        "market": (v.get("market") if isinstance(v, dict) else ""),
                        "bars_age": None, "last_eval": None,
                        "decisions": 0, "lane_status": "idle",
                    }
                    for v in (d.get("venues") or [])
                ]
        return d

    @router.put("/api/bots/{bot_id}")
    async def update_bot(bot_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        from showme.bots.record import BotRecord
        from showme.bots.store import UnknownBot
        if not isinstance(payload, dict):
            raise HTTPException(400, detail="payload must be a JSON object")
        try:
            existing = _store().get(bot_id)
        except UnknownBot:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        except ValueError:
            # Faz 2 / S7 — store rejected an invalid bot_id segment.
            raise HTTPException(400, detail="invalid bot id")
        # C-API-3 / FIX_CONTRACT.md C8 — strip server-controlled and
        # runtime-state fields from the PUT body. This blocks the
        # "PUT 100 forged signal_log entries" injection from the audit
        # repro. The legitimate path is /enable, /disable, and the
        # runner's tick() loop for signal_log.
        for k in _PUT_STRIPPED_FIELDS:
            payload.pop(k, None)
        payload["id"] = bot_id
        # Re-attach the server-side runtime state from the existing record.
        # Clients never set these directly anymore.
        payload["signal_log"] = [e.model_dump() for e in existing.signal_log]
        payload["closed_trades_log"] = [e.model_dump() for e in existing.closed_trades_log]
        payload["last_processed_event"] = (
            existing.last_processed_event.model_dump()
            if existing.last_processed_event else None
        )
        payload["enabled"] = existing.enabled
        _carry_stored_risk_state(payload, existing)
        # KAOS multibot: engine/venues are user-owned, but a partial PUT
        # that omits them must not silently downgrade an existing kaos bot
        # to a spec bot (the model defaults would kick in). Re-attach.
        if "engine" not in payload:
            payload["engine"] = existing.engine
        if "venues" not in payload:
            payload["venues"] = [v.model_dump() for v in existing.venues]

        # Faz 2 / M-1 — same explicit mode allowlist as POST.
        mode = payload.get("mode", existing.mode)
        if mode not in _VALID_MODES:
            raise HTTPException(
                400, detail=f"invalid mode {mode!r}; must be one of {_VALID_MODES}",
            )
        payload["mode"] = mode
        # Faz 2 / S5 — re-validate FK existence on every PUT. Empty
        # ``strategy_id``/``credential_id`` (C-H5) and stale references
        # now 400 instead of being silently persisted.
        _validate_fks(payload)
        # KAOS multibot: engine id + venue schema validation, then the
        # venue-specific live gate (us-equities venue ⇒ real Alpaca trade
        # credential, on top of the generic live gates below).
        _validate_engine_and_venues(payload)
        _enforce_equities_live_gate(payload, default_mode=existing.mode)

        # Live-mode gate: trade-perm + account_label confirmation.
        # Faz 2 / H-6 — drop the ``existing.mode != "live"`` short-circuit;
        # if you are submitting a credential change while in live mode
        # (or staying in live mode with a new credential), the new
        # credential MUST still have ``trade`` permission and the caller
        # must re-affirm the account label. The previous code allowed an
        # already-live bot to silently swap to a credential lacking
        # trade perm.
        confirm_label = payload.pop("confirm_account_label", None)
        wants_live = mode == "live"
        cred_changed = payload.get("credential_id") != existing.credential_id
        transitioning_to_live = wants_live and existing.mode != "live"
        if wants_live and (transitioning_to_live or cred_changed):
            has_trade, label = _credential_perm(
                payload.get("credential_id", existing.credential_id),
            )
            if not has_trade:
                raise HTTPException(
                    400,
                    detail="live mode requires a credential with 'trade' permission",
                )
            if confirm_label != label:
                raise HTTPException(
                    400,
                    detail="live mode requires confirm_account_label matching the credential",
                )
        try:
            rec = BotRecord(**payload)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, detail=f"invalid bot: {str(exc) or type(exc).__name__}")
        try:
            saved = _store().save(rec)
        except ValueError as exc:
            raise HTTPException(400, detail=str(exc))
        return saved.model_dump()

    @router.delete("/api/bots/{bot_id}")
    async def delete_bot(bot_id: str) -> dict[str, Any]:
        store = _store()
        runner = _runner()
        try:
            await runner.disable(bot_id, store)
        except Exception:  # noqa: BLE001
            pass
        # H-API-2 (BOT_AUDIT_REPORT.md): the runner's ``_locks`` dict
        # was leaking entries on bot delete. Pop it here as a defensive
        # cleanup — Agent 1's runner refactor may add the same line, in
        # which case this becomes a no-op (pop with default is idempotent).
        locks = getattr(runner, "_locks", None)
        if isinstance(locks, dict):
            locks.pop(bot_id, None)
        try:
            ok = store.delete(bot_id)
        except ValueError:
            # Faz 2 / S7 — block ``DELETE /api/bots/..%2Fetc%2Fpasswd``
            # at the route layer rather than 500-ing.
            raise HTTPException(400, detail="invalid bot id")
        if not ok:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        return {"ok": True}

    @router.post("/api/bots/{bot_id}/enable")
    async def enable_bot(bot_id: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.bots.store import UnknownBot
        store = _store()
        try:
            rec = store.get(bot_id)
        except UnknownBot:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        except ValueError:
            raise HTTPException(400, detail="invalid bot id")
        # H-API-1 (BOT_AUDIT_REPORT.md): before flipping ``enabled``, make
        # sure the broker factory actually has an entry for
        # ``{exchange_id}:{credential_id}``. Without this check a bot can
        # be ``enabled=True`` but every tick emits "broker unavailable"
        # skipped signals. Failing fast here keeps the UI honest.
        if not _broker_registered(rec.exchange_id, rec.credential_id):
            raise HTTPException(
                400,
                detail=(
                    f"broker not registered: {rec.exchange_id}:{rec.credential_id}. "
                    "Reconnect the credential before enabling the bot."
                ),
            )
        if rec.mode == "live":
            confirm = (payload or {}).get("confirm_account_label", "")
            has_trade, label = _credential_perm(rec.credential_id)
            if not has_trade:
                raise HTTPException(400,
                    detail="live mode requires a credential with 'trade' permission")
            if confirm != label:
                raise HTTPException(400,
                    detail="live mode enable requires confirm_account_label matching the credential")
        try:
            updated = await _runner().enable(bot_id, store)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(500, detail=f"enable failed: {str(exc) or type(exc).__name__}")
        return updated.model_dump()

    @router.post("/api/bots/{bot_id}/disable")
    async def disable_bot(bot_id: str) -> dict[str, Any]:
        from showme.bots.store import UnknownBot
        try:
            updated = await _runner().disable(bot_id, _store())
        except UnknownBot:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        except ValueError:
            raise HTTPException(400, detail="invalid bot id")
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(500, detail=f"disable failed: {str(exc) or type(exc).__name__}")
        return updated.model_dump()

    @router.get("/api/bots/{bot_id}/signals")
    async def bot_signals(bot_id: str) -> dict[str, Any]:
        from showme.bots.store import UnknownBot
        try:
            rec = _store().get(bot_id)
        except UnknownBot:
            raise HTTPException(404, detail=f"unknown bot: {bot_id}")
        except ValueError:
            raise HTTPException(400, detail="invalid bot id")
        return {
            "bot_id": bot_id,
            "signals": [e.model_dump() for e in rec.signal_log],
            "last_processed_event": (rec.last_processed_event.model_dump()
                                     if rec.last_processed_event else None),
        }

    app.include_router(router)
