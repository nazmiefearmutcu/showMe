/**
 * The NY / LON / TOK clocks are an optional Statusbar segment: shown by default,
 * hidden when the setting is off, and updated live when the setting changes.
 */
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Statusbar } from "./Statusbar";
import * as store from "@/lib/store";
import { WORLD_CLOCKS_STORAGE_KEY, writeShowWorldClocks } from "@/lib/statusbar-prefs";

vi.mock("@/lib/timezone", () => ({
  useTimezone: () => "UTC",
  formatTime: () => "00:00:00",
  timezoneOffsetLabel: () => "UTC",
  readTimezone: () => "UTC",
}));

vi.mock("@/lib/theme", () => ({
  PRESET_LABELS: { matrix: "Matrix" },
  readState: () => ({ preset: "matrix" }),
  THEME_CHANGE_EVENT: "theme-change",
}));

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(store, "useAppStore").mockImplementation(((
    selector: (s: { sidecarStatus: string; sidecarPort: number | null }) => unknown,
  ) => selector({ sidecarStatus: "healthy", sidecarPort: 58744 })) as never);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Statusbar — exchange clocks segment", () => {
  it("shows the NY, LON and TOK clocks by default", () => {
    render(<Statusbar />);
    const block = screen.getByTestId("world-clocks");
    expect(within(block).getByText("NY")).toBeInTheDocument();
    expect(within(block).getByText("LON")).toBeInTheDocument();
    expect(within(block).getByText("TOK")).toBeInTheDocument();
  });

  it("hides the clocks block when the setting is off", () => {
    localStorage.setItem(WORLD_CLOCKS_STORAGE_KEY, "off");
    render(<Statusbar />);
    expect(screen.queryByTestId("world-clocks")).toBeNull();
    // The rest of the bar (the market state) still renders.
    expect(screen.getByTestId("market-state")).toBeInTheDocument();
  });

  it("follows a toggle made while the bar is mounted", () => {
    render(<Statusbar />);
    expect(screen.getByTestId("world-clocks")).toBeInTheDocument();
    act(() => writeShowWorldClocks(false));
    expect(screen.queryByTestId("world-clocks")).toBeNull();
    act(() => writeShowWorldClocks(true));
    expect(screen.getByTestId("world-clocks")).toBeInTheDocument();
  });
});
