/**
 * EVTS pane — the type filter is per-pane state. It is saved under the leaf's
 * restore key, so the same pane keeps its filter after a layout is loaded
 * again, and two panes never share one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EVTSPane } from "./EVTS";
import { PaneRestoreKeyContext, paneStateKey } from "@/lib/workspace";

const future = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const ROWS = {
  data: {
    status: "ok",
    rows: [
      { date: future(5), type: "earnings", event: "Q3 earnings", status: "scheduled" },
      { date: future(9), type: "split", event: "10-for-1 split", status: "scheduled" },
    ],
  },
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "ok",
    data: ROWS,
    error: null,
    refetch: vi.fn(),
  }),
}));

const KEY = "r-eeeeeeee33333333";

function renderWithKey(key: string | null) {
  return render(
    <PaneRestoreKeyContext.Provider value={key}>
      <EVTSPane code="EVTS" symbol="NVDA" />
    </PaneRestoreKeyContext.Provider>,
  );
}

beforeEach(() => localStorage.clear());

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("EVTS pane per-pane state", () => {
  it("restores the type filter a pane had when it is rendered again with the same key", () => {
    const first = renderWithKey(KEY);
    fireEvent.click(screen.getByRole("button", { name: "earnings" }));
    expect(screen.queryByText("10-for-1 split")).toBeNull();
    first.unmount();

    renderWithKey(KEY);
    expect(screen.queryByText("10-for-1 split")).toBeNull();
    expect(screen.getByText("Q3 earnings")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "earnings" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      JSON.parse(localStorage.getItem(paneStateKey(KEY, "type-filter")) ?? "null"),
    ).toBe("earnings");
  });

  it("keeps the default filter for a pane with another key", () => {
    const first = renderWithKey(KEY);
    fireEvent.click(screen.getByRole("button", { name: "earnings" }));
    first.unmount();

    renderWithKey("r-ffffffff44444444");
    expect(screen.getByText("10-for-1 split")).toBeTruthy();
  });

  it("works without a leaf (no restore key) and stores nothing", () => {
    renderWithKey(null);
    fireEvent.click(screen.getByRole("button", { name: "earnings" }));
    expect(screen.queryByText("10-for-1 split")).toBeNull();
    expect(localStorage.length).toBe(0);
  });
});
