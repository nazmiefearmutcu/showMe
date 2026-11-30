import { describe, expect, it } from "vitest";
import {
  classifyMachineTag,
  sentimentRollupByTicker,
} from "./notes-model";
import {
  canAutosave,
  draftFromNote,
  draftToParams,
  emptyDraft,
  extractBodyTickers,
  formatSavedAt,
  isDraftDirty,
  noteSymbols,
  parseTickerText,
  sentimentLabel,
  type NoteRow,
} from "./notes-model";

const note: NoteRow = {
  id: "abc123",
  title: "AAPL thesis",
  body: "Watch $AAPL.",
  category: "Equities",
  priority: "high",
  sentiment: "bullish",
  tags: ["earnings", "margin-watch"],
  tickers: ["NVDA"],
  symbols: ["NVDA", "AAPL"],
  body_mentions: ["AAPL"],
  body_chars: 12,
  preview: "Watch $AAPL.",
  favourite: false,
  archived: false,
  created_at: "2026-11-01T10:00:00+00:00",
  updated_at: "2026-11-02T14:03:22+00:00",
};

describe("draft state", () => {
  it("round-trips a stored note into an editable draft", () => {
    const draft = draftFromNote(note);
    expect(draft.id).toBe("abc123");
    expect(draft.tags).toBe("earnings, margin-watch");
    expect(draft.tickers).toBe("NVDA");
    expect(isDraftDirty(draft, draftFromNote(note))).toBe(false);
  });

  it("is dirty when any editable field differs from the baseline", () => {
    const base = draftFromNote(note);
    for (const patch of [
      { title: "x" },
      { body: "x" },
      { category: "x" },
      { priority: "low" as const },
      { sentiment: "bearish" as const },
      { tags: "x" },
      { tickers: "x" },
    ]) {
      expect(isDraftDirty({ ...base, ...patch }, base)).toBe(true);
    }
  });

  it("autosaves only a dirty draft that has a title", () => {
    const blank = emptyDraft();
    expect(canAutosave(blank, true)).toBe(false);
    expect(canAutosave({ ...blank, title: "  " }, true)).toBe(false);
    expect(canAutosave({ ...blank, title: "Plan" }, false)).toBe(false);
    expect(canAutosave({ ...blank, title: "Plan" }, true)).toBe(true);
  });

  it("builds save params with comma-separated lists and no id for a new note", () => {
    const params = draftToParams({
      ...emptyDraft(),
      title: "New",
      tags: "a, b",
      tickers: "IBM",
    });
    expect(params).toMatchObject({
      action: "save",
      title: "New",
      tags: "a, b",
      tickers: "IBM",
    });
    expect(params).not.toHaveProperty("id");
    expect(draftToParams(draftFromNote(note))).toHaveProperty("id", "abc123");
  });
});

describe("ticker rules", () => {
  it("extracts $TICKER tokens, upper-cases them and drops trailing punctuation", () => {
    expect(extractBodyTickers("Buy $aapl, sell $MSFT. Hold $BRK.B.")).toEqual([
      "AAPL",
      "MSFT",
      "BRK.B",
    ]);
  });

  it("ignores amounts and dollars inside words", () => {
    expect(extractBodyTickers("costs 100$ and x$y")).toEqual([]);
  });

  it("splits the tickers field, rejects invalid symbols and dedupes", () => {
    expect(parseTickerText("aapl, $MSFT, aapl, bad symbol!")).toEqual({
      valid: ["AAPL", "MSFT"],
      rejected: ["bad symbol!"],
    });
  });

  it("merges explicit tickers with body mentions without duplicates", () => {
    const draft = {
      ...emptyDraft("General"),
      title: "t",
      body: "$AAPL and $IBM",
      tickers: "aapl, NVDA",
    };
    expect(noteSymbols(draft)).toEqual(["AAPL", "NVDA", "IBM"]);
  });
});

describe("formatting", () => {
  it("shows the saved time in UTC and a dash when missing", () => {
    expect(formatSavedAt("2026-11-02T14:03:22+00:00")).toBe("14:03:22 UTC");
    expect(formatSavedAt(null)).toBe("—");
    expect(formatSavedAt("not a date")).toBe("—");
  });

  it("labels an empty sentiment as None", () => {
    expect(sentimentLabel("")).toBe("None");
    expect(sentimentLabel("bullish")).toBe("Bullish");
  });
});

function noteFor(
  id: string,
  symbols: string[],
  sentiment: NoteRow["sentiment"],
  tag: NoteRow["sentiment_tag"],
): NoteRow {
  return {
    id,
    title: id,
    body: "",
    category: "General",
    priority: "normal",
    sentiment,
    tags: [],
    tickers: symbols,
    symbols,
    body_mentions: [],
    body_chars: 0,
    preview: "",
    favourite: false,
    archived: false,
    created_at: "2026-11-01T00:00:00+00:00",
    updated_at: "2026-11-01T00:00:00+00:00",
    sentiment_tag: tag,
  };
}

describe("ticker sentiment roll-up", () => {
  it("counts the user's sentiment and the machine tags per ticker, unset and unscored kept apart", () => {
    const rows = sentimentRollupByTicker([
      noteFor("a", ["AAPL"], "bullish", { label: "positive", score: 0.5, model: "m" }),
      noteFor("b", ["AAPL", "MSFT"], "bearish", { label: "negative", score: -0.4, model: "m" }),
      noteFor("c", ["AAPL"], "", null),
      noteFor("d", ["MSFT"], "neutral", { label: "neutral", score: 0.02, model: "m" }),
    ]);
    const aapl = rows.find((r) => r.ticker === "AAPL");
    expect(aapl).toMatchObject({
      notes: 3,
      userBullish: 1,
      userBearish: 1,
      userNeutral: 0,
      userUnset: 1,
      machinePositive: 1,
      machineNegative: 1,
      machineNeutral: 0,
      machineUnscored: 1,
      scoredNotes: 2,
    });
    expect(aapl?.machineScore).toBeCloseTo(0.05, 3);
    const msft = rows.find((r) => r.ticker === "MSFT");
    expect(msft).toMatchObject({ notes: 2, userBearish: 1, userNeutral: 1, machineNeutral: 1, machineNegative: 1 });
  });

  it("reports a null machine score when no note for the ticker is scored, never zero", () => {
    const [row] = sentimentRollupByTicker([noteFor("a", ["NVDA"], "", null)]);
    expect(row?.machineScore).toBeNull();
    expect(row?.machineUnscored).toBe(1);
    expect(row?.scoredNotes).toBe(0);
  });

  it("skips notes without symbols and orders by note count, then ticker", () => {
    const rows = sentimentRollupByTicker([
      noteFor("x", [], "bullish", null),
      noteFor("a", ["ZZZ"], "", null),
      noteFor("b", ["AAA"], "", null),
      noteFor("c", ["AAA"], "", null),
    ]);
    expect(rows.map((r) => r.ticker)).toEqual(["AAA", "ZZZ"]);
  });

  it("classifies a machine tag by label first and by score band when the label is unknown", () => {
    expect(classifyMachineTag({ label: "Positive", score: null, model: "m" })).toBe("positive");
    expect(classifyMachineTag({ label: "mixed-up", score: -0.3, model: "m" })).toBe("negative");
    expect(classifyMachineTag({ label: "mixed-up", score: 0.05, model: "m" })).toBe("neutral");
    expect(classifyMachineTag({ label: "mixed-up", score: null, model: "m" })).toBeNull();
    expect(classifyMachineTag(null)).toBeNull();
  });
});
