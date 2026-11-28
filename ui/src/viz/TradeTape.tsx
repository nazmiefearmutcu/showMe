/**
 * showMe viz kit — time & sales (trade tape).
 *
 * An HTML table, newest print first: local time to the millisecond, price
 * coloured by the (tick-rule resolved) side with an up / down arrow against
 * the previous print, size with a proportional bar, and notional. Prints
 * that are at least `largeTradeMultiple` × the median size are flagged. The
 * header shows the buy / sell volume split, VWAP and the trade count.
 */
import { useMemo } from "react";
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

export interface TradeTapeProps {
  /** Any order; sorted newest first for display. */
  trades: readonly TapeTrade[];
  /** Rows shown (newest kept). Default 60. */
  maxRows?: number;
  /** Merge consecutive same-side, same-price prints within 100 ms. */
  aggregate?: boolean;
  /** Flag prints at least this many times the median size. Default 5; 0 disables. */
  largeTradeMultiple?: number;
  /** Show the notional column. Default true. */
  showNotional?: boolean;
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
  title,
  subtitle,
  emptyText,
  testId,
}: TradeTapeProps) {
  const model = useMemo(
    () => buildTape(trades, { maxRows, aggregate, largeTradeMultiple }),
    [trades, maxRows, aggregate, largeTradeMultiple],
  );
  const { stats, rows } = model;
  const buyPct = stats.buyShare == null ? null : stats.buyShare * 100;
  const flowLabel =
    buyPct == null
      ? "No classified volume"
      : `Buy ${buyPct.toFixed(0)}% of classified volume, sell ${(100 - buyPct).toFixed(0)}%`;
  const emptyMessage =
    emptyText ?? (trades.length === 0 ? "No trades yet." : "No trade had a valid time, price and size.");

  return (
    <section className="tape" data-testid={testId} aria-label={title ?? "Trade tape"}>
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

      {rows.length === 0 ? (
        <div className="tape__empty" role="status">
          {emptyMessage}
        </div>
      ) : (
        <div className="tape__scroll">
          <table className="tape__table" role="table" aria-label={title ?? "Recent trades"}>
            <thead>
              <tr>
                <th scope="col">Time</th>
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
              {rows.map((row) => (
                <TapeRowView key={row.key} row={row} maxSize={model.maxRowSize} showNotional={showNotional} />
              ))}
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
}

function TapeRowView({ row, maxSize, showNotional }: TapeRowViewProps) {
  const sideClass = row.side ?? "none";
  const glyph = row.arrow === "up" ? "↑" : row.arrow === "down" ? "↓" : "";
  const share = maxSize > 0 ? Math.min(100, (row.size / maxSize) * 100) : 0;
  const sideName = row.side === "buy" ? "Buy" : row.side === "sell" ? "Sell" : "Unclassified";
  return (
    <tr className={`tape__row tape__row--${sideClass}${row.large ? " is-large" : ""}`} title={sideName}>
      <td className="tape__time">{formatTapeTime(row.t)}</td>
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
