/**
 * One-shot hand-off from another pane into the Data Explorer (DEXP).
 *
 * A pane (for example BTMM's currency strip) queues one series reference, then opens DEXP.
 * DEXP reads it once when it mounts, adds it to its selection and clears it. The value lives
 * in sessionStorage, so it never persists across sessions, and every access is wrapped so a
 * blocked or unavailable store degrades to "no hand-off" instead of an error.
 */

export const EXPLORER_HANDOFF_KEY = "showme.dexp-handoff";
/** Fired on window after a hand-off is queued, so an Explorer that is already open can take it. */
export const EXPLORER_HANDOFF_EVENT = "showme:explorer-handoff";

export interface ExplorerHandoff {
  provider: string;
  seriesId: string;
  label?: string | null;
  unit?: string | null;
}

/** Queues one series for the Data Explorer to add on its next mount. */
export function queueExplorerSeries(handoff: ExplorerHandoff): void {
  try {
    sessionStorage.setItem(EXPLORER_HANDOFF_KEY, JSON.stringify(handoff));
  } catch {
    // Storage blocked: the explorer still opens, just without the pre-added series.
  }
  try {
    window.dispatchEvent(new Event(EXPLORER_HANDOFF_EVENT));
  } catch {
    // No window event support: an Explorer mounted later still reads the stored hand-off.
  }
}

function isHandoff(value: unknown): value is ExplorerHandoff {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.provider === "string" && typeof v.seriesId === "string";
}

/** The queued series, if any, without consuming it. */
export function peekExplorerHandoff(): ExplorerHandoff | null {
  try {
    const raw = sessionStorage.getItem(EXPLORER_HANDOFF_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isHandoff(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Removes the queued series once the explorer has taken it. */
export function clearExplorerHandoff(): void {
  try {
    sessionStorage.removeItem(EXPLORER_HANDOFF_KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
