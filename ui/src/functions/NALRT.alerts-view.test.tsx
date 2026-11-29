/**
 * NALRT delivered-alerts view: the View control switches between the stories feed and the
 * alert settings plus delivered-alert history, and the choice is remembered.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NALRTPane } from "./NALRT";

const sidecarFetch = vi.fn();

vi.mock("./awareness/monitors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./awareness/monitors")>()),
  listNewsAlerts: async () => ({ items: [], settings: SETTINGS_FOR_ALERTS }),
}));

const SETTINGS_FOR_ALERTS = {
  monitor_hits: true,
  critical: true,
  volume_spikes: true,
  max_age_hours: 1,
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({ state: "idle", refetch: () => undefined }),
}));
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));
vi.mock("@/lib/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace")>()),
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

const SETTINGS = {
  monitor_hits: true,
  critical: true,
  volume_spikes: true,
  max_age_hours: 1,
};

describe("NALRT delivered alerts view", () => {
  beforeEach(() => {
    localStorage.clear();
    sidecarFetch.mockReset();
    sidecarFetch.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/news/alerts")) return { items: [], settings: SETTINGS };
      return {
        monitors: [],
        watches: 0,
        hits: {},
        hit_stories: 0,
        window_hours: 24,
        settings: SETTINGS,
      };
    });
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("switches to the alert settings and history and keeps the choice", async () => {
    const { unmount } = render(<NALRTPane code="NALRT" />);
    expect(screen.getByText("Importance")).toBeTruthy();

    fireEvent.click(screen.getByText("Delivered alerts"));
    expect(screen.queryByText("Importance")).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Watch matches" })).toBeTruthy(),
    );
    expect(screen.getByText(/No alerts delivered yet/)).toBeTruthy();

    unmount();
    render(<NALRTPane code="NALRT" />);
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Watch matches" })).toBeTruthy(),
    );
  });
});
