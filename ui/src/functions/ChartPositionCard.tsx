/**
 * Chart position card — the open position(s) on the charted symbol, with
 * live P&L and a Close action, floating over the chart.
 *
 * Fincept shows one draggable card for the focused account. showMe lists
 * every account holding the symbol, marks P&L against the live tick (or the
 * broker's own mark when no tick has arrived — and says which), remembers
 * where the user dragged it and whether it is collapsed, and closes through
 * the same re-type confirmation as PORT: nothing is sent from a click alone.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { normalizeSide, useTradingStore } from "@/lib/trading-store";
import type { SymbolPosition } from "@/lib/usePositionsForSymbol";
import { ConfirmModal } from "./OrderTicket";
import "./chart-ticket.css";

const STORE_KEY = "showme.chart.position-card.v1";

interface CardPrefs {
  x: number;
  y: number;
  collapsed: boolean;
}

function readPrefs(scope: string): CardPrefs | null {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const v = all[scope] as Partial<CardPrefs> | undefined;
    if (!v || typeof v.x !== "number" || typeof v.y !== "number") return null;
    return { x: v.x, y: v.y, collapsed: v.collapsed === true };
  } catch {
    return null;
  }
}

function writePrefs(scope: string, prefs: CardPrefs): void {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    all[scope] = prefs;
    window.localStorage.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    /* storage blocked — position lives for this session */
  }
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

export interface PositionPnl {
  side: "long" | "short";
  qty: number;
  entry: number;
  mark: number | null;
  markSource: "live" | "broker" | null;
  pnl: number | null;
  pct: number | null;
}

/** P&L of one position against the live price (or the broker's mark). */
export function positionPnl(
  p: SymbolPosition["position"],
  livePrice: number | null,
): PositionPnl | null {
  const side = normalizeSideQuiet(p.side);
  const qty = num(p.quantity);
  const entry = num(p.entry_price);
  if (!side || qty == null || qty === 0 || entry == null || entry <= 0) return null;
  const live =
    livePrice != null && Number.isFinite(livePrice) && livePrice > 0 ? livePrice : null;
  const broker = num(p.current_price);
  const mark = live ?? (broker != null && broker > 0 ? broker : null);
  const markSource = live != null ? "live" : mark != null ? "broker" : null;
  const absQty = Math.abs(qty);
  const pnl =
    mark == null ? null : (side === "long" ? mark - entry : entry - mark) * absQty;
  const pct =
    mark == null ? null : ((side === "long" ? mark - entry : entry - mark) / entry) * 100;
  return { side, qty: absQty, entry, mark, markSource, pnl, pct };
}

function normalizeSideQuiet(raw: unknown): "long" | "short" | null {
  const v = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (v === "buy" || v === "long") return "long";
  if (v === "sell" || v === "short") return "short";
  return null;
}

function fmt(v: number, digits = 2): string {
  return v.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export interface ChartPositionCardProps {
  /** Pane code — the card's position is remembered per pane. */
  scope: string;
  positions: SymbolPosition[];
  livePrice: number | null;
}

export function ChartPositionCard({ scope, positions, livePrice }: ChartPositionCardProps) {
  const [prefs, setPrefs] = useState<CardPrefs>(
    () => readPrefs(scope) ?? { x: 12, y: 44, collapsed: false },
  );
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closePosition = useTradingStore((s) => s.closePosition);
  const pending = useTradingStore((s) => s.pendingConfirm);
  const lastResult = useTradingStore((s) => s.lastResult);

  useEffect(() => writePrefs(scope, prefs), [scope, prefs]);

  const onDragStart = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const card = cardRef.current;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    dragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }, []);

  const onDragMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const card = cardRef.current;
    const host = card?.offsetParent as HTMLElement | null;
    if (!drag || !card || !host) return;
    const hostRect = host.getBoundingClientRect();
    const x = Math.max(
      0,
      Math.min(hostRect.width - card.offsetWidth, e.clientX - hostRect.left - drag.dx),
    );
    const y = Math.max(
      0,
      Math.min(hostRect.height - card.offsetHeight, e.clientY - hostRect.top - drag.dy),
    );
    setPrefs((p) => ({ ...p, x: Math.round(x), y: Math.round(y) }));
  }, []);

  const onDragEnd = useCallback(() => {
    dragRef.current = null;
  }, []);

  const rows = positions
    .map((sp) => ({ sp, pnl: positionPnl(sp.position, livePrice) }))
    .filter((r): r is { sp: SymbolPosition; pnl: PositionPnl } => r.pnl != null);
  if (rows.length === 0) return null;

  const total = rows.reduce<number | null>(
    (acc, r) => (r.pnl.pnl == null || acc == null ? null : acc + r.pnl.pnl),
    0,
  );
  const chartClose = pending?.kind === "close" && pending.origin === "chart";

  return (
    <div
      ref={cardRef}
      className={`chart-poscard${prefs.collapsed ? " is-collapsed" : ""}`}
      style={{ left: prefs.x, top: prefs.y }}
      data-testid="chart-position-card"
    >
      <div
        className="chart-poscard__head"
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
        title="Drag to move"
      >
        <span className="chart-poscard__title">
          Position{rows.length > 1 ? `s · ${rows.length}` : ""}
        </span>
        {total != null && (
          <span
            className={`chart-poscard__total ${total >= 0 ? "is-up" : "is-down"}`}
            data-testid="chart-position-total"
          >
            {total >= 0 ? "+" : ""}
            {fmt(total)}
          </span>
        )}
        <button
          type="button"
          className="chart-poscard__toggle"
          aria-label={prefs.collapsed ? "Expand position card" : "Collapse position card"}
          onClick={() => setPrefs((p) => ({ ...p, collapsed: !p.collapsed }))}
        >
          {prefs.collapsed ? "▸" : "▾"}
        </button>
      </div>
      {!prefs.collapsed &&
        rows.map(({ sp, pnl }) => {
          const tradeable = sp.group.permissions.includes("trade");
          const brokerName = `${sp.group.exchange_id}:${sp.group.credential_id}`;
          return (
            <div
              key={`${sp.group.credential_id}-${sp.position.symbol}`}
              className="chart-poscard__row"
            >
              <div className="chart-poscard__line">
                <span className={`chart-poscard__side is-${pnl.side}`}>
                  {pnl.side === "long" ? "LONG" : "SHORT"}
                </span>
                <span>{pnl.qty.toLocaleString("en-US", { maximumFractionDigits: 8 })}</span>
                <span className="chart-poscard__muted">
                  @ {fmt(pnl.entry, pnl.entry < 1 ? 6 : 2)}
                </span>
                {positions.length > 1 || sp.group.account_label ? (
                  <span className="chart-poscard__muted chart-poscard__acct">
                    {sp.group.account_label || sp.group.exchange_id}
                  </span>
                ) : null}
              </div>
              <div className="chart-poscard__line">
                {pnl.pnl != null && pnl.pct != null ? (
                  <span className={pnl.pnl >= 0 ? "is-up" : "is-down"}>
                    {pnl.pnl >= 0 ? "+" : ""}
                    {fmt(pnl.pnl)} ({pnl.pct >= 0 ? "+" : ""}
                    {pnl.pct.toFixed(2)}%)
                  </span>
                ) : (
                  <span className="chart-poscard__muted">no mark price yet</span>
                )}
                {pnl.markSource === "broker" && (
                  <span className="chart-poscard__muted">broker mark</span>
                )}
                {tradeable && (
                  <button
                    type="button"
                    className="btn btn--ghost chart-poscard__close"
                    data-testid="chart-position-close"
                    onClick={() =>
                      closePosition(
                        brokerName,
                        sp.position.symbol,
                        normalizeSide(sp.position.side),
                        pnl.qty,
                        sp.group.account_label,
                        "chart",
                      )
                    }
                  >
                    Close
                  </button>
                )}
              </div>
            </div>
          );
        })}
      {lastResult?.kind === "close" && lastResult.error && (
        <p className="chart-poscard__error" role="alert">
          {lastResult.error}
        </p>
      )}
      {chartClose && <ConfirmModal accountLabel={pending?.accountLabel ?? ""} />}
    </div>
  );
}

export default ChartPositionCard;
