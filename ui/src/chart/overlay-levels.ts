/**
 * Price levels that an overlay indicator contributes to the price auto-fit.
 *
 * Only indicators whose `levels` are denominated in price units may widen the
 * price axis. Oscillator thresholds (RSI 30/70, CCI +/-100, Williams -20/-80,
 * ...) are in indicator units; they stay out of the fit even when the user
 * has moved the oscillator onto the price pane.
 */

/** Registry ids whose `levels` are price levels. */
export const PRICE_LEVEL_INDICATOR_IDS: ReadonlySet<string> = new Set(["pivot", "auto-sr"]);

export interface OverlayLevelEntry {
  instance: { visible: boolean; pane: string };
  def: { id: string };
  result: { levels?: readonly number[] };
}

/** Finite price levels of the visible price-pane overlays that carry price levels. */
export function overlayPriceLevels(entries: readonly OverlayLevelEntry[]): number[] {
  const out: number[] = [];
  for (const { instance, def, result } of entries) {
    if (!instance.visible || instance.pane !== "overlay") continue;
    if (!PRICE_LEVEL_INDICATOR_IDS.has(def.id)) continue;
    for (const level of result.levels ?? []) {
      if (Number.isFinite(level)) out.push(level);
    }
  }
  return out;
}
