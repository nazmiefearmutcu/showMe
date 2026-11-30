/**
 * Row selection for screener results. A plain click toggles one row; a Shift
 * click selects the whole run of rows between the last clicked row (the anchor)
 * and the clicked one, in the order the table shows them. Pure, so the range
 * rule is tested without rendering the grid.
 */

/**
 * Symbols from `anchor` to `target`, inclusive, in `order`. Either end absent
 * from `order` (or no anchor yet) collapses to just `target`.
 */
export function rangeSymbols(
  order: readonly string[],
  anchor: string | null,
  target: string,
): string[] {
  const to = order.indexOf(target);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  if (to < 0 || from < 0) return [target];
  const [lo, hi] = from <= to ? [from, to] : [to, from];
  return order.slice(lo, hi + 1);
}

/** Next selection after a row is clicked. Shift with an anchor adds the range; otherwise the row toggles. */
export function nextSelection(
  selected: ReadonlySet<string>,
  order: readonly string[],
  anchor: string | null,
  target: string,
  shift: boolean,
): Set<string> {
  const next = new Set(selected);
  if (shift && anchor !== null) {
    for (const symbol of rangeSymbols(order, anchor, target)) next.add(symbol);
    return next;
  }
  if (next.has(target)) next.delete(target);
  else next.add(target);
  return next;
}
