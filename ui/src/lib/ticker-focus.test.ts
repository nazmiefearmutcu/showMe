import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TICKER_EDITOR_FOCUS_EVENT,
  consumeTickerEditorFocusRequest,
  focusTickerEditorInput,
  requestTickerEditorFocus,
} from "./ticker-focus";

afterEach(() => {
  // Drain any pending request so tests do not leak into each other.
  consumeTickerEditorFocusRequest();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("ticker editor focus hand-off", () => {
  it("consumes a fresh request exactly once", () => {
    requestTickerEditorFocus(1_000);
    expect(consumeTickerEditorFocusRequest(1_500)).toBe(true);
    expect(consumeTickerEditorFocusRequest(1_500)).toBe(false);
  });

  it("drops a request that is older than the five second window", () => {
    requestTickerEditorFocus(1_000);
    expect(consumeTickerEditorFocusRequest(7_000)).toBe(false);
  });

  it("broadcasts the focus event to a mounted strip", () => {
    const listener = vi.fn();
    window.addEventListener(TICKER_EDITOR_FOCUS_EVENT, listener);
    requestTickerEditorFocus();
    window.removeEventListener(TICKER_EDITOR_FOCUS_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("focuses the symbol input when it is on screen and reports a miss otherwise", () => {
    expect(focusTickerEditorInput()).toBe(false);
    document.body.innerHTML = '<input id="ticker-editor-input" />';
    expect(focusTickerEditorInput()).toBe(true);
    expect(document.activeElement?.id).toBe("ticker-editor-input");
  });
});
