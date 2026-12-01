/**
 * CHMA release-date helpers: what each month's release date cell says, and the note that
 * states how much of the NBS release list was read. Pure functions, no network.
 *
 * A release date is only ever a date the NBS release list names by title. A month the list
 * does not name is stated as such, never estimated from a calendar rule.
 */

/** The NBS release list read, as the CHMA function reports it. */
export interface ChmaReleaseCalendar {
  status: string | null;
  reason: string | null;
  pages_read?: number | null;
  pages_total?: number | null;
  /** Newest release date the read list pages carry. */
  as_of?: string | null;
  /** Oldest release date the read list pages carry. */
  covers_from?: string | null;
}

const STATE_LABELS: Record<string, string> = {
  dated: "dated",
  not_listed: "not in NBS list",
  before_list_window: "before list window",
  list_incomplete: "list incomplete",
  list_unavailable: "list unavailable",
};

/** Human label for a release-date state the function returned; "—" when no state is given. */
export function releaseStateLabel(state: string | null | undefined): string {
  if (!state) return "—";
  return STATE_LABELS[state] ?? state.replace(/_/g, " ");
}

/** The release-date cell: the NBS date when one is named, otherwise why there is none. */
export function releaseCell(
  releaseDate: string | null | undefined,
  state: string | null | undefined,
): string {
  if (releaseDate) return releaseDate;
  return releaseStateLabel(state);
}

/** One line on how the release dates were read, for the pane note. */
export function releaseCalendarNote(
  calendar: ChmaReleaseCalendar | null | undefined,
): string {
  if (!calendar) {
    return "Release dates: the NBS release list was not part of this answer, so no month shows a release date.";
  }
  const source = "NBS release list (stats.gov.cn)";
  const span =
    calendar.covers_from && calendar.as_of
      ? ` Covers ${calendar.covers_from} to ${calendar.as_of}.`
      : "";
  const pages =
    calendar.pages_total != null
      ? ` ${calendar.pages_read ?? 0} of ${calendar.pages_total} list pages read.`
      : "";
  if (calendar.status === "ok") {
    return `Release dates from the ${source}, matched by title.${span}${pages} A month the list does not name shows no date.`;
  }
  if (calendar.status === "partial") {
    return `Release dates from the ${source}, partly read: a month shown as not in the list may still be listed.${span}${pages}`;
  }
  const reason = calendar.reason ? `: ${calendar.reason}` : "";
  return `Release dates unavailable${reason}. No month shows a release date rather than an estimate.`;
}
