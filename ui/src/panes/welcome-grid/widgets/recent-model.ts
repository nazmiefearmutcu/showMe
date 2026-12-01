/**
 * Pure selection rules for the home-grid recent-notes and recent-files tiles.
 * Both lists are built from the NOTE and FILES function payloads, which are
 * local stores on this device. Nothing here invents rows: a missing timestamp
 * sorts last and is never shown as a date.
 */
import type { NoteRow } from "@/functions/notesfiles/notes-model";

export const RECENT_NOTES_LIMIT = 5;
export const RECENT_FILES_LIMIT = 8;

export interface ManagedFileRow {
  name: string;
  type: string;
  source: string;
  size_bytes: number | null;
  added: string | null;
  modified: string | null;
}

/** Epoch ms of an ISO timestamp, or null when it is missing or unparseable. */
export function timestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Newest first; a missing timestamp sorts after every dated row. */
function newestFirst(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

/**
 * Latest notes for the tile: archived notes are excluded, favourites come first,
 * then the most recently updated. Capped at `limit`.
 */
export function recentNotes(
  rows: readonly NoteRow[] | undefined | null,
  limit: number = RECENT_NOTES_LIMIT,
): NoteRow[] {
  if (!rows) return [];
  return rows
    .filter((n) => n && !n.archived)
    .slice()
    .sort((a, b) => {
      const fav = Number(b.favourite) - Number(a.favourite);
      if (fav !== 0) return fav;
      const byTime = newestFirst(timestampMs(a.updated_at), timestampMs(b.updated_at));
      if (byTime !== 0) return byTime;
      return a.title.localeCompare(b.title);
    })
    .slice(0, limit);
}

/** Newest files by modified time (added as the fallback), capped at `limit`. */
export function recentFiles(
  rows: readonly ManagedFileRow[] | undefined | null,
  limit: number = RECENT_FILES_LIMIT,
): ManagedFileRow[] {
  if (!rows) return [];
  const stamp = (f: ManagedFileRow) => timestampMs(f.modified) ?? timestampMs(f.added);
  return rows
    .filter((f) => f && typeof f.name === "string")
    .slice()
    .sort((a, b) => {
      const byTime = newestFirst(stamp(a), stamp(b));
      if (byTime !== 0) return byTime;
      return a.name.localeCompare(b.name);
    })
    .slice(0, limit);
}
