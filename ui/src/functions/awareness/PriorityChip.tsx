import { PRIORITY_LABEL, priorityOf } from "./feed-model";

/**
 * Priority label from the awareness importance score: Critical (85+), High (70+), Routine.
 * A story with no importance score is labelled Unscored; the importance meter next to it
 * shows the score itself, or nothing when the score is missing.
 */
export function PriorityChip({ importance }: { importance: number | null | undefined }) {
  const priority = priorityOf(importance);
  const score =
    typeof importance === "number" && Number.isFinite(importance)
      ? `importance ${Math.round(importance)}`
      : "importance not scored";
  return (
    <span
      className={`aw-prio aw-prio--${priority}`}
      title={`${PRIORITY_LABEL[priority]} priority, ${score}`}
    >
      {PRIORITY_LABEL[priority]}
    </span>
  );
}
