"""Kill switch: stop bots, reject the approval queue, cancel open orders and
optionally square off positions, reporting every step per account.

Steps never abort the run: a failure is recorded as a ``failed`` step and the
next step still runs, so the result always says what did and did not happen.
Paper accounts are skipped for flatten (there is no live exposure to close),
matching the reference behaviour.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Callable

from . import events, queue as approval_queue

ORDER_PAGE = 500


def _step(name: str, status: str, detail: str, **extra: Any) -> dict[str, Any]:
    return {"step": name, "status": status, "detail": detail, **extra}


def _is_paper(broker: Any) -> bool:
    return str(getattr(broker, "name", "")).lower() == "paper"


async def preview_kill_switch(
    *, accounts: list[str], get_broker: Callable[[str], Any]
) -> dict[str, Any]:
    """Read-only: what a kill switch on these accounts would do right now.

    Position counts come from the same broker position read the working-orders
    view uses. A failed read is reported as null, never as zero, and the total
    to close is null whenever any account's count is unknown.
    """
    from showme.bots.store import BotStore

    enabled_by_account: dict[str, int] = {}
    bots_error: str | None = None
    try:
        for bot in BotStore.fresh().list():
            if bot.enabled:
                key = f"{bot.exchange_id}:{bot.credential_id}"
                enabled_by_account[key] = enabled_by_account.get(key, 0) + 1
    except Exception as exc:  # noqa: BLE001
        bots_error = str(exc) or type(exc).__name__
    pending = approval_queue.list_items(status="pending")

    rows: list[dict[str, Any]] = []
    for name in accounts:
        row: dict[str, Any] = {
            "account": name,
            "paper": False,
            "bots_enabled": enabled_by_account.get(name, 0),
            "pending_orders": sum(1 for item in pending if item.get("broker") == name),
            "positions": None,
            "will_close": None,
            "error": None,
        }
        rows.append(row)
        try:
            broker = get_broker(name)
        except Exception as exc:  # noqa: BLE001
            row["error"] = f"broker unavailable: {exc}"
            continue
        row["paper"] = _is_paper(broker)
        try:
            count = len(await broker.list_positions())
        except Exception as exc:  # noqa: BLE001
            row["error"] = str(exc) or type(exc).__name__
            continue
        row["positions"] = count
        # Paper accounts are never flattened, so they close nothing.
        row["will_close"] = 0 if row["paper"] else count

    closes = [row["will_close"] for row in rows]
    total_close = None if any(v is None for v in closes) else sum(closes)
    return {
        "accounts": rows,
        "positions_to_close": total_close,
        "bots_to_stop": sum(row["bots_enabled"] for row in rows),
        "bots_error": bots_error,
        "as_of": datetime.now(tz=timezone.utc).isoformat(),
    }


async def _stop_bots(reason: str) -> dict[str, Any]:
    """Disable every enabled bot, recording the kill reason on each. Returns ids stopped and per-account mapping."""
    from showme.bots.lifespan import get_runner
    from showme.bots.store import BotStore

    store = BotStore.fresh()
    result: dict[str, Any] = {"stopped": [], "failed": [], "by_account": {}, "error": None}
    try:
        bots = [b for b in store.list() if b.enabled]
    except Exception as exc:  # noqa: BLE001
        result["error"] = str(exc) or type(exc).__name__
        return result
    runner = None
    for bot in bots:
        account = f"{bot.exchange_id}:{bot.credential_id}"
        try:
            if runner is None:
                runner = get_runner()
            await runner.disable(bot.id, store, halt_reason=f"kill switch: {reason}")
        except Exception as exc:  # noqa: BLE001
            result["failed"].append({"bot_id": bot.id, "account": account,
                                     "error": str(exc) or type(exc).__name__})
            continue
        result["stopped"].append(bot.id)
        result["by_account"][account] = result["by_account"].get(account, 0) + 1
    return result


async def _cancel_open(broker: Any) -> tuple[int, int, str | None]:
    rows = await broker.list_orders(status="open", limit=ORDER_PAGE)
    ok = failed = 0
    last_error: str | None = None
    for row in rows:
        try:
            if await broker.cancel_order(row.id):
                ok += 1
            else:
                failed += 1
                last_error = f"broker declined to cancel {row.id}"
        except Exception as exc:  # noqa: BLE001
            failed += 1
            last_error = str(exc) or type(exc).__name__
    return ok, failed, last_error


async def _flatten(broker: Any) -> tuple[int, int, str | None]:
    positions = await broker.list_positions()
    ok = failed = 0
    last_error: str | None = None
    for pos in positions:
        try:
            await broker.close_position(pos.symbol)
            ok += 1
        except Exception as exc:  # noqa: BLE001
            failed += 1
            last_error = f"{pos.symbol}: {str(exc) or type(exc).__name__}"
    return ok, failed, last_error


async def run_kill_switch(
    *,
    accounts: list[str],
    flatten: bool,
    stop_bots: bool,
    get_broker: Callable[[str], Any],
    reason: str = "operator request",
) -> dict[str, Any]:
    started = datetime.now(tz=timezone.utc).isoformat()
    bots = await _stop_bots(reason) if stop_bots else {"stopped": [], "failed": [], "by_account": {}, "error": None,
                                                 "skipped": True}
    out_accounts: list[dict[str, Any]] = []
    for name in accounts:
        steps: list[dict[str, Any]] = []
        if not stop_bots:
            steps.append(_step("stop_bots", "skipped", "not requested"))
        elif bots.get("error"):
            steps.append(_step("stop_bots", "failed", f"bot store unreadable: {bots['error']}"))
        else:
            n = bots["by_account"].get(name, 0)
            failed_here = [f for f in bots["failed"] if f["account"] == name]
            status = "failed" if failed_here else "ok"
            detail = f"stopped {n} bot(s)" + (f"; {len(failed_here)} failed" if failed_here else "")
            steps.append(_step("stop_bots", status, detail, count=n))

        try:
            broker = get_broker(name)
        except Exception as exc:  # noqa: BLE001
            steps.append(_step("reject_queue", "failed", f"broker unavailable: {exc}"))
            steps.append(_step("cancel_open_orders", "failed", f"broker unavailable: {exc}"))
            steps.append(_step("flatten", "skipped", "broker unavailable"))
            out_accounts.append({"account": name, "steps": steps})
            continue

        ids = approval_queue.reject_all_pending(name, f"rejected by {reason}")
        steps.append(_step("reject_queue", "ok" if ids else "skipped",
                           f"rejected {len(ids)} pending order(s)" if ids else "no pending orders",
                           count=len(ids)))

        try:
            ok, failed, err = await _cancel_open(broker)
            if ok == 0 and failed == 0:
                steps.append(_step("cancel_open_orders", "skipped", "no open orders"))
            else:
                status = "failed" if failed else "ok"
                detail = f"cancelled {ok}" + (f", {failed} failed ({err})" if failed else "")
                steps.append(_step("cancel_open_orders", status, detail, cancelled=ok, failed=failed))
        except Exception as exc:  # noqa: BLE001
            steps.append(_step("cancel_open_orders", "failed", str(exc) or type(exc).__name__))

        if not flatten:
            steps.append(_step("flatten", "skipped", "not requested"))
        elif _is_paper(broker):
            steps.append(_step("flatten", "skipped", "paper account: no live exposure to square off"))
        else:
            try:
                ok, failed, err = await _flatten(broker)
                if ok == 0 and failed == 0:
                    steps.append(_step("flatten", "skipped", "no open positions"))
                else:
                    status = "failed" if failed else "ok"
                    detail = f"closed {ok} position(s) at market" + (f", {failed} failed ({err})" if failed else "")
                    steps.append(_step("flatten", status, detail, closed=ok, failed=failed))
            except Exception as exc:  # noqa: BLE001
                steps.append(_step("flatten", "failed", str(exc) or type(exc).__name__))

        out_accounts.append({"account": name, "steps": steps})

    result = {
        "started_at": started,
        "finished_at": datetime.now(tz=timezone.utc).isoformat(),
        "bots": {k: v for k, v in bots.items() if k != "by_account"} | {"by_account": bots["by_account"]},
        "accounts": out_accounts,
    }
    events.record_event("kill_switch", accounts=accounts, flatten=flatten, stop_bots=stop_bots,
                        bots_stopped=len(bots.get("stopped", [])),
                        summary=[{a["account"]: [s["step"] + ":" + s["status"] for s in a["steps"]]}
                                 for a in out_accounts])
    return result
