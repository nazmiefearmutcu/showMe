/**
 * The bell's settings say where desktop notifications exist. In the browser
 * they cannot be turned on, and the panel says so instead of accepting a
 * switch that does nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useNotificationCenter } from "@/lib/notification-center";

const tauri = vi.hoisted(() => ({ inTauri: false }));

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: () => tauri.inTauri,
}));
vi.mock("@/lib/alert-feed", () => ({ startAlertFeed: () => () => undefined }));

import { NotificationBell } from "./NotificationBell";

beforeEach(() => {
  localStorage.clear();
  tauri.inTauri = false;
  useNotificationCenter.setState({
    items: [],
    switches: { alerts: true, fills: true, news: true, system: true },
    desktop: { alerts: true, fills: true, news: false, system: false },
  });
});
afterEach(() => cleanup());

function openSettings() {
  render(<NotificationBell />);
  fireEvent.click(screen.getByTestId("notification-bell"));
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
}

describe("NotificationBell desktop settings", () => {
  it("explains that desktop notifications need the desktop app and disables the switches", () => {
    openSettings();
    expect(screen.getByText("Desktop notifications are available in the desktop app")).toBeTruthy();
    const group = screen.getByRole("group", { name: "Desktop notification" });
    const boxes = group.querySelectorAll("input[type=checkbox]");
    expect(boxes.length).toBe(4);
    boxes.forEach((box) => expect((box as HTMLInputElement).disabled).toBe(true));
  });

  it("offers the per-category switches in the desktop app", () => {
    tauri.inTauri = true;
    openSettings();
    expect(
      screen.getByText("Desktop notification while the window is in the background"),
    ).toBeTruthy();
    const group = screen.getByRole("group", { name: "Desktop notification" });
    const alerts = group.querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(alerts.disabled).toBe(false);
    expect(alerts.checked).toBe(true);
    fireEvent.click(alerts);
    expect(useNotificationCenter.getState().desktop.alerts).toBe(false);
  });

  it("keeps history and desktop switches apart", () => {
    openSettings();
    const history = screen.getByRole("group", { name: "Keep in history" });
    expect(history.querySelectorAll("input[type=checkbox]").length).toBe(4);
    expect(useNotificationCenter.getState().switches.news).toBe(true);
  });
});
