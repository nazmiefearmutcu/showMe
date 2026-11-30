/**
 * NOTE pane model — pure helpers (no React, no I/O).
 *
 * The backend (`backend/showme/engine/functions/misc/notes.py`) is the source of
 * truth for validation and symbol extraction. These helpers mirror only what the
 * editor needs before a save: draft state for the dirty check, the comma-list
 * text fields, and the `$TICKER` rule so chips appear while typing.
 */

export type NotePriority = "low" | "normal" | "high";
export type NoteSentiment = "" | "bullish" | "neutral" | "bearish";
export type NoteView = "active" | "favourites" | "archived" | "all";

/** Machine sentiment of the note text from the news scorer. Null when there is no text or no score. */
export interface NoteSentimentTag {
  label: string;
  score: number | null;
  model: string;
}

export interface NoteRow {
  id: string;
  title: string;
  sentiment_tag?: NoteSentimentTag | null;
  body: string;
  category: string;
  priority: NotePriority;
  sentiment: NoteSentiment;
  tags: string[];
  tickers: string[];
  symbols: string[];
  body_mentions: string[];
  body_chars: number;
  preview: string;
  favourite: boolean;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

/** Editable fields. Tags and tickers are kept as the text the user typed. */
export interface NoteDraft {
  id: string | null;
  title: string;
  body: string;
  category: string;
  priority: NotePriority;
  sentiment: NoteSentiment;
  tags: string;
  tickers: string;
}

export const NOTE_PRIORITIES: readonly NotePriority[] = ["low", "normal", "high"];
export const NOTE_SENTIMENTS: readonly NoteSentiment[] = [
  "",
  "bullish",
  "neutral",
  "bearish",
];
export const NOTE_DEFAULT_CATEGORY = "General";
/** Autosave debounce. Long enough that typing is not interrupted, short enough to feel saved. */
export const NOTE_AUTOSAVE_MS = 2500;

const TICKER_TOKEN = /(?<![A-Za-z0-9_])\$([A-Za-z][A-Za-z0-9.\-^=]{0,14})/g;
const TICKER_VALID = /^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/;

export function emptyDraft(category: string = NOTE_DEFAULT_CATEGORY): NoteDraft {
  return {
    id: null,
    title: "",
    body: "",
    category,
    priority: "normal",
    sentiment: "",
    tags: "",
    tickers: "",
  };
}

export function draftFromNote(note: NoteRow): NoteDraft {
  return {
    id: note.id,
    title: note.title,
    body: note.body,
    category: note.category,
    priority: note.priority,
    sentiment: note.sentiment,
    tags: note.tags.join(", "),
    tickers: note.tickers.join(", "),
  };
}

export function isDraftDirty(draft: NoteDraft, baseline: NoteDraft): boolean {
  return (
    draft.title !== baseline.title ||
    draft.body !== baseline.body ||
    draft.category !== baseline.category ||
    draft.priority !== baseline.priority ||
    draft.sentiment !== baseline.sentiment ||
    draft.tags !== baseline.tags ||
    draft.tickers !== baseline.tickers
  );
}

/** Autosave runs only for a dirty draft that already has a title (the backend refuses an empty one). */
export function canAutosave(draft: NoteDraft, dirty: boolean): boolean {
  return dirty && draft.title.trim().length > 0;
}

/** Parameters for `runFunction("NOTE", { params })`. Lists stay comma-separated text. */
export function draftToParams(draft: NoteDraft): Record<string, unknown> {
  return {
    action: "save",
    ...(draft.id ? { id: draft.id } : {}),
    title: draft.title,
    body: draft.body,
    category: draft.category,
    priority: draft.priority,
    sentiment: draft.sentiment,
    tags: draft.tags,
    tickers: draft.tickers,
  };
}

/** `$TICKER` tokens in a Markdown body, upper-cased, first-seen order, no duplicates. */
export function extractBodyTickers(body: string): string[] {
  const found: string[] = [];
  for (const match of body.matchAll(TICKER_TOKEN)) {
    const symbol = (match[1] ?? "").replace(/[.-]+$/, "").toUpperCase();
    if (symbol && TICKER_VALID.test(symbol) && !found.includes(symbol)) found.push(symbol);
  }
  return found;
}

/** Symbols typed into the tickers field, the same way the backend normalises them. */
export function parseTickerText(text: string): { valid: string[]; rejected: string[] } {
  const valid: string[] = [];
  const rejected: string[] = [];
  for (const raw of text.split(",")) {
    const token = raw.trim().replace(/^\$/, "").toUpperCase();
    if (!token) continue;
    if (TICKER_VALID.test(token)) {
      if (!valid.includes(token)) valid.push(token);
    } else {
      rejected.push(raw.trim());
    }
  }
  return { valid, rejected };
}

/** Every symbol a note links to: the explicit tickers, then body mentions not already listed. */
export function noteSymbols(draft: NoteDraft): string[] {
  const explicit = parseTickerText(draft.tickers).valid;
  for (const symbol of extractBodyTickers(draft.body)) {
    if (!explicit.includes(symbol)) explicit.push(symbol);
  }
  return explicit;
}

/** "14:03:22 UTC" for an ISO timestamp; em dash when the time is missing or unreadable. */
export function formatSavedAt(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  return `${parsed.toISOString().slice(11, 19)} UTC`;
}

/** Display label for a priority or sentiment value. */
export function priorityLabel(value: NotePriority): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Short tone text for the machine sentiment tag, with its tooltip. Returns null when the
 * tag has no score, so a missing value is never shown as zero.
 */
export function sentimentTagView(
  tag: NoteSentimentTag | null | undefined,
): { text: string; title: string } | null {
  if (!tag || tag.score === null || !Number.isFinite(tag.score)) return null;
  const score = tag.score;
  const glyph = score >= 0.15 ? "\u25B2" : score <= -0.15 ? "\u25BC" : "\u25CF";
  const signed = (score > 0 ? "+" : score < 0 ? "\u2212" : "") + Math.abs(score).toFixed(2);
  return {
    text: `${glyph} ${signed}`,
    title:
      `Machine sentiment ${signed} on a \u22121 to +1 scale (neutral band \u00B10.15), ` +
      `scored by ${tag.model}. Your own sentiment field is separate.`,
  };
}

export function sentimentLabel(value: NoteSentiment): string {
  return value === "" ? "None" : value.charAt(0).toUpperCase() + value.slice(1);
}

/** Machine scores inside this band count as neutral, the same band sentimentTagView shows. */
export const ROLLUP_NEUTRAL_BAND = 0.15;

/** Sentiment counts for one ticker over the notes that mention it. Counts, not a blended verdict. */
export interface TickerSentimentRollup {
  ticker: string;
  notes: number;
  userBullish: number;
  userNeutral: number;
  userBearish: number;
  userUnset: number;
  machinePositive: number;
  machineNeutral: number;
  machineNegative: number;
  /** Notes with no machine tag or with a tag that cannot be classified. Never counted as neutral. */
  machineUnscored: number;
  /** Mean machine score of the scored notes; null when no note has a score. */
  machineScore: number | null;
  scoredNotes: number;
}

type MachineClass = "positive" | "neutral" | "negative";

/** Machine label to a direction. Unknown labels fall back to the score sign; no score means no class. */
export function classifyMachineTag(tag: NoteSentimentTag | null | undefined): MachineClass | null {
  if (!tag) return null;
  const label = (tag.label ?? "").trim().toLowerCase();
  if (["positive", "bullish", "up"].includes(label)) return "positive";
  if (["negative", "bearish", "down"].includes(label)) return "negative";
  if (["neutral", "flat", "mixed"].includes(label)) return "neutral";
  if (tag.score === null || !Number.isFinite(tag.score)) return null;
  if (tag.score >= ROLLUP_NEUTRAL_BAND) return "positive";
  if (tag.score <= -ROLLUP_NEUTRAL_BAND) return "negative";
  return "neutral";
}

/**
 * Roll the notes up by ticker: how many notes mention each symbol, the user's own sentiment
 * counts, and the machine tag counts. A note without a tag is counted as unscored, never as
 * neutral. Sorted by note count (most first), then ticker.
 */
export function sentimentRollupByTicker(notes: readonly NoteRow[]): TickerSentimentRollup[] {
  const byTicker = new Map<string, TickerSentimentRollup & { scoreSum: number }>();
  for (const note of notes) {
    const symbols = Array.from(new Set((note.symbols ?? []).map((s) => s.trim().toUpperCase()).filter(Boolean)));
    if (symbols.length === 0) continue;
    const machine = classifyMachineTag(note.sentiment_tag);
    const score =
      note.sentiment_tag && note.sentiment_tag.score !== null && Number.isFinite(note.sentiment_tag.score)
        ? note.sentiment_tag.score
        : null;
    for (const ticker of symbols) {
      let row = byTicker.get(ticker);
      if (!row) {
        row = {
          ticker,
          notes: 0,
          userBullish: 0,
          userNeutral: 0,
          userBearish: 0,
          userUnset: 0,
          machinePositive: 0,
          machineNeutral: 0,
          machineNegative: 0,
          machineUnscored: 0,
          machineScore: null,
          scoredNotes: 0,
          scoreSum: 0,
        };
        byTicker.set(ticker, row);
      }
      row.notes += 1;
      if (note.sentiment === "bullish") row.userBullish += 1;
      else if (note.sentiment === "neutral") row.userNeutral += 1;
      else if (note.sentiment === "bearish") row.userBearish += 1;
      else row.userUnset += 1;
      if (machine === "positive") row.machinePositive += 1;
      else if (machine === "neutral") row.machineNeutral += 1;
      else if (machine === "negative") row.machineNegative += 1;
      else row.machineUnscored += 1;
      if (score !== null) {
        row.scoredNotes += 1;
        row.scoreSum += score;
      }
    }
  }
  return [...byTicker.values()]
    .map(({ scoreSum, ...row }) => ({
      ...row,
      machineScore: row.scoredNotes > 0 ? Math.round((scoreSum / row.scoredNotes) * 1000) / 1000 : null,
    }))
    .sort((a, b) => b.notes - a.notes || a.ticker.localeCompare(b.ticker));
}
