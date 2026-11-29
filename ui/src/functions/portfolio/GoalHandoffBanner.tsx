/**
 * Shown on PORT_OPT when the user arrived from GOAL with "optimise for return".
 * States the target return and horizon, the lowest-volatility frontier point that
 * reaches it, and lets the user dismiss the hand-off. No advice is given: the target
 * is a return needed by the plan, and the frontier is the optimiser's own estimate.
 */
import { useEffect, useState } from "react";
import { formatPercent } from "@/lib/format";
import {
  clearGoalHandoff,
  frontierMaxReturn,
  frontierPointAtTarget,
  readGoalHandoff,
  type FrontierLike,
  type GoalHandoff,
} from "../goal-handoff";

const PCT = { fromFraction: true, digits: 1 } as const;

export function GoalHandoffBanner({ points }: { points: readonly FrontierLike[] }) {
  // Read once on mount: the hand-off belongs to the navigation that opened this pane.
  const [handoff, setHandoff] = useState<GoalHandoff | null>(() => readGoalHandoff());
  // One-shot: once shown, the stored hand-off is consumed so a later visit to PORT_OPT does not
  // bring back an old target. A remount in the same visit finds nothing and shows no banner.
  useEffect(() => {
    if (handoff) clearGoalHandoff();
  }, [handoff]);
  if (!handoff) return null;

  const target = handoff.targetReturn;
  const hit = frontierPointAtTarget(points, target);
  const best = frontierMaxReturn(points);
  const dismiss = () => {
    clearGoalHandoff();
    setHandoff(null);
  };

  let outcome: string;
  if (points.length === 0) {
    outcome = "The efficient frontier is not loaded yet.";
  } else if (hit) {
    outcome = `Lowest-volatility frontier point at or above it: return ${formatPercent(hit.ret, PCT)}, volatility ${formatPercent(hit.vol, PCT)}.`;
  } else {
    outcome = `No frontier point reaches it. The highest frontier return is ${formatPercent(best, PCT)}.`;
  }

  return (
    <section
      role="status"
      aria-label="GOAL hand-off"
      className="portfolio-analytics-goal-handoff"
      style={{
        border: "1px solid var(--border-subtle)",
        borderRadius: 6,
        padding: "8px 10px",
        marginBottom: 8,
        fontSize: 12,
        display: "grid",
        gap: 4,
        background: "var(--surface-1)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          gap: 8,
          alignItems: "baseline",
        }}
      >
        <strong>From GOAL: return needed for the goal</strong>
        <button type="button" onClick={dismiss} aria-label="Clear GOAL hand-off">
          Clear
        </button>
      </div>
      <span>
        {`Target ${formatPercent(target, PCT)} a year over ${handoff.horizonYears} years, from current savings with no new saving.`}
        {handoff.goalNominal !== null
          ? ` Goal ${Math.round(handoff.goalNominal).toLocaleString("en-US")} nominal.`
          : ""}
        {handoff.asOf ? ` GOAL as of ${handoff.asOf}.` : ""}
      </span>
      <span style={{ color: "var(--text-mute)" }}>{outcome}</span>
      <span style={{ color: "var(--text-mute)" }}>
        Frontier returns are the optimiser&apos;s annualised estimates, not a forecast.
      </span>
    </section>
  );
}

export default GoalHandoffBanner;
