import { describe, expect, it } from "vitest";
import type { NoteRow } from "@/functions/notesfiles/notes-model";
import {
  recentFiles,
  recentNotes,
  RECENT_FILES_LIMIT,
  RECENT_NOTES_LIMIT,
  timestampMs,
  type ManagedFileRow,
} from "./recent-model";

function note(over: Partial<NoteRow> & { id: string }): NoteRow {
  return {
    title: over.id,
    body: "",
    category: "General",
    priority: "normal",
    sentiment: "",
    tags: [],
    tickers: [],
    symbols: [],
    body_mentions: [],
    body_chars: 0,
    preview: "",
    favourite: false,
    archived: false,
    created_at: "2026-11-01T00:00:00+00:00",
    updated_at: "2026-11-01T00:00:00+00:00",
    ...over,
  } as NoteRow;
}

function file(
  name: string,
  modified: string | null,
  added: string | null = null,
): ManagedFileRow {
  return { name, type: "csv", source: "UNKNOWN", size_bytes: 10, added, modified };
}

describe("recentNotes", () => {
  it("puts favourites first, then the most recently updated, capped at five", () => {
    const rows = [
      note({ id: "a", updated_at: "2026-11-20T00:00:00+00:00" }),
      note({ id: "b", updated_at: "2026-11-25T00:00:00+00:00" }),
      note({ id: "c", updated_at: "2026-11-01T00:00:00+00:00", favourite: true }),
      note({ id: "d", updated_at: "2026-11-27T00:00:00+00:00" }),
      note({ id: "e", updated_at: "2026-11-10T00:00:00+00:00" }),
      note({ id: "f", updated_at: "2026-11-02T00:00:00+00:00" }),
    ];
    const out = recentNotes(rows).map((n) => n.id);
    expect(out).toEqual(["c", "d", "b", "a", "e"]);
    expect(out).toHaveLength(RECENT_NOTES_LIMIT);
  });

  it("drops archived notes and tolerates an undefined payload", () => {
    const rows = [note({ id: "x", archived: true }), note({ id: "y" })];
    expect(recentNotes(rows).map((n) => n.id)).toEqual(["y"]);
    expect(recentNotes(undefined)).toEqual([]);
    expect(recentNotes(null)).toEqual([]);
  });

  it("sorts a note with a missing timestamp last", () => {
    const rows = [note({ id: "nodate", updated_at: "" }), note({ id: "dated" })];
    expect(recentNotes(rows).map((n) => n.id)).toEqual(["dated", "nodate"]);
  });
});

describe("recentFiles", () => {
  it("lists the newest files by modified time, capped at eight", () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      file(`f${i}.csv`, `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00+00:00`),
    );
    const out = recentFiles(rows);
    expect(out).toHaveLength(RECENT_FILES_LIMIT);
    expect(out[0].name).toBe("f9.csv");
    expect(out[RECENT_FILES_LIMIT - 1].name).toBe("f2.csv");
  });

  it("falls back to the added time and places unknown times last", () => {
    const rows = [
      file("nothing.csv", null, null),
      file("added.csv", null, "2026-11-05T00:00:00+00:00"),
      file("modified.csv", "2026-11-06T00:00:00+00:00"),
    ];
    expect(recentFiles(rows).map((f) => f.name)).toEqual([
      "modified.csv",
      "added.csv",
      "nothing.csv",
    ]);
  });

  it("returns an empty list for a missing payload", () => {
    expect(recentFiles(undefined)).toEqual([]);
  });
});

describe("timestampMs", () => {
  it("returns null for missing or invalid stamps", () => {
    expect(timestampMs(null)).toBeNull();
    expect(timestampMs("not a date")).toBeNull();
    expect(timestampMs("2026-11-01T00:00:00Z")).toBe(Date.parse("2026-11-01T00:00:00Z"));
  });
});
