import "@/styles/awareness-cal.css";

/**
 * Release-state pill for one economic row (ECO and the economic rows of MEET).
 *
 * The label comes from the payload's `actual_state`. `status` is used only when
 * `actual_state` is absent. A "frozen source" pill is added when `stale` is true,
 * with `stale_note` as its title. Every pill is text, so colour is never the only cue.
 */

export interface EconStateInput {
  actual_state?: string | null;
  status?: string | null;
  stale?: boolean | null;
  stale_note?: string | null;
  actual_note?: string | null;
}

export type EconStateKind = "released" | "awaiting" | "unavailable" | "no-actual" | "other";

export interface EconState {
  kind: EconStateKind;
  label: string;
}

/** Map the payload's release state to a label. Returns null when the row carries no state at all. */
export function econState(input: EconStateInput): EconState | null {
  // A cancelled row is marked once, by CancelledPill; no release state (awaiting, no actual yet, ...) applies.
  if (typeof input.status === "string" && input.status.trim() === "cancelled") return null;
  const state = typeof input.actual_state === "string" ? input.actual_state.trim() : "";
  if (state) {
    switch (state) {
      case "released":
        return { kind: "released", label: "released" };
      case "awaiting":
        return { kind: "awaiting", label: "awaiting" };
      case "unavailable":
        return { kind: "unavailable", label: "actual unavailable" };
      case "past_no_actual":
        return { kind: "no-actual", label: "no actual yet" };
      default:
        return { kind: "other", label: state.replace(/_/g, " ") };
    }
  }
  const status = typeof input.status === "string" ? input.status.trim() : "";
  if (!status) return null;
  // A cancelled row is marked once, by CancelledPill; the release state has nothing to add.
  if (status === "cancelled") return null;
  if (status === "released" || status === "revised") return { kind: "released", label: "released" };
  if (status === "scheduled") return { kind: "awaiting", label: "awaiting" };
  return { kind: "other", label: status.replace(/_/g, " ") };
}

/** True when the row's release state says a print exists. Drives SurpriseCell visibility. */
export function econIsReleased(input: EconStateInput): boolean {
  const state = econState(input);
  return state?.kind === "released";
}

export function EconStatusPill({ row }: { row: EconStateInput }) {
  const state = econState(row);
  if (!state) return null;
  const dashed = state.kind === "unavailable" || state.kind === "no-actual";
  const classes = ["aw-state", `aw-state--${state.kind}`];
  if (dashed) classes.push("aw-state--dashed");
  return (
    <span className={classes.join(" ")} title={row.actual_note ?? undefined} data-state={state.kind}>
      {state.label}
    </span>
  );
}

/**
 * "cancelled" from the payload's `status`. Shown regardless of `actual_state`, because the
 * release pill above reads `actual_state` first and would otherwise hide the cancellation.
 */
export function CancelledPill({ status }: { status?: string | null }) {
  if (typeof status !== "string" || status.trim() !== "cancelled") return null;
  return (
    <span className="aw-state aw-state--cancelled" data-state="cancelled">
      cancelled
    </span>
  );
}

export function FrozenSourcePill({ row }: { row: EconStateInput }) {
  if (row.stale !== true) return null;
  return (
    <span
      className="aw-state aw-state--frozen aw-state--dashed"
      title={row.stale_note ?? undefined}
      data-state="frozen-source"
    >
      frozen source
    </span>
  );
}
