/**
 * GOAL -> PORT_OPT hand-off ("optimise for return").
 *
 * GOAL works out the annual return that would take today's savings to the goal with
 * no new saving. The hand-off carries that figure and the horizon to the optimiser in
 * session storage (per tab, cleared on request), and the optimiser shows the lowest-
 * volatility frontier point that reaches it. Nothing is recommended: the optimiser's
 * returns are its own annualised estimates.
 *
 * Storage is wrapped in try/catch: a blocked store means no hand-off, and the pane says so.
 */

export const GOAL_HANDOFF_KEY = "showme.goal.handoff";

export interface GoalHandoff {
  source: "GOAL";
  /** Annual return (fraction) that reaches the goal from current savings with no new saving. */
  targetReturn: number;
  /** Years from today to the goal date. */
  horizonYears: number;
  /** Goal in nominal terms at the goal date, when known. */
  goalNominal: number | null;
  /** Data date of the GOAL run (YYYY-MM-DD), when known. */
  asOf: string | null;
}

export interface FrontierLike {
  vol: number;
  ret: number;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Store the hand-off for the optimiser. Returns false when storage is unavailable. */
export function writeGoalHandoff(handoff: GoalHandoff): boolean {
  try {
    window.sessionStorage.setItem(GOAL_HANDOFF_KEY, JSON.stringify(handoff));
    return true;
  } catch {
    return false;
  }
}

/** Read and validate the stored hand-off. Anything malformed is treated as absent. */
export function readGoalHandoff(): GoalHandoff | null {
  try {
    const raw = window.sessionStorage.getItem(GOAL_HANDOFF_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GoalHandoff> | null;
    if (!parsed || parsed.source !== "GOAL") return null;
    const targetReturn = finiteOrNull(parsed.targetReturn);
    const horizonYears = finiteOrNull(parsed.horizonYears);
    if (targetReturn === null || horizonYears === null || horizonYears < 0) return null;
    return {
      source: "GOAL",
      targetReturn,
      horizonYears,
      goalNominal: finiteOrNull(parsed.goalNominal),
      asOf: typeof parsed.asOf === "string" ? parsed.asOf : null,
    };
  } catch {
    return null;
  }
}

/** Remove the stored hand-off. Silent when storage is unavailable. */
export function clearGoalHandoff(): void {
  try {
    window.sessionStorage.removeItem(GOAL_HANDOFF_KEY);
  } catch {
    // Nothing to clear when storage is blocked.
  }
}

/**
 * Lowest-volatility frontier point whose return reaches the target. Points with a
 * non-finite vol or return are ignored; null when no point reaches the target.
 */
export function frontierPointAtTarget(
  points: readonly FrontierLike[],
  target: number,
): FrontierLike | null {
  let best: FrontierLike | null = null;
  for (const p of points) {
    if (!Number.isFinite(p.vol) || !Number.isFinite(p.ret)) continue;
    if (p.ret < target) continue;
    if (best === null || p.vol < best.vol || (p.vol === best.vol && p.ret > best.ret))
      best = p;
  }
  return best;
}

/** Highest return on the frontier, or null when there are no finite points. */
export function frontierMaxReturn(points: readonly FrontierLike[]): number | null {
  let max: number | null = null;
  for (const p of points) {
    if (!Number.isFinite(p.ret)) continue;
    if (max === null || p.ret > max) max = p.ret;
  }
  return max;
}
