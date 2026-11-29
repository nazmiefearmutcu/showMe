/**
 * Shared overlay rules for the macro panes (ECST compare overlays and the DEXP
 * series list). Pure helpers: no DOM, no network.
 *
 * - Overlay candidates exclude the main series and the compare series, so each
 *   id is plotted once.
 * - Toggling is capped; a full list refuses a new id instead of dropping one.
 * - Index-100 follows the same rule everywhere: when two or more series sit on
 *   the right axis, the chart rebases every series to 100 at its first value.
 */

export const DEFAULT_MAX_OVERLAYS = 4;

export type TsAxisSide = "left" | "right";

/** Options that may be offered as overlays, minus the excluded ids (main and compare). */
export function overlayCandidates<T extends { value: string }>(
  options: readonly T[],
  excluded: readonly (string | null | undefined)[],
): T[] {
  const skip = new Set(
    excluded.filter((v): v is string => typeof v === "string" && v.length > 0),
  );
  return options.filter((option) => !skip.has(option.value));
}

/** The stored overlay ids that are still valid: a candidate, first occurrence, capped. */
export function activeOverlayIds(
  ids: readonly string[],
  candidates: readonly string[],
  max: number = DEFAULT_MAX_OVERLAYS,
): string[] {
  const allowed = new Set(candidates);
  const out: string[] = [];
  for (const id of ids) {
    if (!allowed.has(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/** Add or remove one id. A full list returns an unchanged copy (never drops an overlay silently). */
export function toggleOverlayId(
  prev: readonly string[],
  id: string,
  max: number = DEFAULT_MAX_OVERLAYS,
): string[] {
  if (prev.includes(id)) return prev.filter((x) => x !== id);
  return prev.length >= max ? [...prev] : [...prev, id];
}

export function isOverlayFull(
  active: readonly string[],
  max: number = DEFAULT_MAX_OVERLAYS,
): boolean {
  return active.length >= max;
}

/**
 * Index-100 rule shared by ECST and DEXP: rebase to 100 when more than one
 * series sits on the right axis, because one right-hand scale cannot read them.
 */
export function chooseNormalize(
  series: readonly { axis?: TsAxisSide | undefined }[],
): "none" | "index100" {
  const rightCount = series.filter((s) => s.axis === "right").length;
  return rightCount > 1 ? "index100" : "none";
}
