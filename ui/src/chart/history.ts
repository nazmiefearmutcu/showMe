/**
 * showMe chart engine — series bookkeeping for a chart that keeps history.
 *
 * The chart polls only the newest bars, but the user can scroll back through
 * older pages and park the newest bar anywhere in the plot (a right margin).
 * These pure helpers keep three things straight:
 *
 *   - `mergeLatestBars`  a poll result replaces the tail without dropping
 *                        the older pages already loaded;
 *   - `prependOlderBars` a history page is spliced in front, and the caller
 *                        learns how far every bar index moved;
 *   - `followShift`      when new bars arrive while the newest bar is on
 *                        screen, the view advances by the same number of
 *                        bars — the right margin the user set is preserved
 *                        instead of the last candle being re-pinned to the
 *                        right edge;
 *   - `clampPanRange`    a pan can run into the future or the past, but
 *                        never loses the series off-screen entirely.
 */
import type { Bar } from "./types";

/** Bars requested per history page. */
export const HISTORY_PAGE = 500;
/** Request a page when the view's left edge is within this many bars of the oldest one. */
export const HISTORY_EDGE_BARS = 24;
/** Bars kept in memory; older pages stop loading past this. */
export const HISTORY_MAX_BARS = 6000;

/**
 * Splice a poll result (the newest bars) onto what is already loaded. Bars
 * older than the poll window are kept; everything the poll covers is taken
 * from the poll (the forming bar keeps updating). An empty poll result is
 * returned as is — the caller shows the provider's reason, not stale bars.
 */
export function mergeLatestBars(prev: Bar[], next: Bar[]): Bar[] {
  if (next.length === 0 || prev.length === 0) return next;
  const firstNew = next[0].t;
  if (prev[0].t >= firstNew) return next;
  /* binary search: first index of prev with t >= firstNew */
  let lo = 0;
  let hi = prev.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prev[mid].t < firstNew) lo = mid + 1;
    else hi = mid;
  }
  return prev.slice(0, lo).concat(next);
}

/**
 * Put a history page in front of the loaded series. Only bars strictly
 * older than the current first bar are used (a server without paging
 * support answers with the newest bars again — that adds nothing).
 * `added` is how far every existing bar index moved to the right.
 */
export function prependOlderBars(
  current: Bar[],
  page: Bar[],
): { bars: Bar[]; added: number } {
  if (current.length === 0 || page.length === 0) return { bars: current, added: 0 };
  const first = current[0].t;
  const older = page
    .filter((b) => Number.isFinite(b.t) && b.t < first)
    .sort((a, b) => a.t - b.t);
  if (older.length === 0) return { bars: current, added: 0 };
  return { bars: older.concat(current), added: older.length };
}

/**
 * Bars to advance the view by after the series grew at its tail. The view
 * follows only when the newest bar was inside (or left of) the visible
 * window's right edge — i.e. the user is watching the live edge, with
 * whatever right margin they chose. A view parked in history stays put.
 */
export function followShift(prevLast: number, newLast: number, viewTo: number): number {
  if (!Number.isFinite(prevLast) || !Number.isFinite(newLast) || !Number.isFinite(viewTo)) {
    return 0;
  }
  const grown = newLast - prevLast;
  if (grown <= 0 || prevLast < 0) return 0;
  return viewTo >= prevLast - 0.5 ? grown : 0;
}

/**
 * Keep a slice of the series on screen while panning. Returns the corrected
 * range, or null when the range is already fine. At least a tenth of the
 * window (two bars minimum) stays covered by bars on either side.
 */
export function clampPanRange(
  from: number,
  to: number,
  barCount: number,
): { from: number; to: number } | null {
  if (!Number.isFinite(from) || !Number.isFinite(to) || barCount <= 0) return null;
  const span = to - from;
  if (!(span > 0)) return null;
  const last = barCount - 1;
  const keep = Math.min(Math.max(2, span * 0.1), Math.max(0, last));
  if (from > last - keep) return { from: last - keep, to: last - keep + span };
  if (to < keep) return { from: keep - span, to: keep };
  return null;
}
