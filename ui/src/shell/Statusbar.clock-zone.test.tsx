/**
 * The status bar clock toggles UTC and local on click. The choice is the
 * same persisted "clock-zone" value the status clock tile uses, so a toggle
 * in either place moves both without a reload.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Statusbar } from "./Statusbar";
import * as store from "@/lib/store";
import {
  CLOCK_ZONE_DEFAULT,
  widgetStorageKey,
  writeWidgetValue,
} from "@/panes/welcome-grid/widgets/widget-storage";

vi.mock("@/lib/timezone", () => ({
  useTimezone: () => "Europe/Istanbul",
  formatTime: (_value: unknown, opts?: { tz?: string }) => `T(${opts?.tz})`,
  timezoneOffsetLabel: () => "UTC+3",
  readTimezone: () => "Europe/Istanbul",
}));

vi.mock("@/lib/theme", () => ({
  PRESET_LABELS: { matrix: "Matrix" },
  readState: () => ({ preset: "matrix" }),
  THEME_CHANGE_EVENT: "theme-change",
}));

const KEY = widgetStorageKey("clock-zone");

beforeEach(() => {
  window.localStorage.clear();
  vi.spyOn(store, "useAppStore").mockImplementation(((
    selector: (s: { sidecarStatus: string; sidecarPort: number | null }) => unknown,
  ) => selector({ sidecarStatus: "healthy", sidecarPort: 58744 })) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("Statusbar clock — UTC / local toggle", () => {
  it("starts on the shared default (UTC) and toggles to the display timezone on click", () => {
    render(<Statusbar />);
    const clock = screen.getByTestId("statusbar-clock");
    expect(CLOCK_ZONE_DEFAULT).toBe("utc");
    expect(clock).toHaveAttribute("data-zone", "utc");
    expect(clock).toHaveTextContent("T(UTC) UTC");

    fireEvent.click(clock);
    expect(clock).toHaveAttribute("data-zone", "local");
    expect(clock).toHaveTextContent("T(Europe/Istanbul) UTC+3");
    expect(
      screen.getByRole("button", { name: "Clock in local time. Switch to UTC" }),
    ).toBeInTheDocument();
  });

  it("persists the choice under the shared clock-zone key", () => {
    render(<Statusbar />);
    fireEvent.click(screen.getByTestId("statusbar-clock"));
    expect(window.localStorage.getItem(KEY)).toBe('"local"');
  });

  it("reads a previously saved UTC choice on mount", () => {
    window.localStorage.setItem(KEY, '"utc"');
    render(<Statusbar />);
    expect(screen.getByTestId("statusbar-clock")).toHaveTextContent("T(UTC) UTC");
  });

  it("follows a choice made elsewhere (the status clock tile) without a reload", () => {
    render(<Statusbar />);
    expect(screen.getByTestId("statusbar-clock")).toHaveAttribute("data-zone", "utc");
    act(() => {
      writeWidgetValue("clock-zone", "local");
    });
    expect(screen.getByTestId("statusbar-clock")).toHaveAttribute("data-zone", "local");
  });

  it("ignores writes to other keys", () => {
    render(<Statusbar />);
    act(() => {
      writeWidgetValue("some-other-key", "local");
    });
    expect(screen.getByTestId("statusbar-clock")).toHaveAttribute("data-zone", "utc");
  });
});
