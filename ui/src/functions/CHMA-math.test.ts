import { describe, expect, it } from "vitest";
import { releaseCalendarNote, releaseCell, releaseStateLabel } from "./CHMA-math";

describe("releaseCell", () => {
  it("shows the NBS release date when the list names one", () => {
    expect(releaseCell("2026-11-09", "dated")).toBe("2026-11-09");
  });

  it("shows why a month has no release date, never an estimate", () => {
    expect(releaseCell(null, "not_listed")).toBe("not in NBS list");
    expect(releaseCell(null, "before_list_window")).toBe("before list window");
    expect(releaseCell(null, "list_incomplete")).toBe("list incomplete");
    expect(releaseCell(null, "list_unavailable")).toBe("list unavailable");
  });

  it("shows a dash when the answer carries no state", () => {
    expect(releaseCell(undefined, undefined)).toBe("—");
    expect(releaseStateLabel("")).toBe("—");
  });

  it("names a state this pane does not know by its words, not by a guess", () => {
    expect(releaseStateLabel("some_new_state")).toBe("some new state");
  });
});

describe("releaseCalendarNote", () => {
  it("says the release list was not part of the answer when none is given", () => {
    expect(releaseCalendarNote(undefined)).toContain(
      "the NBS release list was not part of this answer",
    );
    expect(releaseCalendarNote(null)).toContain("no month shows a release date");
  });

  it("states the source, the coverage and the pages read when the list is complete", () => {
    const note = releaseCalendarNote({
      status: "ok",
      reason: null,
      pages_read: 67,
      pages_total: 67,
      covers_from: "2021-12-15",
      as_of: "2026-11-30",
    });
    expect(note).toContain("NBS release list (stats.gov.cn), matched by title");
    expect(note).toContain("Covers 2021-12-15 to 2026-11-30");
    expect(note).toContain("67 of 67 list pages read");
    expect(note).toContain("A month the list does not name shows no date");
  });

  it("warns that a partly read list can still hold a listed month", () => {
    const note = releaseCalendarNote({
      status: "partial",
      reason: "read 40 of 67",
      pages_read: 40,
      pages_total: 67,
    });
    expect(note).toContain("partly read");
    expect(note).toContain("40 of 67 list pages read");
  });

  it("names an unavailable list and its reason, and says no estimate is shown", () => {
    const note = releaseCalendarNote({ status: "unavailable", reason: "HTTP 503" });
    expect(note).toBe(
      "Release dates unavailable: HTTP 503. No month shows a release date rather than an estimate.",
    );
  });
});
