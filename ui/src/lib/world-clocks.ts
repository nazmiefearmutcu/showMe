/**
 * World clocks for the Statusbar (NY / LON / TOK).
 *
 * Pure clock math on top of Intl. No network, no state: the caller passes the
 * current instant (the Statusbar's existing 1 Hz tick). If the runtime cannot
 * resolve a zone the clock shows an em dash, never a guessed time.
 */

export interface WorldClock {
  /** Short city code shown in the bar. */
  label: string;
  /** IANA zone used for the lookup. */
  timeZone: string;
  /** Formatted HH:MM:SS, or "—" when the zone could not be resolved. */
  time: string;
}

export const WORLD_CLOCK_ZONES: ReadonlyArray<{ label: string; timeZone: string }> = [
  { label: "NY", timeZone: "America/New_York" },
  { label: "LON", timeZone: "Europe/London" },
  { label: "TOK", timeZone: "Asia/Tokyo" },
];

export function formatWorldClock(at: Date, timeZone: string): string {
  if (Number.isNaN(at.getTime())) return "—";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(at);
  } catch {
    return "—";
  }
}

export function worldClocks(at: Date): WorldClock[] {
  return WORLD_CLOCK_ZONES.map((z) => ({
    label: z.label,
    timeZone: z.timeZone,
    time: formatWorldClock(at, z.timeZone),
  }));
}
