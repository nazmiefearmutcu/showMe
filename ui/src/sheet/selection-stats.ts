import { isError, type Scalar } from "./values";

export interface SelectionStats {
  /** Non-empty cells (errors included), as COUNTA counts them. */
  readonly count: number;
  /** Cells holding a number. */
  readonly numeric: number;
  /** Non-empty cells that are not numbers (text, booleans). Counted, never dropped. */
  readonly nonNumeric: number;
  /** Cells holding an error value. */
  readonly errors: number;
  readonly sum: number;
  readonly average: number | null;
  readonly min: number | null;
  readonly max: number | null;
}

/** Status-bar statistics for a selection. Empty cells are ignored; text is counted separately. */
export function selectionStats(values: readonly Scalar[]): SelectionStats {
  let count = 0;
  let numeric = 0;
  let nonNumeric = 0;
  let errors = 0;
  let sum = 0;
  let min: number | null = null;
  let max: number | null = null;
  for (const v of values) {
    if (v === null) continue;
    count++;
    if (isError(v)) {
      errors++;
      continue;
    }
    if (typeof v !== "number") {
      nonNumeric++;
      continue;
    }
    numeric++;
    sum += v;
    min = min === null || v < min ? v : min;
    max = max === null || v > max ? v : max;
  }
  return {
    count,
    numeric,
    nonNumeric,
    errors,
    sum,
    average: numeric > 0 ? sum / numeric : null,
    min,
    max,
  };
}
