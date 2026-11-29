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
