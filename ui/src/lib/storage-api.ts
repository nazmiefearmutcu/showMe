/** Client for the sidecar's storage manager (/api/storage/...). */
import { sidecarFetch } from "./sidecar";

export interface StorageFolder {
  bytes: number;
  files: number;
  clearable: boolean;
}

export interface StorageUsage {
  home: string;
  total_bytes: number;
  folders: Record<string, StorageFolder>;
  databases: { path: string; bytes: number }[];
  as_of: string;
  note: string;
}

export interface ClearResult {
  category: string;
  removed_files: number;
  freed_bytes: number;
  failed: number;
}

export interface SqlResult {
  database: string;
  columns: string[];
  rows: unknown[][];
  row_count: number;
  truncated: boolean;
  elapsed_ms: number;
  max_rows: number;
  mode: "read-only";
}

const JSON_HEADERS = { "content-type": "application/json" };

export function fetchStorageUsage(): Promise<StorageUsage> {
  return sidecarFetch<StorageUsage>("/api/storage/usage");
}

export function clearStorage(category: "cache" | "logs"): Promise<ClearResult> {
  return sidecarFetch<ClearResult>("/api/storage/clear", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ category }),
  });
}

export function runStorageSql(database: string, query: string): Promise<SqlResult> {
  return sidecarFetch<SqlResult>("/api/storage/sql", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ database, query }),
  });
}

/** A byte count as a short human figure ("1.2 MB"). Never a made-up value: null stays "—". */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
