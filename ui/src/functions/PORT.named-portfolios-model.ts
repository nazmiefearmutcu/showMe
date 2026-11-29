/**
 * Named portfolios: types, the local-API client and the browser-side helpers
 * used by the PORT switcher and by its import dialog-free panel.
 *
 * Every request goes to the local sidecar (`/api/portfolio/named*`). Nothing is
 * sent off the machine. Import is a dry run first: the preview lists one row per
 * input with its validation result, and only a second explicit call writes.
 */
import { sidecarFetch, loadSidecarAuthToken, waitForSidecarReady } from "@/lib/sidecar";

export interface NamedPortfolio {
  id: string;
  name: string;
  base_ccy: string;
  created: number;
  updated: number;
  position_count?: number;
  ledger_count?: number;
}

export type ImportFormat = "json" | "csv";
export type ImportKind = "positions" | "ledger";
export type ImportMode = "merge" | "replace";
export type RowStatus = "ok" | "warning" | "error";

export interface PreviewRow {
  kind: "position" | "ledger";
  row: number;
  symbol: string | null;
  status: RowStatus;
  messages: string[];
  value: Record<string, unknown> | null;
}

export interface ImportPreview {
  mode: ImportMode;
  format: ImportFormat;
  kind: ImportKind;
  base_ccy: string;
  rows: PreviewRow[];
  counts: { ok: number; warning: number; error: number };
  would_write: {
    positions: number;
    ledger: number;
    replaces_existing_positions: number;
    replaces_existing_ledger: number;
  };
  fx_unconverted_rows: number;
  warnings: string[];
}

export interface CommitResult {
  preview: ImportPreview;
  committed: boolean;
  written: { positions_written: number; ledger_written: number; ledger_skipped: number };
}

export interface ImportRequest {
  format: ImportFormat;
  kind: ImportKind;
  mode: ImportMode;
  text: string;
}

const BASE = "/api/portfolio/named";

export async function listNamedPortfolios(): Promise<NamedPortfolio[]> {
  const res = await sidecarFetch<{ portfolios?: NamedPortfolio[] }>(BASE);
  return Array.isArray(res?.portfolios) ? res.portfolios : [];
}

export async function createNamedPortfolio(name: string): Promise<NamedPortfolio> {
  const res = await sidecarFetch<{ portfolio: NamedPortfolio }>(BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  return res.portfolio;
}

export async function renameNamedPortfolio(
  id: string,
  name: string,
): Promise<NamedPortfolio> {
  const res = await sidecarFetch<{ portfolio: NamedPortfolio }>(
    `${BASE}/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    },
  );
  return res.portfolio;
}

export async function deleteNamedPortfolio(id: string): Promise<void> {
  await sidecarFetch<{ deleted: boolean }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function previewNamedImport(
  id: string,
  req: ImportRequest,
): Promise<ImportPreview> {
  const res = await sidecarFetch<{ preview: ImportPreview }>(
    `${BASE}/${encodeURIComponent(id)}/import/preview`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    },
  );
  return res.preview;
}

export async function commitNamedImport(
  id: string,
  req: ImportRequest,
): Promise<CommitResult> {
  return sidecarFetch<CommitResult>(`${BASE}/${encodeURIComponent(id)}/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
}

/** Text endpoints (CSV, template files). `sidecarFetch` only parses JSON. */
export async function fetchSidecarText(path: string): Promise<string> {
  const base = await waitForSidecarReady();
  const headers = new Headers();
  const token = await loadSidecarAuthToken();
  if (token) headers.set("X-ShowMe-Token", token);
  const res = await fetch(base + path, { headers });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.text();
}

export function exportPath(id: string, format: ImportFormat, kind: ImportKind): string {
  return `${BASE}/${encodeURIComponent(id)}/export?format=${format}&kind=${kind}`;
}

export function templatePath(format: ImportFormat, kind: ImportKind): string {
  return `${BASE}/template?format=${format}&kind=${kind}`;
}

/** Save text as a file through a temporary object URL (no new window). */
export function saveTextFile(filename: string, mime: string, text: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined" || !URL.createObjectURL)
    return false;
  try {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return true;
  } catch {
    return false;
  }
}

/** Read an uploaded file as text. */
export function readFileText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
    reader.readAsText(file);
  });
}

/** Format an ISO timestamp (ms epoch from the backend) as a short UTC date. */
export function updatedLabel(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  return new Date(ms).toISOString().slice(0, 10);
}

export const STATUS_LABEL: Record<RowStatus, string> = {
  ok: "Ready",
  warning: "Warning",
  error: "Error",
};

export const STATUS_TONE: Record<RowStatus, "positive" | "warn" | "negative"> = {
  ok: "positive",
  warning: "warn",
  error: "negative",
};

/** Key for remembering which named portfolio the PORT pane shows (per viewer). */
export const ACTIVE_PORTFOLIO_KEY = "port.namedPortfolio";

export function readActivePortfolio(): string | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_PORTFOLIO_KEY);
    return raw && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export function writeActivePortfolio(id: string | null): void {
  try {
    if (id) window.localStorage.setItem(ACTIVE_PORTFOLIO_KEY, id);
    else window.localStorage.removeItem(ACTIVE_PORTFOLIO_KEY);
  } catch {
    // Storage can be blocked; the selection then lasts for this view only.
  }
}
