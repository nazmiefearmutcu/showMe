/**
 * The titlebar watcher reads the schedule list on its own, so notices do not
 * depend on AGENT or ASK being open. The backend is spied; nothing is fetched.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as studio from "@/lib/agent-studio";
import * as center from "@/lib/notification-center";
import { ScheduleNoticeWatcher } from "./ScheduleNoticeWatcher";

const SCHEDULE: studio.StudioSchedule = {
  id: "watch-1",
  agent_id: "a1",
  agent_name: "Macro watch",
  query: "daily",
  interval_minutes: 60,
  enabled: true,
  created_at: "2026-11-01T00:00:00+00:00",
  last_run_at: null,
  run_count: 0,
  notify_on_done: true,
  conversation_id: null,
};

describe("ScheduleNoticeWatcher", () => {
  beforeEach(() => {
    vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([SCHEDULE]);
    vi.spyOn(studio, "listStudioScheduleRuns").mockResolvedValue([]);
    vi.spyOn(center, "sendDesktopNotification").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("reads the schedules on mount without any pane open and renders nothing", async () => {
    const { container } = render(<ScheduleNoticeWatcher />);
    await waitFor(() => expect(studio.listStudioSchedules).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(studio.listStudioScheduleRuns).toHaveBeenCalledWith("watch-1"),
    );
    expect(container.innerHTML).toBe("");
  });

  it("keeps the shell alive when the hook is handed something that is not a list", async () => {
    // A malformed read used to reach useScheduleDoneNotices as undefined and crash the app.
    vi.mocked(studio.listStudioSchedules).mockResolvedValueOnce(
      undefined as unknown as studio.StudioSchedule[],
    );
    const { container } = render(<ScheduleNoticeWatcher />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.innerHTML).toBe("");
    expect(center.sendDesktopNotification).not.toHaveBeenCalled();
  });

  it("survives a failed schedule read without announcing anything", async () => {
    vi.mocked(studio.listStudioSchedules).mockRejectedValueOnce(new Error("sidecar down"));
    render(<ScheduleNoticeWatcher />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(center.sendDesktopNotification).not.toHaveBeenCalled();
  });
});
