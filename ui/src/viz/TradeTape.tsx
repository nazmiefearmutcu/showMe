/**
 * showMe viz kit — time & sales (trade tape).
 *
 * An HTML table, newest print first: local time to the millisecond, price
 * coloured by the (tick-rule resolved) side with an up / down arrow against
 * the previous print, size with a proportional bar, and notional. Prints
 * that are at least `largeTradeMultiple` × the median size are flagged. The
 * header shows the buy / sell volume split, VWAP and the trade count.
 *
 * Also: a minimum-size filter (optional control), pause while the pointer or
 * keyboard focus is inside the tape (new prints are counted, then applied on
 * resume), a per-row source label, and a row list capped at 500 that is
 * windowed so only the visible rows are in the DOM.
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  buildTape,
  DEFAULT_MAX_ROWS,
  formatPrice,
  formatQty,
  formatTapeTime,
  type TapeRow,
  type TapeTrade,
} from "./depth";
import "./TradeTape.css";

/** Hard cap on rows the tape will ever build, however large maxRows is. */
export const TAPE_MAX_ROWS = 500;
/** Choices for the minimum-size filter (in quantity units). */
export const TAPE_MIN_SIZE_OPTIONS: readonly number[] = [0, 1, 10, 100, 1000];

/** Stable identity of a print for buffering: its id, else time, price and size. */
function tradeIdentity(t: TapeTrade): string {
  return t.id ?? `${t.t}|${t.price}|${t.size}|${t.side ?? ""}`;
}

/** Fixed row height in px; the windowing math depends on it. */
const ROW_HEIGHT = 20;
/** Extra rows rendered above and below the viewport. */
const OVERSCAN = 6;
/** Viewport height used before the element can be measured (and in jsdom). */
const FALLBACK_VIEWPORT = 360;
const COLUMNS_BASE = 4;

export interface TradeTapeProps {
  /** Any order; sorted newest first for display. */
  trades: readonly TapeTrade[];
  /** Rows shown (newest kept). Default 60, never more than 500. */
  maxRows?: number;
  /** Merge consecutive same-side, same-price prints within 100 ms. */
  aggregate?: boolean;
  /** Flag prints at least this many times the median size. Default 5; 0 disables. */
  largeTradeMultiple?: number;
  /** Show the notional column. Default true. */
  showNotional?: boolean;
  /** Show the source column. Default: shown when any row carries a source. */
  showSource?: boolean;
  /** Hide prints smaller than this size. Omit to let the tape own the value. */
  minSize?: number;
  /** Called when the user picks a new minimum size (controlled when `minSize` is set). */
  onMinSizeChange?: (value: number) => void;
  /** Render the minimum-size select in the header. Default false. */
  showMinSizeControl?: boolean;
  title?: string;
  subtitle?: string;
  /** Replaces the computed reason shown when there are no rows. */
  emptyText?: string;
  testId?: string;
}

export function TradeTape({
  trades,
  maxRows = DEFAULT_MAX_ROWS,
  aggregate = false,
  largeTradeMultiple = 5,
  showNotional = true,
  showSource,
  minSize,
  onMinSizeChange,
  showMinSizeControl = false,
  title,
  subtitle,
  emptyText,
  testId,
}: TradeTapeProps) {
  const controlled = minSize !== undefined;
  const [localMin, setLocalMin] = useState(0);
  const effectiveMin = controlled ? (minSize as number) : localMin;
  const setMin = (value: number) => {
    if (!controlled) setLocalMin(value);
    onMinSizeChange?.(value);
  };

  // Pause: while the pointer or focus is inside the tape, the rows freeze on
  // the snapshot taken at entry. Prints keep arriving in `trades` and are
  // applied on resume.
  const [frozen, setFrozen] = useState<readonly TapeTrade[] | null>(null);
  const pause = () => setFrozen((current) => current ?? trades);
  const resume = () => setFrozen(null);
  const source = frozen ?? trades;
  // Count prints that arrived after the snapshot by identity, not by length:
  // the parent keeps a capped list, so its length stops growing at the cap.
  const buffered = useMemo(() => {
    if (!frozen) return 0;
    const seen = new Set(frozen.map(tradeIdentity));
    let n = 0;
    for (const t of trades) if (!seen.has(tradeIdentity(t))) n++;
    return n;
  }, [frozen, trades]);

  const eligible = useMemo(
    () =>
      effectiveMin > 0
        ? source.filter((t) => Number.isFinite(t.size) && t.size >= effectiveMin)
        : source,
    [source, effectiveMin],
  );
  const cappedRows = Number.isNaN(maxRows) ? maxRows : Math.min(maxRows, TAPE_MAX_ROWS);
  const model = useMemo(
    () => buildTape(eligible, { maxRows: cappedRows, aggregate, largeTradeMultiple }),
    [eligible, cappedRows, aggregate, largeTradeMultiple],
  );
  const { stats, rows } = model;
  const total = rows.length;

  // Windowing: only rows near the viewport are rendered; spacers keep the
  // scrollbar height equal to the full list.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && el.clientHeight > 0) setViewport(el.clientHeight);
  }, [total]);
  const first = Math.min(total, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN));
  const last = Math.min(total, Math.max(first, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN));
  const visible = rows.slice(first, last);
  const padTop = first * ROW_HEIGHT;
  const padBottom = (total - last) * ROW_HEIGHT;

  const buyPct = stats.buyShare == null ? null : stats.buyShare * 100;
  const flowLabel =
    buyPct == null
      ? "No classified volume"
      : `Buy ${buyPct.toFixed(0)}% of classified volume, sell ${(100 - buyPct).toFixed(0)}%`;
  const emptyMessage =
    emptyText ?? (trades.length === 0 ? "No trades yet." : "No trade had a valid time, price and size.");
  const withSource = showSource ?? rows.some((r) => r.source);
  const columnCount = COLUMNS_BASE + (showNotional ? 1 : 0) + (withSource ? 1 : 0);
  const sizeOptions = Array.from(new Set([...TAPE_MIN_SIZE_OPTIONS, effectiveMin])).sort((a, b) => a - b);

  return (
    <section
      className="tape"
      data-testid={testId}
      aria-label={title ?? "Trade tape"}
      onMouseEnter={pause}
      onMouseLeave={(e) => {
        // Keyboard focus keeps the tape paused after the pointer leaves.
        if (!e.currentTarget.contains(document.activeElement)) resume();
      }}
      onFocus={pause}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) resume();
      }}
    >
      <header className="tape__head">
        <div className="tape__titles">
          {title && <span className="tape__title">{title}</span>}
          {subtitle && <span className="tape__subtitle">{subtitle}</span>}
        </div>
        <dl className="tape__stats">
          <div className="tape__stat">
            <dt>Trades</dt>
            <dd data-testid="tape-count">{stats.count}</dd>
          </div>
          <div className="tape__stat">
            <dt>VWAP</dt>
            <dd data-testid="tape-vwap">{formatPrice(stats.vwap)}</dd>
          </div>
          <div className="tape__stat tape__stat--flow">
            <dt>Buy / sell</dt>
            <dd>
              <span className="tape__flow" role="img" aria-label={flowLabel}>
                <span className="tape__flow-buy" style={{ width: `${(buyPct ?? 0).toFixed(1)}%` }} />
              </span>
              <span className="tape__flow-text">
                {formatQty(stats.buyVolume)} / {formatQty(stats.sellVolume)}
              </span>
            </dd>
          </div>
        </dl>
      </header>

      {(showMinSizeControl || frozen) && (
        <div className="tape__controls">
          {showMinSizeControl && (
            <label className="tape__filter">
              <span>Min size</span>
              <select
                aria-label="Minimum trade size"
                value={effectiveMin}
                onChange={(e) => setMin(Number(e.target.value))}
              >
                {sizeOptions.map((v) => (
                  <option key={v} value={v}>
                    {v === 0 ? "All" : formatQty(v)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {frozen && (
            <span className="tape__paused" data-testid="tape-paused" aria-live="polite">
              Paused while hovered{buffered > 0 ? ` · ${buffered} new` : ""}
            </span>
          )}
        </div>
      )}

      {total === 0 ? (
        <div className="tape__empty" role="status">
          {effectiveMin > 0 && trades.length > 0 && eligible.length === 0
            ? `No print is at least ${formatQty(effectiveMin)} in size.`
            : emptyMessage}
        </div>
      ) : (
        <div
          className="tape__scroll"
          ref={scrollRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          <table
            className="tape__table"
            role="table"
            aria-label={title ?? "Recent trades"}
            data-total-rows={total}
          >
            <thead>
              <tr>
                <th scope="col">Time</th>
                {withSource && <th scope="col">Source</th>}
                <th scope="col" className="num">
                  Price
                </th>
                <th scope="col" className="num">
                  Size
                </th>
                {showNotional && (
                  <th scope="col" className="num">
                    Notional
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {padTop > 0 && (
                <tr aria-hidden="true" style={{ height: padTop }}>
                  <td colSpan={columnCount} style={{ padding: 0, height: padTop }} />
                </tr>
              )}
              {visible.map((row) => (
                <TapeRowView
                  key={row.key}
                  row={row}
                  maxSize={model.maxRowSize}
                  showNotional={showNotional}
                  showSource={withSource}
                />
              ))}
              {padBottom > 0 && (
                <tr aria-hidden="true" style={{ height: padBottom }}>
                  <td colSpan={columnCount} style={{ padding: 0, height: padBottom }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

interface TapeRowViewProps {
  row: TapeRow;
  maxSize: number;
  showNotional: boolean;
  showSource: boolean;
}

function TapeRowView({ row, maxSize, showNotional, showSource }: TapeRowViewProps) {
  const sideClass = row.side ?? "none";
  const glyph = row.arrow === "up" ? "↑" : row.arrow === "down" ? "↓" : "";
  const share = maxSize > 0 ? Math.min(100, (row.size / maxSize) * 100) : 0;
  const sideName = row.side === "buy" ? "Buy" : row.side === "sell" ? "Sell" : "Unclassified";
  return (
    <tr
      className={`tape__row tape__row--${sideClass}${row.large ? " is-large" : ""}`}
      title={sideName}
      style={{ height: ROW_HEIGHT }}
    >
      <td className="tape__time">{formatTapeTime(row.t)}</td>
      {showSource && <td className="tape__source">{row.source ?? ""}</td>}
      <td className={`num tape__price tape__price--${sideClass}`}>
        {glyph && (
          <span className="tape__arrow" title={row.arrow === "up" ? "Up tick" : "Down tick"}>
            {glyph}
          </span>
        )}
        {formatPrice(row.price)}
      </td>
      <td className="num tape__size">
        <span className="tape__bar" aria-hidden="true" style={{ width: `${share.toFixed(1)}%` }} />
        <span className="tape__qty">{formatQty(row.size)}</span>
        {row.count > 1 && <span className="tape__count">×{row.count}</span>}
        {row.large && (
          <span className="tape__flag" title="Large trade">
            LRG
          </span>
        )}
      </td>
      {showNotional && <td className="num tape__notional">{formatQty(row.notional)}</td>}
    </tr>
  );
}
