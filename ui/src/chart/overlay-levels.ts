/**
 * Price levels that an overlay indicator contributes to the price auto-fit.
 *
 * Only indicators whose `levels` are denominated in price units may widen the
 * price axis. Oscillator thresholds (RSI 30/70, CCI +/-100, Williams -20/-80,
 * ...) are in indicator units; they stay out of the fit even when the user
 * has moved the oscillator onto the price pane.
 *
 * A level only widens the axis while it is on screen: when the caller passes
 * the visible bar window, a level whose bar scope (see `LevelScope`) lies
 * entirely outside that window is left out. A pivot level belongs to the
 * current period, and an auto S/R zone counts once one of its confirmed
 * touches is visible, so a zone built far back in history does not stretch
 * the axis while the user is looking at something else.
 */
import type { BarIndexWindow, LevelScope } from "./types";

/** Registry ids whose `levels` are price levels. */
export const PRICE_LEVEL_INDICATOR_IDS: ReadonlySet<string> = new Set(["pivot", "auto-sr"]);

export interface OverlayLevelEntry {
  instance: { visible: boolean; pane: string };
  def: { id: string };
  result: { levels?: readonly number[]; levelScopes?: readonly (LevelScope | undefined)[] };
}

/** True when a level with this bar scope is on screen in `win` (inclusive). */
export function scopeInWindow(scope: LevelScope | undefined, win: BarIndexWindow): boolean {
  if (!scope) return true;
  if (scope.kind === "span") return scope.to >= win.from && scope.from <= win.to;
  return scope.bars.some((b) => b >= win.from && b <= win.to);
}

/** Finite price levels of the visible price-pane overlays that carry price
 *  levels. With `win`, only levels on screen in that bar window are kept. */
export function overlayPriceLevels(
  entries: readonly OverlayLevelEntry[],
  win?: BarIndexWindow,
): number[] {
  const out: number[] = [];
  for (const { instance, def, result } of entries) {
    if (!instance.visible || instance.pane !== "overlay") continue;
    if (!PRICE_LEVEL_INDICATOR_IDS.has(def.id)) continue;
    const levels = result.levels ?? [];
    for (let i = 0; i < levels.length; i++) {
      const level = levels[i];
      if (!Number.isFinite(level)) continue;
      if (win && !scopeInWindow(result.levelScopes?.[i], win)) continue;
      out.push(level);
    }
  }
  return out;
}
