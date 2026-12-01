/**
 * Shared page-URL state helpers.
 *
 * A pane that wants a shared link to restore its view mirrors a few small
 * values into the page query string (for example `poly_market` and
 * `poly_tab`). Writes use `history.replaceState`, so they never add history
 * entries and never touch browser storage. Every accessor is wrapped so a
 * blocked or unavailable `window` degrades to "no URL state" instead of
 * throwing.
 *
 * Only the query string is written. Values are plain strings chosen by the
 * caller; callers must validate what they read back (an unknown value is
 * ignored, never trusted).
 */

/** Read one query parameter. Missing, empty or unreadable -> null. */
export function readUrlParam(name: string, search?: string): string | null {
  try {
    const source = search ?? (typeof window !== "undefined" ? window.location.search : "");
    const value = new URLSearchParams(source).get(name);
    return value == null || value === "" ? null : value;
  } catch {
    return null;
  }
}

/**
 * Pure: return `href` with each key set to its value, or removed when the
 * value is null. Keys whose value is already in place leave the URL unchanged.
 */
export function withUrlParams(
  href: string,
  updates: Readonly<Record<string, string | null>>,
): string {
  const url = new URL(href);
  for (const [key, value] of Object.entries(updates)) {
    if (value == null || value === "") url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  return url.href;
}

/**
 * Mirror parameters into the current page URL with `replaceState`. No-op when
 * nothing changes. Never throws; without history support the state simply
 * lives for this session.
 */
export function mirrorUrlParams(updates: Readonly<Record<string, string | null>>): void {
  try {
    if (typeof window === "undefined") return;
    const current = window.location.href;
    const next = withUrlParams(current, updates);
    if (next !== current) {
      window.history.replaceState(window.history.state, "", next);
    }
  } catch {
    /* history unavailable: the state stays in this session only */
  }
}
