/**
 * Desktop and in-app notices for finished scheduled queries.
 *
 * A schedule with `notify_on_done` announces each new successful run once.
 * The backend already sends the run through the configured notifier channels
 * (Slack, Discord, Telegram, PagerDuty); this hook adds the native desktop
 * notice and the notification-centre entry while the app is open. The first
 * time a schedule is seen, its newest run is recorded as the baseline and
 * nothing is announced, so opening the app never replays old runs.
 */
import { useEffect, useRef } from "react";
import {
  listStudioScheduleRuns,
  type StudioRun,
  type StudioSchedule,
} from "@/lib/agent-studio";
import { sendDesktopNotification, useNotificationCenter } from "@/lib/notification-center";

/** Most announcements one check makes for one schedule, so a backlog never floods the desktop. */
export const MAX_NOTICES_PER_CHECK = 3;

/** Baseline for a schedule first seen with no runs: no run id matches it, so every later successful run is new. */
export const NO_RUN_BASELINE = "";

/**
 * Successful runs newer than `seenRunId`. Runs are newest first. With no
 * baseline (`undefined`) nothing is returned; when the baseline has scrolled
 * out of the list, the newest successful runs are returned, capped.
 */
export function freshOkRuns(
  runs: StudioRun[],
  seenRunId: string | undefined,
  max: number = MAX_NOTICES_PER_CHECK,
): StudioRun[] {
  if (seenRunId === undefined) return [];
  const fresh: StudioRun[] = [];
  for (const run of runs) {
    if (run.id === seenRunId) break;
    if (run.status === "ok") fresh.push(run);
    if (fresh.length >= max) break;
  }
  return fresh;
}

/**
 * Run ids already announced in this app session. The notice can be watched from
 * more than one mounted view (AGENT and ASK), so one run is announced once.
 */
const announcedRunIds = new Set<string>();

function announce(schedule: StudioSchedule, run: StudioRun): void {
  if (announcedRunIds.has(run.id)) return;
  announcedRunIds.add(run.id);
  const title = `Scheduled query finished · ${schedule.agent_name}`;
  const body = run.summary || `${run.answered} answered, ${run.failed} failed`;
  sendDesktopNotification({ title, body, category: "system", tone: "info" });
  useNotificationCenter.getState().notify({
    id: `schedule-run-${run.id}`,
    tone: "info",
    title,
    body,
    category: "system",
  });
}

/**
 * Watch the notify-on-done schedules and announce their new successful runs.
 * Re-checks whenever the schedule list is refreshed (the studio refreshes it
 * on a timer while open). Failed lookups are skipped, never shown as zero runs.
 */
export function useScheduleDoneNotices(schedules: StudioSchedule[]): void {
  const seen = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    let alive = true;
    const watched = (Array.isArray(schedules) ? schedules : []).filter((s) => s.notify_on_done);
    void Promise.all(
      watched.map((schedule) =>
        listStudioScheduleRuns(schedule.id).then(
          (runs) => ({ schedule, runs }),
          () => null,
        ),
      ),
    ).then((results) => {
      if (!alive) return;
      for (const result of results) {
        if (!result) continue;
        const { schedule, runs } = result;
        const baseline = seen.current.get(schedule.id);
        // A schedule with no runs yet records an empty baseline, so its first
        // real run is announced (an undefined baseline announces nothing).
        if (runs.length === 0) {
          if (baseline === undefined) seen.current.set(schedule.id, NO_RUN_BASELINE);
          continue;
        }
        for (const run of freshOkRuns(runs, baseline)) announce(schedule, run);
        seen.current.set(schedule.id, runs[0].id);
      }
    });
    return () => {
      alive = false;
    };
  }, [schedules]);
}
