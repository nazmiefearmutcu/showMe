"""ALRT engine — DSL kondisyon değerlendirici + event bus + tetikleme.

Plan §20.2:
    Alert(condition, action, recipients)
    Condition DSL: "AAPL.price > 200" / "BTC.RSI(1h) < 30 AND MACD.crossover()"
    Actions: notify | execute_order | run_function

Bu engine `runtime/alerts.json` üzerinden alarmları okur, periyodik
olarak verileri çeker, koşulu değerlendirir, tetiklenenleri SMTP /
WebSocket / sound üzerinden bildirir.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from showme.app_paths import runtime_path
from showme.engine.services.alert_dsl import (
    INDICATOR_TIMEFRAMES,
    MIN_INTERVAL_SECONDS,
    ParsedCondition,
    parse_condition,
    rsi_wilder,
)

# Serialises every read-modify-write of alerts.json: the evaluator's fire
# bookkeeping here and the ALRT route's add / remove / toggle (alrt.py imports
# this lock). Without it a fire could write back a stale rule list.
ALERT_STORE_LOCK = threading.Lock()

# Indicator conditions read daily bars; the evaluator runs every 30 s, so bars
# are reused for this long instead of being refetched on every pass.
_BARS_TTL_S = 240.0
_BARS_CACHE: dict[tuple[str, str], tuple[float, Any]] = {}


def _alerts_path():
    return runtime_path("alerts.json")


def _fires_log():
    return runtime_path("alert_fires.jsonl")


def _state_path():
    """Per-alert edge state (last evaluated truth). Kept out of alerts.json so
    the ALRT store schema (a strict dataclass) stays unchanged."""
    return runtime_path("alert_state.json")


# Indicator-crossing grammar: "<SYMBOL>.<indicator><period> <op> <number>".
#   AAPL.rsi14 cross_above 30      AAPL.ema20 cross_below 150
#   AAPL.rsi14 > 70                (current bar value, no crossing needed)
# The indicator name maps onto the STRA compute ids; ``macd`` takes no period.
INDICATOR_ALERT_IDS: dict[str, str] = {
    "rsi": "rsi",
    "ema": "ema",
    "sma": "sma",
    "atr": "atr",
    "adx": "adx",
    "cci": "cci",
    "macd": "macd",
}
INDICATOR_CONDITION_RE = re.compile(
    r"^\s*([A-Za-z0-9._\^]+)\.(rsi|ema|sma|atr|adx|cci|macd)(\d{0,3})\s+"
    r"(cross_above|cross_below|>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?)\s*$",
    re.IGNORECASE,
)
INDICATOR_INTERVAL = "1d"
_INDICATOR_BARS = 300


def parse_indicator_condition(condition: str) -> tuple[str, str, int | None, str, float] | None:
    """Return (symbol, indicator, period, op, threshold) or None when the text is not
    an indicator condition. ``period`` is None for indicators that take none."""
    m = INDICATOR_CONDITION_RE.match(condition or "")
    if not m:
        return None
    sym, name, period_s, op, val_s = m.groups()
    period = int(period_s) if period_s else None
    return sym.upper(), INDICATOR_ALERT_IDS[name.lower()], period, op.lower(), float(val_s)


def edge_should_fire(prev_ok: bool, now_ok: bool) -> bool:
    """Edge trigger: fire only on the false -> true transition of a condition.

    A condition that stays true does not re-fire on every pass; it must turn
    false first and then true again.
    """
    return bool(now_ok) and not bool(prev_ok)


def read_fire_history(limit: int = 100) -> list[dict[str, Any]]:
    """Newest-first slice of the fire log. Unreadable lines are skipped."""
    path = _fires_log()
    if not path.exists():
        return []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out: list[dict[str, Any]] = []
    for line in reversed(lines):
        if len(out) >= max(0, int(limit)):
            break
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            out.append(row)
    return out


def _compare(value: float, op: str, threshold: float, prev: float | None = None) -> bool:
    """Shared numeric comparison used by quote, news and indicator alerts.

    ``cross_above`` / ``cross_below`` need the previous observation ``prev``:
    they are true only on the bar where the value moved through ``threshold``.
    Without a previous value a crossing cannot be proven, so it is False.
    """
    if op == "cross_above":
        return prev is not None and prev <= threshold and value > threshold
    if op == "cross_below":
        return prev is not None and prev >= threshold and value < threshold
    if op == ">":
        return value > threshold
    if op == ">=":
        return value >= threshold
    if op == "<":
        return value < threshold
    if op == "<=":
        return value <= threshold
    if op in ("=", "=="):
        return value == threshold
    if op == "!=":
        return value != threshold
    return False


def _close_values(frame: Any) -> list[float]:
    """Closing prices from an OHLCV frame. Empty or unknown shapes give an empty list."""
    try:
        if frame is None or getattr(frame, "empty", True):
            return []
        col = "close" if "close" in frame.columns else ("Close" if "Close" in frame.columns else None)
        if col is None:
            return []
        return [float(v) for v in frame[col].dropna().tolist()]
    except Exception:  # noqa: BLE001 - malformed bars are treated as no bars
        return []


def _last_bar_time(frame: Any) -> str | None:
    try:
        last = frame.index[-1]
        return last.isoformat() if hasattr(last, "isoformat") else str(last)
    except Exception:  # noqa: BLE001
        return None


def _quote_as_of(q: Any) -> str | None:
    """ISO time of a quote's own timestamp, or None when the producer gave none."""
    ts = getattr(q, "timestamp", None)
    if isinstance(ts, datetime):
        return ts.isoformat()
    return str(ts) if ts else None


def _utc_today_prefix() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def alert_summary() -> dict[str, int]:
    """Counts for the health probe: rules armed now and fires logged today (UTC).

    Reads the same files the ALRT pane writes. A missing or unreadable store
    counts as zero rules, never as an error.
    """
    active = 0
    try:
        rows = json.loads(_alerts_path().read_text(encoding="utf-8")) if _alerts_path().exists() else []
        if isinstance(rows, list):
            active = sum(1 for r in rows if isinstance(r, dict) and r.get("active"))
    except (OSError, ValueError):
        active = 0
    today = _utc_today_prefix()
    fired_today = sum(
        1
        for row in read_fire_history(limit=5000)
        if str(row.get("ts", "")).startswith(today)
    )
    return {"active": active, "fired_today": fired_today}


def fires_since(since: str | None, limit: int = 50) -> list[dict[str, Any]]:
    """Fire events strictly newer than the ISO timestamp ``since``, oldest first.

    ``since`` of None returns the newest ``limit`` events. An unparsable value
    is treated as None so a stale client cursor cannot break the feed.
    """
    rows = read_fire_history(limit=5000)
    cutoff: datetime | None = None
    if since:
        try:
            cutoff = datetime.fromisoformat(str(since).replace("Z", "+00:00"))
            if cutoff.tzinfo is None:
                cutoff = cutoff.replace(tzinfo=timezone.utc)
        except ValueError:
            cutoff = None
    picked: list[dict[str, Any]] = []
    for row in rows:
        ts_raw = str(row.get("ts", ""))
        if cutoff is not None:
            try:
                ts = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                if ts.tzinfo is None:
                    ts = ts.replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            if ts <= cutoff:
                continue
        picked.append(row)
        if len(picked) >= max(1, int(limit)):
            break
    picked.reverse()
    return picked


class AlertEngine:
    """Periodic evaluator for ALRT-defined conditions."""

    def __init__(self, deps: Any | None = None,
                 notifiers: list[Callable[[dict], Any]] | None = None,
                 news_scan: bool = False) -> None:
        self.deps = deps
        self.notifiers = list(notifiers or [])
        self._tick = 0
        self._task: asyncio.Task | None = None
        # Last evaluation per alert id (monotonic seconds). Only alerts that
        # carry an interval_seconds are gated by it; the rest run every pass.
        self._checked_at: dict[str, float] = {}
        # News scanning hits the awareness service, so it is opt-in (the server enables it).
        self._news_scan = bool(news_scan)
        self._last_news_scan: datetime | None = None
        # ISO time of the last completed evaluation pass (honest "as of" for the pane).
        self._last_tick_at: str | None = None
        # Scan watches run as their own task: a slow 40-symbol scan must not hold
        # up the price and news checks that share this loop.
        self._scan_task: asyncio.Task | None = None

    def add_notifier(self, fn: Callable[[dict], Any]) -> None:
        self.notifiers.append(fn)

    def load_alerts(self) -> list[dict[str, Any]]:
        if not _alerts_path().exists():
            return []
        try:
            return json.loads(_alerts_path().read_text()) or []
        except Exception:
            return []

    def save_alerts(self, alerts: list[dict[str, Any]]) -> None:
        path = _alerts_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(alerts, indent=2), encoding="utf-8")
        os.replace(tmp, path)

    def _persist_fires(self, fired: dict[str, str]) -> None:
        """Record ``last_fired`` on the CURRENT store, not on the snapshot ``tick``
        loaded. A rule added, removed or toggled while this pass awaited providers
        must survive. An unreadable store is left alone rather than overwritten."""
        path = _alerts_path()
        with ALERT_STORE_LOCK:
            try:
                current = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
            except (OSError, ValueError):
                return
            if not isinstance(current, list):
                return
            for row in current:
                if isinstance(row, dict):
                    ts = fired.get(str(row.get("id")))
                    if ts:
                        row["last_fired"] = ts
            self.save_alerts(current)

    async def evaluate(
        self, condition: str, prev_value: float | None = None
    ) -> tuple[bool, dict[str, Any]]:
        """Evaluate "<SYMBOL>.<FIELD> <OP> <VAL>" against a live quote.

        Supported ops: >, >=, <, <=, ==, !=, cross_above, cross_below
        Supported FIELDs: price (=last), bid, ask, volume_24h, change_pct
        News form: NEWS(BTCUSDT).importance >= 70

        ``prev_value`` is the field's value at the previous evaluation pass. A
        quote crossing (cross_above / cross_below) is true only when it moved
        through the threshold since that pass; without it no crossing is proven.

        Per PY-LINT-04 (R3A): the rule-parse / quote-resolve / comparison
        logic now sits in three named helpers so the public method's CC
        stays under 10.
        """
        parsed, _why = parse_condition(condition)
        if parsed is not None and parsed.kind == "rsi":
            return await self._evaluate_rsi(parsed)

        news_match = re.match(
            r"\s*NEWS\(([^)]+)\)\.importance\s*([<>!=]=?|==)\s*(\d+(?:\.\d+)?)\s*",
            condition or "",
            flags=re.IGNORECASE,
        )
        if news_match:
            return await self._evaluate_news_alert(*news_match.groups())

        indicator = parse_indicator_condition(condition)
        if indicator is not None:
            return await self._evaluate_indicator_alert(*indicator)

        parsed = self._parse_quote_rule(condition)
        if parsed is None:
            return (False, {"error": "unparseable condition"})
        sym, field, op, val = parsed
        inst, err = await self._resolve_instrument(sym)
        if err is not None:
            return (False, err)
        quote = await self._resolve_quote(inst)
        if quote is None:
            return (False, {"error": "no quote"})
        return self._compare_quote_field(sym, field, op, val, quote, prev=prev_value)

    async def _evaluate_rsi(self, cond: ParsedCondition) -> tuple[bool, dict[str, Any]]:
        """RSI(timeframe, period) of recent closes against the threshold.

        Bars come from the same OHLCV source the factor engine uses. A missing
        source, a failed fetch or too few bars is an error, never a value, so
        the alert neither fires nor re-arms on missing data.
        """
        if not self.deps:
            return (False, {"error": "no deps"})
        adapter = getattr(self.deps, "yfinance", None)
        if adapter is None:
            return (False, {"error": "no OHLCV source configured"})
        inst, err = await self._resolve_instrument(cond.symbol)
        if err is not None:
            return (False, err)
        from showme.engine.core.base_data_source import DataKind, DataRequest

        intraday = cond.timeframe != "1d"
        lookback = timedelta(days=10) if intraday else timedelta(days=400)
        start = datetime.now(timezone.utc) - lookback
        timeout = float(getattr(adapter, "timeout_seconds", 10) or 10)
        try:
            frame = await asyncio.wait_for(
                adapter.fetch(DataRequest(
                    kind=DataKind.OHLCV,
                    instrument=inst,
                    start=start,
                    interval=INDICATOR_TIMEFRAMES[cond.timeframe or "1d"],
                )),
                timeout=timeout,
            )
        except Exception as exc:  # noqa: BLE001 - a failed fetch is a gap, not a value
            return (False, {"error": f"bars unavailable: {type(exc).__name__}"})
        closes = _close_values(frame)
        value = rsi_wilder(closes, cond.period or 14)
        if value is None:
            return (False, {"error": "not enough bars for RSI"})
        as_of = _last_bar_time(frame)
        ok = _compare(value, cond.op, cond.value)
        return (ok, {
            "value": round(value, 4),
            "threshold": cond.value,
            "op": cond.op,
            "symbol": cond.symbol,
            "field": f"RSI({cond.timeframe},{cond.period})",
            "timeframe": cond.timeframe,
            "period": cond.period,
            "bars": len(closes),
            "as_of": as_of,
        })

    @staticmethod
    def _parse_quote_rule(condition: str) -> tuple[str, str, str, float] | None:
        m = re.match(
            r"\s*([A-Za-z0-9._\^]+)\.(\w+)\s*"
            r"(cross_above|cross_below|[<>!=]=?|==)\s*(-?\d+(?:\.\d+)?)\s*",
            condition or "",
            flags=re.IGNORECASE,
        )
        if not m:
            return None
        sym, field, op, val_s = m.groups()
        return sym, field, op.lower(), float(val_s)

    async def _resolve_instrument(self, sym: str) -> tuple[Any | None, dict[str, Any] | None]:
        if not self.deps:
            return None, {"error": "no deps"}
        registry = getattr(self.deps, "symbol_registry", None)
        if registry is None:
            # No registry wired: build the instrument directly. Pairs quoted in
            # a stablecoin are crypto; everything else is treated as equity.
            from showme.engine.core.instrument import AssetClass, Instrument

            clean = sym.strip().upper()
            asset = AssetClass.CRYPTO if clean.endswith(("USDT", "USDC")) else AssetClass.EQUITY
            return Instrument(symbol=clean, asset_class=asset), None
        inst = await registry.resolve(sym)
        if inst is None:
            return None, {"error": f"unknown symbol {sym}"}
        return inst, None

    async def _resolve_quote(self, inst: Any) -> Any | None:
        from showme.engine.core.base_data_source import DataKind, DataRequest

        chain: list[Any] = []
        if inst.asset_class.value == "CRYPTO":
            chain = []  # Crypto WS handled by legacy bot; use yfinance fallback
        chain += [
            self.deps.yfinance, self.deps.finnhub, self.deps.alphavantage,
            self.deps.exchangerate_host,
        ]
        for src in chain:
            if src is None:
                continue
            # HNT-15: a hung adapter used to freeze the whole alert loop —
            # bound every fetch with the source's own timeout (10s default).
            timeout = float(getattr(src, "timeout_seconds", 10) or 10)
            try:
                q = await asyncio.wait_for(
                    src.fetch(DataRequest(kind=DataKind.QUOTE, instrument=inst)),
                    timeout=timeout,
                )
                if q is not None:
                    return q
            except Exception:
                continue
        return None

    @staticmethod
    def _compare_quote_field(
        sym: str, field: str, op: str, val: float, q: Any, prev: float | None = None
    ) -> tuple[bool, dict[str, Any]]:
        f = field.lower()
        if f == "price":
            v = q.last
        elif f == "bid":
            v = q.bid
        elif f == "ask":
            v = q.ask
        elif f == "volume":
            v = q.volume_24h
        elif f in ("change_pct", "chg"):
            v = ((q.last or 0) / (q.close_prev or 1) - 1) * 100 if q.close_prev else None
        else:
            return (False, {"error": f"unknown field {field}"})
        if v is None:
            return (False, {"error": f"field {field} missing"})
        ok = _compare(v, op, val, prev=prev)
        return (ok, {"value": v, "threshold": val, "op": op,
                     "symbol": sym, "field": field, "prev_value": prev,
                     "as_of": _quote_as_of(q),
                     "as_of_source": getattr(q, "timestamp_source", None) or "unknown"})

    async def _evaluate_indicator_alert(
        self, sym: str, indicator: str, period: int | None, op: str, threshold: float
    ) -> tuple[bool, dict[str, Any]]:
        """Evaluate an indicator condition on real daily bars.

        Bars come from the same keyless provider chain the STRA backtests use
        (``strategies.bars_loader``), and the value comes from the STRA compute
        path, so an alert and a backtest read the same number. Missing bars
        return an error context (never a value), so the edge memory is kept.
        """
        from showme.strategies import compute as strategy_compute
        from showme.strategies.bars_loader import load_ohlcv
        from showme.strategies.spec import IndicatorRef

        key = (sym, INDICATOR_INTERVAL)
        cached = _BARS_CACHE.get(key)
        if cached is not None and time.monotonic() - cached[0] < _BARS_TTL_S:
            load = cached[1]
        else:
            load = await load_ohlcv(sym, INDICATOR_INTERVAL, limit=_INDICATOR_BARS)
            if load.ok:
                _BARS_CACHE[key] = (time.monotonic(), load)
        if not load.ok:
            return (False, {"error": load.reason or "no bars", "symbol": sym})
        params = {"period": period} if period is not None else {}
        series = strategy_compute.compute(
            load.df, [IndicatorRef(alias="v", id=indicator, params=params)]
        )["v"].dropna()
        if len(series) < 2:
            return (False, {"error": "indicator warm-up incomplete", "symbol": sym})
        value = float(series.iloc[-1])
        prev = float(series.iloc[-2])
        ok = _compare(value, op, threshold, prev=prev)
        label = f"{indicator}{period}" if period is not None else indicator
        return (ok, {
            "value": value,
            "prev_value": prev,
            "threshold": threshold,
            "op": op,
            "symbol": sym,
            "field": label,
            "interval": load.interval,
            "source": load.source,
            "as_of": load.as_of,
        })

    async def _evaluate_news_alert(self, symbol: str, op: str, val_s: str) -> tuple[bool, dict[str, Any]]:
        if not self.deps:
            return (False, {"error": "no deps"})
        threshold = float(val_s)
        from showme.engine.core.instrument import AssetClass, Instrument
        from showme.engine.functions.news.nalrt import NewsAlertFunction

        clean_symbol = symbol.strip().upper()
        asset_class = AssetClass.CRYPTO if clean_symbol.endswith(("USDT", "USDC")) else AssetClass.EQUITY
        inst = Instrument(symbol=clean_symbol, asset_class=asset_class)
        res = await NewsAlertFunction(self.deps).execute(
            inst,
            symbol=clean_symbol,
            asset_class=asset_class.value,
            threshold=threshold,
            limit=20,
            live=True,
            news_timeout=6,
            health=False,
        )
        data = res.data if isinstance(res.data, dict) else {}
        value = float(data.get("top_importance_score") or 0)
        ok = _compare(value, op, threshold)
        alerts = data.get("alerts") if isinstance(data.get("alerts"), list) else []
        return (ok, {
            "value": value,
            "threshold": threshold,
            "op": op,
            "symbol": clean_symbol,
            "field": "news.importance",
            "alert_count": len(alerts),
            "top_headline": alerts[0].get("title") if alerts and isinstance(alerts[0], dict) else None,
            "sources": res.sources,
        })

    async def tick(self) -> int:
        """Run one evaluation pass over all alerts. Returns number of fires.

        Per PY-LINT-04: cooldown handling + fire dispatch are split into
        helpers so this stays a thin loop.
        """
        alerts = self.load_alerts()
        state = self.load_state()
        fires = 0
        fired: dict[str, str] = {}
        now = datetime.now(timezone.utc)
        dirty = False
        for a in alerts:
            if not a.get("enabled", True):
                continue
            aid = str(a.get("id"))
            if not self._due(a, aid):
                continue
            # Evaluate every pass (even inside cooldown) so the edge memory
            # reflects the real truth of the condition.
            entry = state.get(aid) or {}
            prev_ok = bool(entry.get("last_ok", False))
            pending = bool(entry.get("pending", False))
            last_value = entry.get("last_value")
            prev_value = float(last_value) if isinstance(last_value, (int, float)) else None
            ok, ctx = await self.evaluate(a.get("condition", ""), prev_value=prev_value)
            if ctx.get("error"):
                # Missing data is not "condition false": keep the previous edge
                # memory so a provider blip neither re-arms nor fires the alert.
                continue
            # A crossing (or a still-pending crossing) that lands inside the
            # cooldown is kept pending and fires once the cooldown has passed
            # while the condition still holds. It is not silently dropped.
            wants_fire = bool(ok) and (edge_should_fire(prev_ok, ok) or pending)
            if wants_fire and not self._in_cooldown(a, now):
                await self._fire(a, ctx, now)
                fired[aid] = now.isoformat()
                fires += 1
                pending = False
            else:
                pending = wants_fire
            new_entry = {"last_ok": bool(ok), "pending": pending}
            observed = ctx.get("value")
            if isinstance(observed, (int, float)) and not isinstance(observed, bool):
                # The last observed value is the "previous" for the next pass's crossing.
                new_entry["last_value"] = float(observed)
            elif last_value is not None:
                new_entry["last_value"] = last_value
            if entry != new_entry:
                state[aid] = new_entry
                dirty = True
        if fires:
            self._persist_fires(fired)
        if dirty:
            self.save_state(state)
        if self._news_scan:
            fires += await self._news_monitor_pass(now)
        # Scan watches run in the background; a pass still in flight is not doubled up.
        if self._scan_task is None or self._scan_task.done():
            self._scan_task = asyncio.create_task(self._scan_watch_pass(now))
        self._tick += 1
        self._last_tick_at = datetime.now(timezone.utc).isoformat()
        return fires

    async def _scan_watch_pass(self, now: datetime) -> int:
        """Run every enabled scan watch that is due and log its NEW matches.

        Each watch keeps its own interval and the symbols it matched last time, so
        a symbol that stays matched is not logged again on every run. Failures are
        recorded on the watch and never fire anything.
        """
        from showme.engine.services import scan_watches

        fires = 0
        for watch in scan_watches.due_watches(now):
            try:
                outcome = await asyncio.wait_for(
                    scan_watches.run_watch(watch, now=now), timeout=scan_watch_timeout_s()
                )
            except Exception as exc:  # noqa: BLE001 - recorded on the watch, retried on its next interval
                scan_watches.record_failure(watch["id"], now, f"{type(exc).__name__}: {exc}"[:240])
                continue
            for event in scan_watches.fire_events(watch, outcome, now):
                _fires_log().parent.mkdir(parents=True, exist_ok=True)
                with _fires_log().open("a", encoding="utf-8") as f:
                    f.write(json.dumps(event) + "\n")
                for n in self.notifiers:
                    try:
                        res = await asyncio.to_thread(n, event)
                        if asyncio.iscoroutine(res):
                            await res
                    except Exception:  # noqa: BLE001
                        continue
                fires += 1
        return fires

    def _due(self, alert: dict[str, Any], aid: str) -> bool:
        """True when a monitor with its own interval is due for a check.

        Alerts without ``interval_seconds`` keep the pass-by-pass behaviour.
        """
        raw = alert.get("interval_seconds")
        if raw is None:
            return True
        try:
            interval = max(MIN_INTERVAL_SECONDS, int(raw))
        except (TypeError, ValueError):
            interval = MIN_INTERVAL_SECONDS
        now = time.monotonic()
        last = self._checked_at.get(aid)
        if last is not None and now - last < interval:
            return False
        self._checked_at[aid] = now
        return True

    async def _news_monitor_pass(self, now: datetime) -> int:
        """Scan the news window (at most once a minute) and log each newly delivered news alert.

        New alerts go to the same fire log and notifiers as rule fires, so the notification
        centre and the ALRT history show them. Dedupe lives in the news monitor store.
        """
        from showme.engine.services import news_monitors

        if not news_monitors.scan_due(now, self._last_news_scan, every_seconds=60):
            return 0
        self._last_news_scan = now
        try:
            result = await asyncio.wait_for(news_monitors.scan_once(now=now), timeout=45)
        except Exception:  # noqa: BLE001 - a failed scan is retried on the next pass
            return 0
        delivered = 0
        for alert in result.get("new_alerts", []):
            event = {
                "ts": now.isoformat(),
                "alert_id": f"news:{alert['kind']}",
                "condition": alert["title"],
                "actions": ["notify"],
                "context": {
                    "source": "news",
                    "kind": alert["kind"],
                    "dedupe_key": alert["dedupe_key"],
                    "detail": alert.get("detail"),
                    "story_id": alert.get("story_id"),
                    "monitor_id": alert.get("monitor_id"),
                },
            }
            _fires_log().parent.mkdir(parents=True, exist_ok=True)
            with _fires_log().open("a", encoding="utf-8") as f:
                f.write(json.dumps(event) + "\n")
            for n in self.notifiers:
                try:
                    res = await asyncio.to_thread(n, event)
                    if asyncio.iscoroutine(res):
                        await res
                except Exception:  # noqa: BLE001
                    continue
            delivered += 1
        return delivered

    def load_state(self) -> dict[str, Any]:
        try:
            raw = json.loads(_state_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return raw if isinstance(raw, dict) else {}

    def save_state(self, state: dict[str, Any]) -> None:
        import os

        try:
            _state_path().parent.mkdir(parents=True, exist_ok=True)
            tmp = _state_path().with_suffix(".json.tmp")
            tmp.write_text(json.dumps(state), encoding="utf-8")
            os.replace(tmp, _state_path())
        except OSError:
            pass  # edge memory is best-effort: worst case is one extra fire after restart

    async def test_fire(self, alert: dict[str, Any]) -> dict[str, Any]:
        """Dispatch one alert's notifiers now, without evaluating its condition.

        Writes a history row flagged ``test: true``. It does not touch
        ``last_fired`` or edge state, so it never suppresses a real fire.
        """
        now = datetime.now(timezone.utc)
        event = {
            "ts": now.isoformat(),
            "alert_id": alert.get("id"),
            "condition": alert.get("condition"),
            "actions": alert.get("actions"),
            "context": {"test": True},
            "test": True,
        }
        _fires_log().parent.mkdir(parents=True, exist_ok=True)
        with _fires_log().open("a", encoding="utf-8") as f:
            f.write(json.dumps(event) + "\n")
        delivered = 0
        for n in self.notifiers:
            try:
                res = await asyncio.to_thread(n, event)
                if asyncio.iscoroutine(res):
                    res = await res
                if res is not False:
                    delivered += 1
            except Exception:
                continue
        return {"event": event, "delivered": delivered, "notifiers": len(self.notifiers)}

    @staticmethod
    def _in_cooldown(alert: dict[str, Any], now: datetime) -> bool:
        last_fired = alert.get("last_fired")
        if not last_fired:
            return False
        cooldown = int(alert.get("cooldown_seconds", 300))
        try:
            last = datetime.fromisoformat(last_fired)
        except Exception:
            return False
        return (now - last).total_seconds() < cooldown

    async def _fire(
        self, alert: dict[str, Any], ctx: dict[str, Any], now: datetime
    ) -> None:
        alert["last_fired"] = now.isoformat()
        event = {
            "ts": now.isoformat(),
            "alert_id": alert.get("id"),
            "condition": alert.get("condition"),
            "actions": alert.get("actions"),
            "context": ctx,
        }
        # Append fire log
        _fires_log().parent.mkdir(parents=True, exist_ok=True)
        with _fires_log().open("a") as f:
            f.write(json.dumps(event) + "\n")
        # Dispatch
        for n in self.notifiers:
            try:
                # HNT-15: invoke every notifier off-loop — sync notifiers
                # (SMTP / urllib posts) blocked the alert loop for their
                # full network round-trip before. A coroutine result (from
                # an async notifier called in the thread) is awaited as before.
                res = await asyncio.to_thread(n, event)
                if asyncio.iscoroutine(res):
                    await res
            except Exception:
                continue
        # Optional: execute order or run function
        actions = alert.get("actions") or []
        if "run:DES" in actions or any(act.startswith("run:") for act in actions):
            pass  # left for orchestrator to handle

    async def loop(self, interval_seconds: int = 30) -> None:
        while True:
            try:
                await self.tick()
            except Exception:
                pass
            await asyncio.sleep(interval_seconds)

    def start(self, interval_seconds: int = 30) -> None:
        global _ACTIVE
        if self._task is None or self._task.done():
            self._interval = interval_seconds
            self._task = asyncio.create_task(self.loop(interval_seconds))
        _ACTIVE = self

    async def stop(self) -> None:
        global _ACTIVE
        if self._task and not self._task.done():
            self._task.cancel()
            self._task = None
        if self._scan_task and not self._scan_task.done():
            self._scan_task.cancel()
        self._scan_task = None
        if _ACTIVE is self:
            _ACTIVE = None

    def is_running(self) -> bool:
        return self._task is not None and not self._task.done()


# The engine the server lifespan started (None in tests, audits and when
# alerts are disabled), so ALRT can report the real evaluator state.
_ACTIVE: "AlertEngine | None" = None


def engine_status() -> dict[str, Any]:
    """Running state of the background evaluator, for the ALRT status fields."""
    eng = _ACTIVE
    if eng is None or not eng.is_running():
        return {"running": False, "interval_seconds": None, "ticks": 0, "last_tick_at": None}
    return {
        "running": True,
        "interval_seconds": getattr(eng, "_interval", None),
        "ticks": eng._tick,
        "last_tick_at": eng._last_tick_at,
    }


# ── Built-in notifiers ──
def email_notifier(event: dict[str, Any]) -> bool:
    import os
    from showme.engine.services.email_service import send_email, _smtp_configured
    if not _smtp_configured():
        return False
    to = os.environ.get("ALERT_EMAIL_TO")
    if not to:
        return False
    body = json.dumps(event, indent=2)
    return send_email(
        to=to,
        subject=f"ShowMe Alert: {event.get('condition')}",
        text=body, html=f"<pre>{body}</pre>",
    )


def stdout_notifier(event: dict[str, Any]) -> None:
    print(f"[ALERT] {event.get('condition')} — {event.get('context')}")


# Optional outbound channel: a JSON POST to the URL in ALERT_WEBHOOK_URL (http or
# https only). The app's own history feed always records fires, so this channel
# is an addition, never the only record.
_WEBHOOK_TIMEOUT_S = 5.0
# Safety net only: the pass budget and the first-chunk grace end a roster scan on their own
# (a budgeted pass returns the symbols it reached, so the cursor advances). The outer timeout
# sits above the whole budget, so a slow roster is never cut off at the same symbols.
_SCAN_WATCH_MARGIN_S = 30.0


def scan_watch_timeout_s() -> float:
    from showme.engine.services import scan_watches
    from showme.strategies.scan_rules import FIRST_CHUNK_GRACE_S

    return float(scan_watches.WATCH_PASS_BUDGET_S) + FIRST_CHUNK_GRACE_S + _SCAN_WATCH_MARGIN_S


def webhook_url() -> str | None:
    raw = (os.environ.get("ALERT_WEBHOOK_URL") or "").strip()
    if not raw:
        return None
    return raw if raw.lower().startswith(("http://", "https://")) else None


def webhook_notifier(event: dict[str, Any]) -> bool:
    """POST one fire event as JSON. True on a 2xx answer, False otherwise (never raises)."""
    url = webhook_url()
    if url is None:
        return False
    import urllib.request

    body = json.dumps(event, default=str).encode("utf-8")
    req = urllib.request.Request(  # noqa: S310 - scheme checked by webhook_url()
        url, data=body, method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "showme-alerts"},
    )
    try:
        with urllib.request.urlopen(req, timeout=_WEBHOOK_TIMEOUT_S) as resp:  # noqa: S310
            return 200 <= int(resp.status) < 300
    except Exception:  # noqa: BLE001 - a failed webhook is reported by the channel status, not raised
        return False


def notification_channels() -> list[dict[str, Any]]:
    """Which optional channels are configured. Reads the environment only.

    Every row says what is missing when it is not configured, so the pane can
    name the setting instead of implying a channel that does not exist.
    """
    from showme.engine.services.email_service import _smtp_configured

    email_ready = bool(_smtp_configured() and os.environ.get("ALERT_EMAIL_TO"))
    hook = webhook_url()
    return [
        {
            "id": "history",
            "label": "App history",
            "configured": True,
            "note": "Every fire is written to the ALRT history.",
        },
        {
            "id": "email",
            "label": "Email",
            "configured": email_ready,
            "note": "Sends to ALERT_EMAIL_TO through the SMTP settings."
            if email_ready
            else "Not configured: set SMTP_HOST, SMTP_USER, SMTP_PASSWORD and ALERT_EMAIL_TO.",
        },
        {
            "id": "webhook",
            "label": "Webhook",
            "configured": hook is not None,
            "note": "POSTs each fire as JSON to ALERT_WEBHOOK_URL."
            if hook is not None
            else "Not configured: set ALERT_WEBHOOK_URL to an http or https address.",
        },
    ]


def attach_configured_notifiers(engine: "AlertEngine") -> list[str]:
    """Register the optional channels that are configured. Returns the attached ids."""
    attached: list[str] = []
    channels = {c["id"]: c for c in notification_channels()}
    if channels["email"]["configured"]:
        engine.add_notifier(email_notifier)
        attached.append("email")
    if channels["webhook"]["configured"]:
        engine.add_notifier(webhook_notifier)
        attached.append("webhook")
    return attached
