/**
 * DepthLadder — two-sided order-book ladder with cumulative depth.
 *
 * Asks sit above a spread row (best ask next to the seam), bids below it.
 * Each row shows price, size and the running cumulative total; a bar behind
 * the row is scaled to the deepest cumulative side, so the two sides are
 * directly comparable. Price decimals follow the market's tick size. Rows
 * can be picked (click or Enter) to hand a price to a ticket; without
 * `onPickPrice` the ladder is read-only.
 *
 * Pure helpers (`sanitizeLadder`, `cumulateLadder`, `ladderDecimals`) carry
 * the maths and are unit-tested on their own. Missing values are never
 * drawn as zero: an empty side renders as an explicit empty row.
 */
import { useMemo } from "react";
import "./DepthLadder.css";

export interface DepthLadderLevel {
  price: number;
  size: number;
}

export interface CumulativeLevel extends DepthLadderLevel {
  /** Running size from the best price outward (inclusive). */
  cum: number;
}

export interface DepthLadderProps {
  /** Best bid first (highest price first). Unsorted input is re-sorted. */
  bids: readonly DepthLadderLevel[];
  /** Best ask first (lowest price first). Unsorted input is re-sorted. */
  asks: readonly DepthLadderLevel[];
  /** Tick size; drives price decimals when `priceDecimals` is not given. */
  tickSize?: number | null;
  /** Explicit decimals for prices (overrides the tick). */
  priceDecimals?: number;
  /** Full price formatter (overrides the tick and priceDecimals). */
  formatPrice?: (value: number) => string;
  /** Levels shown per side, nearest the spread first. Default 10. */
  levels?: number;
  mid?: number | null;
  spread?: number | null;
  /** Extra text after the spread value, e.g. "5.26 bps". */
  spreadNote?: string | null;
  /** Formats the size column; default is compact with 2 decimals. */
  formatSize?: (value: number) => string;
  /** Called with the picked price (click or Enter/Space on a price). */
  onPickPrice?: (price: number, side: "bid" | "ask") => void;
  source?: string;
  asOf?: string | null;
  emptyText?: string;
  ariaLabel?: string;
  testId?: string;
}

/** Decimals implied by a tick: 0.01 -> 2, 0.001 -> 3. Unknown tick -> 4. */
export function ladderDecimals(tick: number | null | undefined, fallback = 4): number {
  if (tick == null || !Number.isFinite(tick) || tick <= 0 || tick > 1) return fallback;
  return Math.min(6, Math.max(0, Math.round(-Math.log10(tick))));
}

/** Keep finite, positive price and size levels only, best first for the side. */
export function sanitizeLadder(
  levels: readonly DepthLadderLevel[],
  side: "bid" | "ask",
): DepthLadderLevel[] {
  const out = levels
    .filter(
      (l) =>
        l != null &&
        Number.isFinite(l.price) &&
        Number.isFinite(l.size) &&
        l.price > 0 &&
        l.size > 0,
    )
    .map((l) => ({ price: l.price, size: l.size }));
  out.sort((a, b) => (side === "bid" ? b.price - a.price : a.price - b.price));
  return out;
}

/** Running cumulative size from the best level outward. */
export function cumulateLadder(levels: readonly DepthLadderLevel[]): CumulativeLevel[] {
  let running = 0;
  return levels.map((l) => {
    running += l.size;
    return { price: l.price, size: l.size, cum: running };
  });
}

const defaultSize = (v: number) =>
  v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });

export function DepthLadder({
  bids,
  asks,
  tickSize,
  priceDecimals,
  levels = 10,
  mid,
  spread,
  spreadNote,
  formatSize = defaultSize,
  formatPrice,
  onPickPrice,
  source,
  asOf,
  emptyText = "The order book is empty. No levels are shown.",
  ariaLabel = "Order-book depth ladder",
  testId,
}: DepthLadderProps) {
  const decimals = priceDecimals ?? ladderDecimals(tickSize);
  const px = formatPrice ?? ((v: number) => v.toFixed(decimals));
  const model = useMemo(() => {
    const bidCum = cumulateLadder(sanitizeLadder(bids, "bid"));
    const askCum = cumulateLadder(sanitizeLadder(asks, "ask"));
    const deepest = Math.max(
      bidCum.length ? bidCum[bidCum.length - 1].cum : 0,
      askCum.length ? askCum[askCum.length - 1].cum : 0,
    );
    const limit = Math.max(1, Math.floor(levels));
    return {
      bidRows: bidCum.slice(0, limit),
      askRows: askCum.slice(0, limit),
      deepest,
    };
  }, [bids, asks, levels]);

  const hasLevels = model.bidRows.length > 0 || model.askRows.length > 0;
  const asOfMs = asOf ? Date.parse(asOf) : Number.NaN;
  // An unparseable timestamp is omitted rather than shown as "Invalid Date".
  const asOfText = Number.isFinite(asOfMs) ? new Date(asOfMs).toLocaleTimeString() : null;
  const pct = (cum: number) =>
    model.deepest > 0 ? Math.max(1.5, Math.min(100, (cum / model.deepest) * 100)) : 0;
  const pick = (price: number, side: "bid" | "ask") => onPickPrice?.(price, side);

  if (!hasLevels) {
    return (
      <div className="depth-ladder depth-ladder--empty" data-testid={testId} role="status">
        {emptyText}
      </div>
    );
  }

  const renderRow = (lvl: CumulativeLevel, side: "bid" | "ask", index: number) => (
    <tr
      key={`${side}-${index}`}
      className={`depth-ladder__row depth-ladder__row--${side}`}
    >
      <td className="depth-ladder__price num">
        {onPickPrice ? (
          <button
            type="button"
            className="depth-ladder__pick"
            aria-label={`Use ${side === "bid" ? "bid" : "ask"} price ${px(lvl.price)}`}
            onClick={() => pick(lvl.price, side)}
          >
            {px(lvl.price)}
          </button>
        ) : (
          px(lvl.price)
        )}
      </td>
      <td className="depth-ladder__size num">{formatSize(lvl.size)}</td>
      <td className="depth-ladder__total num">
        <span
          className="depth-ladder__bar"
          aria-hidden="true"
          style={{ width: `${pct(lvl.cum).toFixed(2)}%` }}
        />
        <span className="depth-ladder__cum">{formatSize(lvl.cum)}</span>
      </td>
    </tr>
  );

  const bestAsk = model.askRows[0]?.price;
  const bestBid = model.bidRows[0]?.price;
  const midText = mid != null && Number.isFinite(mid) ? px(mid) : "—";
  const spreadText = spread != null && Number.isFinite(spread) ? px(spread) : "—";
  const seamTitle =
    bestAsk != null && bestBid != null
      ? `best bid ${px(bestBid)}, best ask ${px(bestAsk)}`
      : "one side empty";

  return (
    <section className="depth-ladder" aria-label={ariaLabel} data-testid={testId}>
      <table className="depth-ladder__table">
        <caption className="depth-ladder__caption">
          {source ? <span>{source}</span> : null}
          {asOfText ? <span> · as of {asOfText}</span> : null}
        </caption>
        <thead>
          <tr>
            <th scope="col" className="num">
              Price
            </th>
            <th scope="col" className="num">
              Size
            </th>
            <th scope="col" className="num">
              Cumulative
            </th>
          </tr>
        </thead>
        <tbody className="depth-ladder__asks">
          {[...model.askRows].reverse().map((lvl, i, all) => renderRow(lvl, "ask", all.length - 1 - i))}
        </tbody>
        <tbody>
          <tr className="depth-ladder__seam" title={seamTitle}>
            <td className="num depth-ladder__mid">
              {midText}
              <span className="depth-ladder__tag">mid</span>
            </td>
            <td colSpan={2} className="num depth-ladder__spread">
              {spreadText === "—" ? "spread —" : `${spreadText} spread`}
              {spreadNote ? <span className="depth-ladder__note"> · {spreadNote}</span> : null}
            </td>
          </tr>
        </tbody>
        <tbody className="depth-ladder__bids">
          {model.bidRows.map((lvl, i) => renderRow(lvl, "bid", i))}
        </tbody>
      </table>
    </section>
  );
}
