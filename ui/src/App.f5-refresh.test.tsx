/**
 * F5 refreshes every active live pane instead of reloading the webview.
 * Only a bare F5 is handled: Ctrl/Cmd/Alt/Shift+F5 keep their default behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "sidecar_port") return { port: null };
    return undefined;
  }),
  listen: vi.fn(async () => () => undefined),
  emit: vi.fn(async () => undefined),
  isInTauri: () => false,
}));

const refresh = vi.hoisted(() => ({
  refreshAllPanes: vi.fn(() => ({ refreshed: 0, skipped: 0 })),
}));
vi.mock("./lib/refresh-all", () => refresh);

import App from "./App";
import { useAppStore } from "@/lib/store";
import { useWorkspace, leaf } from "@/lib/workspace";

beforeEach(() => {
  window.location.hash = "#/";
  refresh.refreshAllPanes.mockClear();
  useAppStore.setState({
    paletteOpen: false,
    sidebarVisible: true,
    functionIndex: [],
    sidecarStatus: "stub",
  });
  useWorkspace.setState({ tree: leaf("HOME"), focusedId: "HOME" });
});

afterEach(() => cleanup());

function pressKey(init: { key: string; ctrlKey?: boolean }): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { cancelable: true, ...init });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

describe("F5 global refresh", () => {
  it("F5 refreshes all panes and prevents the webview reload", async () => {
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    const event = pressKey({ key: "F5" });
    expect(refresh.refreshAllPanes).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("Ctrl+F5 is left alone", async () => {
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    const event = pressKey({ key: "F5", ctrlKey: true });
    expect(refresh.refreshAllPanes).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});
