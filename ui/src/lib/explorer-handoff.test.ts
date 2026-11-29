import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EXPLORER_HANDOFF_KEY,
  clearExplorerHandoff,
  peekExplorerHandoff,
  queueExplorerSeries,
} from "./explorer-handoff";

beforeEach(() => window.sessionStorage.clear());
afterEach(() => window.sessionStorage.clear());

describe("explorer hand-off", () => {
  it("queues one series, peeks it without consuming it, and clears it", () => {
    queueExplorerSeries({ provider: "fred", seriesId: "DFF", label: "EFFR", unit: "%" });
    expect(peekExplorerHandoff()).toEqual({
      provider: "fred",
      seriesId: "DFF",
      label: "EFFR",
      unit: "%",
    });
    expect(peekExplorerHandoff()?.seriesId).toBe("DFF");
    clearExplorerHandoff();
    expect(peekExplorerHandoff()).toBeNull();
  });

  it("ignores a stored value that is not a series reference", () => {
    window.sessionStorage.setItem(EXPLORER_HANDOFF_KEY, JSON.stringify({ provider: 3 }));
    expect(peekExplorerHandoff()).toBeNull();
    window.sessionStorage.setItem(EXPLORER_HANDOFF_KEY, "{not json");
    expect(peekExplorerHandoff()).toBeNull();
  });
});
