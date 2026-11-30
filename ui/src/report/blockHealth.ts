/**
 * Freshness of one report block, using the same rules as the pane health chip.
 *
 * The thresholds and age format are the desk's own (PaneHealth): a block whose as-of
 * stamp is older than PANE_STALE_AFTER_MS is STALE, an undated block is DEGRADED, and a
 * block that last answered with data inside the window is LIVE. A failed, empty or
 * unbound source is never LIVE. The function is pure: the caller passes `now`, so the
 * chip and the exported file can both say how old a value was at the moment they show it.
 */
import {
  PANE_STALE_AFTER_MS,
  paneAgeMs,
  paneAsOfIsDateOnly,
  paneStampedAt,
} from "@/lib/pane-contract-store";
import { formatTickAge } from "@/lib/tape-health";

export type BlockTier = "live" | "degraded" | "stale";

export const BLOCK_TIER_LABEL: Record<BlockTier, string> = {
  live: "LIVE",
  degraded: "DEGRADED",
  stale: "STALE",
};

export interface BlockHealth {
  tier: BlockTier;
  /** Age text such as "3m" or "2h 5m"; null when the block has no usable as-of stamp. */
  age: string | null;
  /** True when the value is older than the freshness window and must not read as current. */
  stale: boolean;
  /** One line for hovers and the exported footer. */
  summary: string;
}

/**
 * Health of a block from its as-of stamp and its state. `ok` is true only when the
 * source answered with data for these inputs.
 */
export function blockHealth(
  asOf: string | null | undefined,
  ok: boolean,
  now: number,
): BlockHealth {
  const snap = { asOf: asOf ?? undefined, receivedAt: now };
  const stamped = paneStampedAt(snap);
  if (stamped == null) {
    return {
      tier: "degraded",
      age: null,
      stale: false,
      summary: "Data DEGRADED · no as-of time reported by the source",
    };
  }
  // A bare date (a filing or a daily close) has no time of day, so the five-minute window
  // cannot judge it: it is never LIVE and never STALE by that window (pane contract rule).
  if (paneAsOfIsDateOnly(snap)) {
    return {
      tier: "degraded",
      age: null,
      stale: false,
      summary: `Data DEGRADED · as-of ${asOf} is a date only, so its freshness cannot be judged`,
    };
  }
  const ageMs = paneAgeMs(snap, now) ?? 0;
  const age = formatTickAge(ageMs);
  if (ageMs > PANE_STALE_AFTER_MS) {
    return {
      tier: "stale",
      age,
      stale: true,
      summary: `Data STALE · last as-of ${age} ago, older than ${formatTickAge(PANE_STALE_AFTER_MS)}; not current`,
    };
  }
  if (!ok) {
    return {
      tier: "degraded",
      age,
      stale: false,
      summary: `Data DEGRADED · as of ${age} ago, the latest request did not return data`,
    };
  }
  return { tier: "live", age, stale: false, summary: `Data LIVE · as of ${age} ago` };
}
