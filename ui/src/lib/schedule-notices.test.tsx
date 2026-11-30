/**
 * Done-notices for scheduled queries. The backend is spied; the desktop
 * notice and notification-centre entry are checked through their modules.
 */
import { renderHook, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as studio from "@/lib/agent-studio";
import * as center from "@/lib/notification-center";
import { freshOkRuns, useScheduleDoneNotices } from "./schedule-notices";

const SCHEDULE: studio.StudioSchedule = {
  id: "s1",
  agent_id: "a1",
  agent_name: "Value scout",
  query: "daily",
  interval_minutes: 60,
  enabled: true,
  created_at: "2026-11-01T00:00:00+00:00",
  last_run_at: null,
  run_count: 0,
  notify_on_done: true,
  conversation_id: null,
};

function run(id: string, status: "ok" | "error" = "ok"): studio.StudioRun {
  return {
    id,
    schedule_id: "s1",
    agent_id: "a1",
    agent_name: "Value scout",
    status,
    answered: status === "ok" ? 2 : 0,
    failed: 0,
    summary: `summary ${id}`,
    started_at: "2026-11-29T09:00:00+00:00",
    elapsed_ms: 10,
    notified: [],
  };
}

describe("freshOkRuns", () => {
  it("returns nothing without a baseline", () => {
    expect(freshOkRuns([run("r2"), run("r1")], undefined)).toEqual([]);
  });

  it("returns only successful runs newer than the baseline", () => {
    const runs = [run("r3"), run("r2", "error"), run("r1")];
    expect(freshOkRuns(runs, "r1").map((r) => r.id)).toEqual(["r3"]);
  });

  it("caps a backlog and skips failed runs", () => {
    const runs = [run("r5"), run("r4", "error"), run("r3"), run("r2"), run("r1")];
    expect(freshOkRuns(runs, "r0", 2).map((r) => r.id)).toEqual(["r5", "r3"]);
  });
});

describe("useScheduleDoneNotices", () => {
  let desktop: ReturnType<typeof vi.spyOn>;
  let runs: studio.StudioRun[];

  beforeEach(() => {
    runs = [run("r1")];
    vi.spyOn(studio, "listStudioScheduleRuns").mockImplementation(async () => runs);
    desktop = vi
      .spyOn(center, "sendDesktopNotification")
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    center.useNotificationCenter.setState({ items: [] });
  });

  it("announces a run once when two views watch the same schedule (AGENT and ASK)", async () => {
    runs = [run("r1")];
    const agent = renderHook(({ list }) => useScheduleDoneNotices(list), { initialProps: { list: [SCHEDULE] } });
    const ask = renderHook(({ list }) => useScheduleDoneNotices(list), { initialProps: { list: [SCHEDULE] } });
    await waitFor(() => expect(studio.listStudioScheduleRuns).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });
    runs = [run("r9"), run("r1")];
    agent.rerender({ list: [{ ...SCHEDULE }] });
    ask.rerender({ list: [{ ...SCHEDULE }] });
    await waitFor(() => expect(desktop).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(desktop).toHaveBeenCalledTimes(1);
  });

  it("records the first run as the baseline without announcing it", async () => {
    const { rerender } = renderHook(({ list }) => useScheduleDoneNotices(list), {
      initialProps: { list: [SCHEDULE] },
    });
    await waitFor(() => expect(studio.listStudioScheduleRuns).toHaveBeenCalled());
    rerender({ list: [{ ...SCHEDULE }] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(desktop).not.toHaveBeenCalled();
  });

  it("announces a new successful run once on the desktop and in the notification centre", async () => {
    const { rerender } = renderHook(({ list }) => useScheduleDoneNotices(list), {
      initialProps: { list: [SCHEDULE] },
    });
    await waitFor(() => expect(studio.listStudioScheduleRuns).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    runs = [run("r2"), run("r1")];
    rerender({ list: [{ ...SCHEDULE }] });
    await waitFor(() => expect(desktop).toHaveBeenCalledTimes(1));
    expect(desktop.mock.calls[0]?.[0]).toMatchObject({
      title: "Scheduled query finished · Value scout",
      body: "summary r2",
      category: "system",
    });
    expect(
      center.useNotificationCenter.getState().items.some((i) => i.id === "schedule-run-r2"),
    ).toBe(true);
    // The same run is not announced again on the next refresh.
    rerender({ list: [{ ...SCHEDULE }] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(desktop).toHaveBeenCalledTimes(1);
  });

  it("ignores schedules without notify-on-done", async () => {
    renderHook(() => useScheduleDoneNotices([{ ...SCHEDULE, notify_on_done: false }]));
    await act(async () => {
      await Promise.resolve();
    });
    expect(studio.listStudioScheduleRuns).not.toHaveBeenCalled();
    expect(desktop).not.toHaveBeenCalled();
  });
});

describe("first run of a new schedule", () => {
  let desktop: ReturnType<typeof vi.spyOn>;
  let runs: studio.StudioRun[];

  beforeEach(() => {
    runs = [];
    vi.spyOn(studio, "listStudioScheduleRuns").mockImplementation(async () => runs);
    desktop = vi.spyOn(center, "sendDesktopNotification").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    center.useNotificationCenter.setState({ items: [] });
  });

  it("announces the first successful run of a schedule that had no runs yet", async () => {
    const { rerender } = renderHook(({ list }) => useScheduleDoneNotices(list), {
      initialProps: { list: [SCHEDULE] },
    });
    await waitFor(() => expect(studio.listStudioScheduleRuns).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(desktop).not.toHaveBeenCalled();
    runs = [run("r7")];
    rerender({ list: [{ ...SCHEDULE }] });
    await waitFor(() => expect(desktop).toHaveBeenCalledTimes(1));
    expect(desktop.mock.calls[0]?.[0]).toMatchObject({ body: "summary r7" });
  });
});
