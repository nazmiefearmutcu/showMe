/**
 * Focus hand-off for the ticker symbol editor.
 *
 * The palette's "Edit ticker symbols" verb may run while Home is not mounted,
 * so a request is both broadcast as an event (for a mounted strip) and kept
 * as a short-lived pending flag (for a strip that mounts a moment later).
 * The flag expires so a stale request never steals focus much later.
 */
export const TICKER_EDITOR_FOCUS_EVENT = "showme:focus-ticker-editor";
export const TICKER_EDITOR_INPUT_ID = "ticker-editor-input";
const PENDING_TTL_MS = 5_000;

let pendingAt: number | null = null;

export function requestTickerEditorFocus(now: number = Date.now()): void {
  pendingAt = now;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(TICKER_EDITOR_FOCUS_EVENT));
  }
}

/** True once per request (within the TTL); clears the pending flag. */
export function consumeTickerEditorFocusRequest(now: number = Date.now()): boolean {
  if (pendingAt == null) return false;
  const fresh = now - pendingAt <= PENDING_TTL_MS;
  pendingAt = null;
  return fresh;
}

/** Move keyboard focus to the ticker symbol input, if it is on screen. */
export function focusTickerEditorInput(): boolean {
  if (typeof document === "undefined") return false;
  const input = document.getElementById(TICKER_EDITOR_INPUT_ID);
  if (!(input instanceof HTMLInputElement)) return false;
  input.focus();
  return true;
}
