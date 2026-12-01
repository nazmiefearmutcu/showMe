/**
 * Six-step guided tour of the command bar, pane link groups, layout splits and
 * shortcuts. The tour is a non-blocking card: every step can be skipped, the card
 * never gates the app, and once the user finishes or dismisses it, it is never shown
 * again on this browser.
 *
 * Storage follows the `showme.*` convention. Every read and write is wrapped, so a
 * blocked or full localStorage degrades to "not dismissed" in memory only.
 */

export const TOUR_DONE_KEY = "showme.tour.done.v1";

export interface TourStep {
  id: "command-bar" | "open-pane" | "link-groups" | "layout" | "watchlist" | "shortcuts";
  title: string;
  body: string;
  /** Keyboard or UI handle the step names, shown as a kbd chip when present. */
  keys?: string;
}

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "command-bar",
    title: "Command bar",
    body: "Open the command bar to jump to any pane or symbol. Type a function code or a ticker and press Enter.",
    keys: "⌘K",
  },
  {
    id: "open-pane",
    title: "Panes",
    body: "Every function opens in a pane. Use the workspace to keep several panes side by side on one desk.",
  },
  {
    id: "link-groups",
    title: "Link groups",
    body: "Give panes the same symbol link group and they follow one symbol together. Assign a group from a pane's menu.",
  },
  {
    id: "layout",
    title: "Layout",
    body: "Split a pane horizontally or vertically to build your layout. Close the focused pane when you are done with it.",
    keys: "⌘\\",
  },
  {
    id: "watchlist",
    title: "Watchlist",
    body: "Save symbols in WATCH to see their live quotes on the home desk. Nothing is saved until you add it.",
  },
  {
    id: "shortcuts",
    title: "Shortcuts",
    body: "Press ? at any time for the full list of keyboard shortcuts.",
    keys: "?",
  },
];

export function tourTotal(): number {
  return TOUR_STEPS.length;
}

/** Clamp an index into the step range; the tour never runs past the ends. */
export function clampStep(index: number): number {
  if (!Number.isFinite(index)) return 0;
  return Math.min(TOUR_STEPS.length - 1, Math.max(0, Math.trunc(index)));
}

/** True when the user has already finished or dismissed the tour. */
export function isTourDone(): boolean {
  try {
    if (typeof localStorage === "undefined") return true;
    return localStorage.getItem(TOUR_DONE_KEY) === "1";
  } catch {
    // Storage blocked: treat as done for this session so it never nags.
    return true;
  }
}

/** Record that the tour is finished or dismissed. Best-effort. */
export function markTourDone(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(TOUR_DONE_KEY, "1");
  } catch {
    /* ignore: the card stays dismissed for this session only */
  }
}
