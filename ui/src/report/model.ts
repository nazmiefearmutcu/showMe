/**
 * Report Builder document model — pure, no React, no network.
 *
 * A report is an ordered list of typed blocks plus a title and a theme. Every
 * edit returns a new document, so the undo history can keep snapshots cheaply.
 * Data-bound blocks name the function code, symbol and field they read; the pane
 * fetches them live and stamps each one with its source and as-of time. Nothing
 * in the document is a number that came from anywhere else: a stat block holds a
 * value the author typed, and the pane labels it that way.
 *
 * `parseDocument` is the only way untrusted JSON (an opened file, a stored report)
 * enters the model. It drops unknown blocks, clamps sizes and refuses image
 * sources that are not https or inline image data.
 */

export const SCHEMA_VERSION = 1;
export const MAX_BLOCKS = 500;
export const MAX_TEXT = 20_000;
export const MAX_LIST_ITEMS = 200;

export type ThemeId = "paper" | "slate" | "terminal";
export const THEME_IDS: readonly ThemeId[] = ["paper", "slate", "terminal"];

export type Tone = "info" | "positive" | "warning" | "negative";
export const TONES: readonly Tone[] = ["info", "positive", "warning", "negative"];

export const BLOCK_TYPES = [
  "heading",
  "text",
  "table",
  "chart",
  "sparkline",
  "stat",
  "market",
  "fundamental",
  "callout",
  "code",
  "quote",
  "list",
  "image",
  "divider",
  "pagebreak",
  "toc",
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export interface BlockTypeInfo {
  type: BlockType;
  label: string;
  group: "Text" | "Data" | "Live market" | "Layout";
  hint: string;
}

export const BLOCK_CATALOG: readonly BlockTypeInfo[] = [
  {
    type: "heading",
    label: "Heading",
    group: "Text",
    hint: "Section heading, levels 1 to 3",
  },
  {
    type: "text",
    label: "Text",
    group: "Text",
    hint: "Paragraphs with **bold**, *italic*, `code` and https links",
  },
  {
    type: "callout",
    label: "Callout",
    group: "Text",
    hint: "Highlighted note with a tone",
  },
  { type: "quote", label: "Quote", group: "Text", hint: "Block quote with attribution" },
  { type: "list", label: "List", group: "Text", hint: "Bulleted or numbered list" },
  {
    type: "code",
    label: "Code",
    group: "Text",
    hint: "Preformatted text, for formulas or queries",
  },
  { type: "table", label: "Table", group: "Data", hint: "Rows from a function result" },
  {
    type: "chart",
    label: "Chart",
    group: "Data",
    hint: "Time series from a function result",
  },
  {
    type: "sparkline",
    label: "Sparkline",
    group: "Data",
    hint: "Compact trend from a function result",
  },
  {
    type: "stat",
    label: "Stat",
    group: "Data",
    hint: "A value you type, labelled as entered",
  },
  {
    type: "market",
    label: "Price",
    group: "Live market",
    hint: "Live quote with source and as-of",
  },
  {
    type: "fundamental",
    label: "Fundamental",
    group: "Live market",
    hint: "One financials field from FA",
  },
  {
    type: "image",
    label: "Image",
    group: "Layout",
    hint: "https image or inline image data",
  },
  {
    type: "toc",
    label: "Contents",
    group: "Layout",
    hint: "Table of contents built from the headings",
  },
  { type: "divider", label: "Divider", group: "Layout", hint: "Horizontal rule" },
  {
    type: "pagebreak",
    label: "Page break",
    group: "Layout",
    hint: "Starts a new printed page",
  },
];

/**
 * Where a fundamental block reads its value. FA reads filings (ratios such as return_on_equity,
 * gross_margin, current_ratio) and carries no price. DES reads the provider's key statistics,
 * which include price-based multiples such as priceToBook (P/B) and trailingPE.
 */
export type FundamentalSource = "FA" | "DES";
export const FUNDAMENTAL_SOURCES: readonly FundamentalSource[] = ["FA", "DES"];

/** Function binding shared by table, chart and sparkline blocks. Empty code means unbound. */
export interface DataFields {
  code: string;
  symbol: string;
  field: string;
}

export type BlockBody =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "text"; markdown: string }
  | ({ type: "table"; title: string; maxRows: number } & DataFields)
  | ({ type: "chart"; title: string } & DataFields)
  | ({ type: "sparkline"; label: string } & DataFields)
  | { type: "stat"; label: string; value: string; unit: string }
  | { type: "market"; symbol: string; label: string }
  | {
      type: "fundamental";
      symbol: string;
      label: string;
      field: string;
      source: FundamentalSource;
    }
  | { type: "callout"; tone: Tone; text: string }
  | { type: "code"; text: string }
  | { type: "quote"; text: string; attribution: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "image"; src: string; alt: string }
  | { type: "divider" }
  | { type: "pagebreak" }
  | { type: "toc"; title: string };

export type Block = BlockBody & { id: string };

export interface ReportDocument {
  schema: typeof SCHEMA_VERSION;
  title: string;
  theme: ThemeId;
  blocks: Block[];
}

export type IdFactory = () => string;

let idCounter = 0;
/** Default id source: random when available, otherwise a process-local counter. */
export function defaultIdFactory(): IdFactory {
  return () => {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `b-${crypto.randomUUID().slice(0, 8)}`;
      }
    } catch {
      // Fall through to the counter below.
    }
    idCounter += 1;
    return `b-${Date.now().toString(36)}${idCounter.toString(36)}`;
  };
}

/** Deterministic ids for tests and templates: b1, b2, ... */
export function sequentialIds(prefix = "b"): IdFactory {
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}${n}`;
  };
}

export function createDocument(
  title = "Untitled report",
  theme: ThemeId = "paper",
  blocks: Block[] = [],
): ReportDocument {
  return {
    schema: SCHEMA_VERSION,
    title: cleanTitle(title),
    theme,
    blocks: blocks.slice(0, MAX_BLOCKS),
  };
}

const DEFAULT_BODY: Record<BlockType, () => BlockBody> = {
  heading: () => ({ type: "heading", level: 2, text: "Section heading" }),
  text: () => ({
    type: "text",
    markdown:
      "Write a paragraph. Use **bold**, *italic*, `code` or a [link](https://example.com).",
  }),
  table: () => ({
    type: "table",
    title: "Table",
    code: "",
    symbol: "",
    field: "",
    maxRows: 25,
  }),
  chart: () => ({ type: "chart", title: "Chart", code: "", symbol: "", field: "" }),
  sparkline: () => ({ type: "sparkline", label: "Trend", code: "", symbol: "", field: "" }),
  stat: () => ({ type: "stat", label: "Label", value: "", unit: "" }),
  market: () => ({ type: "market", symbol: "", label: "" }),
  fundamental: () => ({
    type: "fundamental",
    symbol: "",
    label: "",
    field: "",
    source: "FA",
  }),
  callout: () => ({ type: "callout", tone: "info", text: "Key point for the reader." }),
  code: () => ({ type: "code", text: "" }),
  quote: () => ({ type: "quote", text: "Quotation text.", attribution: "" }),
  list: () => ({ type: "list", ordered: false, items: ["First point", "Second point"] }),
  image: () => ({ type: "image", src: "", alt: "" }),
  divider: () => ({ type: "divider" }),
  pagebreak: () => ({ type: "pagebreak" }),
  toc: () => ({ type: "toc", title: "Contents" }),
};

export function makeBlock(type: BlockType, nextId: IdFactory = defaultIdFactory()): Block {
  return { id: nextId(), ...DEFAULT_BODY[type]() } as Block;
}

export function blockLabel(type: BlockType): string {
  return BLOCK_CATALOG.find((b) => b.type === type)?.label ?? type;
}

export function insertBlock(
  doc: ReportDocument,
  block: Block,
  index?: number,
): ReportDocument {
  if (doc.blocks.length >= MAX_BLOCKS) return doc;
  const at =
    index == null ? doc.blocks.length : Math.max(0, Math.min(index, doc.blocks.length));
  const blocks = [...doc.blocks.slice(0, at), block, ...doc.blocks.slice(at)];
  return { ...doc, blocks };
}

export function removeBlock(doc: ReportDocument, id: string): ReportDocument {
  if (!doc.blocks.some((b) => b.id === id)) return doc;
  return { ...doc, blocks: doc.blocks.filter((b) => b.id !== id) };
}

export function duplicateBlock(
  doc: ReportDocument,
  id: string,
  nextId: IdFactory = defaultIdFactory(),
): ReportDocument {
  const index = doc.blocks.findIndex((b) => b.id === id);
  if (index < 0 || doc.blocks.length >= MAX_BLOCKS) return doc;
  const copy = { ...doc.blocks[index], id: nextId() } as Block;
  return insertBlock(doc, copy, index + 1);
}

/** Moves a block one position up (delta -1) or down (delta +1). Edges are no-ops. */
export function moveBlock(doc: ReportDocument, id: string, delta: -1 | 1): ReportDocument {
  const from = doc.blocks.findIndex((b) => b.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= doc.blocks.length) return doc;
  const blocks = [...doc.blocks];
  const [moved] = blocks.splice(from, 1);
  blocks.splice(to, 0, moved);
  return { ...doc, blocks };
}

/** Applies a partial edit to one block and re-sanitises it. The id and type never change. */
export function updateBlock(
  doc: ReportDocument,
  id: string,
  patch: Partial<Record<string, unknown>>,
): ReportDocument {
  const index = doc.blocks.findIndex((b) => b.id === id);
  if (index < 0) return doc;
  const current = doc.blocks[index];
  const merged = { ...current, ...patch, id: current.id, type: current.type } as Record<
    string,
    unknown
  >;
  const clean = sanitizeBlock(merged);
  if (!clean) return doc;
  const blocks = doc.blocks.slice();
  blocks[index] = clean;
  return { ...doc, blocks };
}

export function setTitle(doc: ReportDocument, title: string): ReportDocument {
  return { ...doc, title: cleanTitle(title) };
}

export function setTheme(doc: ReportDocument, theme: ThemeId): ReportDocument {
  return THEME_IDS.includes(theme) ? { ...doc, theme } : doc;
}

export function findBlock(doc: ReportDocument, id: string): Block | undefined {
  return doc.blocks.find((b) => b.id === id);
}

/** Stable fingerprint used to tell whether the document has unsaved changes. */
export function documentFingerprint(doc: ReportDocument): string {
  return JSON.stringify(doc);
}

export interface ParseResult {
  ok: boolean;
  doc?: ReportDocument;
  dropped: number;
  reason?: string;
}

export function parseDocument(raw: unknown): ParseResult {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, dropped: 0, reason: "The file is not valid JSON." };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, dropped: 0, reason: "The file does not hold a report object." };
  }
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.blocks)) {
    return { ok: false, dropped: 0, reason: "The report has no blocks list." };
  }
  if (obj.schema !== undefined && obj.schema !== SCHEMA_VERSION) {
    return {
      ok: false,
      dropped: 0,
      reason: `Unsupported report schema ${String(obj.schema)}.`,
    };
  }
  const nextId = defaultIdFactory();
  const blocks: Block[] = [];
  let dropped = 0;
  for (const item of obj.blocks.slice(0, MAX_BLOCKS)) {
    const clean =
      item && typeof item === "object"
        ? sanitizeBlock({ ...(item as Record<string, unknown>) }, nextId)
        : null;
    if (clean) blocks.push(clean);
    else dropped += 1;
  }
  dropped += Math.max(0, obj.blocks.length - MAX_BLOCKS);
  const theme = THEME_IDS.includes(obj.theme as ThemeId) ? (obj.theme as ThemeId) : "paper";
  return {
    ok: true,
    dropped,
    doc: {
      schema: SCHEMA_VERSION,
      title: cleanTitle(typeof obj.title === "string" ? obj.title : ""),
      theme,
      blocks,
    },
  };
}

/** Normalises one block read from outside (or from an edit). Returns null for unknown types. */
export function sanitizeBlock(
  raw: Record<string, unknown>,
  nextId: IdFactory = defaultIdFactory(),
): Block | null {
  const type = raw.type;
  if (typeof type !== "string" || !(BLOCK_TYPES as readonly string[]).includes(type))
    return null;
  const id =
    typeof raw.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : nextId();
  const str = (key: string, max = 300) =>
    clampText(typeof raw[key] === "string" ? (raw[key] as string) : "", max);
  const bool = (key: string) => raw[key] === true;
  const data = () => ({
    code: str("code", 40)
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, ""),
    symbol: str("symbol", 40)
      .toUpperCase()
      .replace(/[^A-Z0-9.\-^=/]/g, ""),
    field: str("field", 80),
  });
  let body: BlockBody;
  switch (type as BlockType) {
    case "heading":
      body = { type: "heading", level: clampLevel(raw.level), text: str("text", 200) };
      break;
    case "text":
      body = { type: "text", markdown: str("markdown", MAX_TEXT) };
      break;
    case "table":
      body = {
        type: "table",
        title: str("title", 120),
        maxRows: clampInt(raw.maxRows, 1, 200, 25),
        ...data(),
      };
      break;
    case "chart":
      body = { type: "chart", title: str("title", 120), ...data() };
      break;
    case "sparkline":
      body = { type: "sparkline", label: str("label", 120), ...data() };
      break;
    case "stat":
      body = {
        type: "stat",
        label: str("label", 120),
        value: str("value", 120),
        unit: str("unit", 24),
      };
      break;
    case "market":
      body = { type: "market", symbol: data().symbol, label: str("label", 120) };
      break;
    case "fundamental":
      body = {
        type: "fundamental",
        symbol: data().symbol,
        label: str("label", 120),
        field: str("field", 80),
        source: fundamentalSource(raw.source),
      };
      break;
    case "callout":
      body = {
        type: "callout",
        tone: TONES.includes(raw.tone as Tone) ? (raw.tone as Tone) : "info",
        text: str("text", MAX_TEXT),
      };
      break;
    case "code":
      body = { type: "code", text: str("text", MAX_TEXT) };
      break;
    case "quote":
      body = {
        type: "quote",
        text: str("text", MAX_TEXT),
        attribution: str("attribution", 160),
      };
      break;
    case "list": {
      const items = Array.isArray(raw.items)
        ? raw.items
            .filter((x): x is string => typeof x === "string")
            .map((x) => clampText(x, 500))
            .filter(Boolean)
        : [];
      body = {
        type: "list",
        ordered: bool("ordered"),
        items: items.slice(0, MAX_LIST_ITEMS),
      };
      break;
    }
    case "image":
      body = { type: "image", src: safeImageSrc(raw.src), alt: str("alt", 200) };
      break;
    case "divider":
      body = { type: "divider" };
      break;
    case "pagebreak":
      body = { type: "pagebreak" };
      break;
    case "toc":
      body = { type: "toc", title: str("title", 120) || "Contents" };
      break;
    default:
      return null;
  }
  return { id, ...body } as Block;
}

/** Only https URLs and inline raster image data are accepted; anything else becomes empty. */
export function safeImageSrc(value: unknown): string {
  if (typeof value !== "string") return "";
  const src = value.trim();
  if (/^https:\/\/[^\s"'<>]+$/i.test(src) && src.length <= 2000) return src;
  if (
    /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src) &&
    src.length <= 4_000_000
  )
    return src;
  return "";
}

/**
 * Normalises line endings and caps the length. It does not trim: the text is
 * bound to a controlled input, and trimming would swallow a typed space.
 */
export function clampText(value: string, max: number): string {
  return value.replace(/\r\n/g, "\n").slice(0, max);
}

export function cleanTitle(value: string): string {
  return clampText(value, 120).trim() || "Untitled report";
}

function clampLevel(value: unknown): 1 | 2 | 3 {
  return value === 1 || value === 3 ? value : 2;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** The function code a fundamental block reads: FA for filings ratios, DES for key statistics. */
export function fundamentalCode(source: FundamentalSource): "FA" | "DES" {
  return source === "DES" ? "DES" : "FA";
}

function fundamentalSource(value: unknown): FundamentalSource {
  return value === "DES" ? "DES" : "FA";
}

/** The function codes a document's data blocks read, de-duplicated, in order of first use. */
export function boundCodes(doc: ReportDocument): string[] {
  const seen: string[] = [];
  for (const b of doc.blocks) {
    if (
      (b.type === "table" || b.type === "chart" || b.type === "sparkline") &&
      b.code &&
      !seen.includes(b.code)
    ) {
      seen.push(b.code);
    }
    if (b.type === "market" && !seen.includes("QUOTE")) seen.push("QUOTE");
    if (b.type === "fundamental") {
      const code = fundamentalCode(b.source);
      if (!seen.includes(code)) seen.push(code);
    }
  }
  return seen;
}

/** The document's headings in order, for a contents block. Empty headings are skipped. */
export interface OutlineEntry {
  level: 1 | 2 | 3;
  text: string;
}

export function headingsOf(doc: ReportDocument): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  for (const b of doc.blocks) {
    if (b.type === "heading" && b.text.trim())
      out.push({ level: b.level, text: b.text.trim() });
  }
  return out;
}
