/**
 * Keeps desktop and notification-centre notices for finished scheduled queries
 * working while the app is open, whether or not AGENT or ASK is on screen.
 *
 * Mounted once in the titlebar. It re-reads the schedule list every 30 s (the
 * same cadence the panes use) and hands it to useScheduleDoneNotices. It renders
 * nothing. A failed read is skipped and retried on the next tick.
 */
import { useEffect, useState } from "react";
import { type StudioSchedule, listStudioSchedules } from "@/lib/agent-studio";
import { useScheduleDoneNotices } from "@/lib/schedule-notices";

export const SCHEDULE_NOTICE_REFRESH_MS = 30_000;

export function ScheduleNoticeWatcher() {
  const [schedules, setSchedules] = useState<StudioSchedule[]>([]);

  useEffect(() => {
    let alive = true;
    const load = () => {
      listStudioSchedules().then(
        (rows) => {
          if (alive) setSchedules(rows);
        },
        () => undefined,
      );
    };
    load();
    const handle = window.setInterval(load, SCHEDULE_NOTICE_REFRESH_MS);
    return () => {
      alive = false;
      window.clearInterval(handle);
    };
  }, []);

  useScheduleDoneNotices(schedules);
  return null;
}
