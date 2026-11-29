/**
 * Connection export / import for the CONN pane.
 *
 * A connection file carries the connection metadata only: exchange, account
 * label, permissions. Secrets are never written, and an imported entry that
 * carries any secret-looking field is rejected rather than stored. The
 * verification stamp is not copied either, because a test has to run again
 * on the machine that imports the file.
 */
import type { CredentialRecord } from "./exchange-store";

export const CONNECTION_FILE_FORMAT = "showme.connections";
export const CONNECTION_FILE_VERSION = 1;

export interface ConnectionFileEntry {
  exchange_id: string;
  account_label: string;
  permissions: ("read" | "trade")[];
}

export interface ConnectionFile {
  format: typeof CONNECTION_FILE_FORMAT;
  version: typeof CONNECTION_FILE_VERSION;
  exported_at: string;
  /** Always "redacted": the file has no key material by construction. */
  secrets: "redacted";
  note: string;
  connections: ConnectionFileEntry[];
}

export interface ConnectionImportResult {
  ok: boolean;
  connections: ConnectionFileEntry[];
  /** Entries that were refused, with the 1-based position and the reason. */
  rejected: { position: number; reason: string }[];
  /** File-level problem (bad JSON, wrong format). Set when `ok` is false. */
  error?: string;
}

const MAX_CONNECTIONS = 500;
const MAX_LABEL = 120;
const MAX_EXCHANGE = 64;
const PERMISSIONS = ["read", "trade"] as const;

/** Field names that signal key material. Any of them rejects the entry. */
const SECRET_KEY = /(secret|passw|token|api[_-]?key|apikey|private|signature|passphrase)/i;

/** Known key shapes, by prefix. A match means the value is key material whatever its field is called. */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}$/i,
  /^AKIA[0-9A-Z]{16}$/,
  /^(ghp|gho|ghs|xox[abprs])[-_][A-Za-z0-9_-]{10,}$/i,
  /^AIza[0-9A-Za-z_-]{30,}$/,
  /^(bearer|basic)\s+\S{8,}$/i,
];

/**
 * True when a string looks like key material: a known key prefix, or one long
 * opaque run of letters and digits with no separators (the shape of most API
 * keys and secrets). Hyphenated names such as "binance-main-2024" do not match.
 */
export function looksLikeSecretValue(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (SECRET_VALUE_PATTERNS.some((re) => re.test(v))) return true;
  return (
    v.length >= 24 &&
    /^[A-Za-z0-9+/_=]+$/.test(v) &&
    /[A-Za-z]/.test(v) &&
    /[0-9]/.test(v)
  );
}

/** First key-looking string inside an entry, at any depth. Its value is never returned. */
function findSecretValue(node: unknown, path: string, depth = 0): string | null {
  if (depth > 4) return path;
  if (typeof node === "string") return looksLikeSecretValue(node) ? path : null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const hit = findSecretValue(node[i], `${path}[${i}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const hit = findSecretValue(value, path ? `${path}.${key}` : key, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

const HIDDEN_LABEL = "Connection (label hidden)";

export function buildConnectionFile(
  records: readonly CredentialRecord[],
  now: Date = new Date(),
): ConnectionFile {
  return {
    format: CONNECTION_FILE_FORMAT,
    version: CONNECTION_FILE_VERSION,
    exported_at: now.toISOString(),
    secrets: "redacted",
    note: "Secrets are not exported. Re-enter the API keys on the importing machine and run Test.",
    connections: records.map((r) => ({
      exchange_id: r.exchange_id,
      /* A label that looks like a key is never written to a file. */
      account_label: looksLikeSecretValue(r.account_label) ? HIDDEN_LABEL : r.account_label,
      permissions: r.permissions.filter((p): p is "read" | "trade" =>
        (PERMISSIONS as readonly string[]).includes(p),
      ),
    })),
  };
}

export function connectionFileName(now: Date = new Date()): string {
  return `showme-connections-${now.toISOString().slice(0, 10)}.json`;
}

/** Parse and validate an import file. Never throws; bad entries are listed. */
export function parseConnectionFile(text: string): ConnectionImportResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      ok: false,
      connections: [],
      rejected: [],
      error: "The file is not valid JSON.",
    };
  }
  if (!data || typeof data !== "object") {
    return {
      ok: false,
      connections: [],
      rejected: [],
      error: "The file is not a connection export.",
    };
  }
  const file = data as Record<string, unknown>;
  if (file.format !== CONNECTION_FILE_FORMAT) {
    return {
      ok: false,
      connections: [],
      rejected: [],
      error: "The file is not a ShowMe connection export.",
    };
  }
  if (file.version !== CONNECTION_FILE_VERSION) {
    return {
      ok: false,
      connections: [],
      rejected: [],
      error: `Unsupported connection file version ${String(file.version)}.`,
    };
  }
  if (!Array.isArray(file.connections)) {
    return {
      ok: false,
      connections: [],
      rejected: [],
      error: "The file has no connections list.",
    };
  }
  if (file.connections.length > MAX_CONNECTIONS) {
    return {
      ok: false,
      connections: [],
      rejected: [],
      error: `The file holds more than ${MAX_CONNECTIONS} connections.`,
    };
  }

  const connections: ConnectionFileEntry[] = [];
  const rejected: { position: number; reason: string }[] = [];
  file.connections.forEach((raw, index) => {
    const position = index + 1;
    const reject = (reason: string) => rejected.push({ position, reason });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return reject("Not a connection object.");
    }
    const entry = raw as Record<string, unknown>;
    const secretField = Object.keys(entry).find((key) => SECRET_KEY.test(key));
    if (secretField) {
      return reject(
        `Contains a secret field ("${secretField}"). Secrets are never imported.`,
      );
    }
    /* Key material can sit under an innocent field name, so the values are checked too.
       The reason names the field, never the value. */
    const secretValue = findSecretValue(entry, "");
    if (secretValue) {
      return reject(
        `"${secretValue}" holds a value that looks like a key. Secrets are never imported.`,
      );
    }
    const exchange = typeof entry.exchange_id === "string" ? entry.exchange_id.trim() : "";
    if (!exchange || exchange.length > MAX_EXCHANGE) {
      return reject("Missing or invalid exchange_id.");
    }
    const label = typeof entry.account_label === "string" ? entry.account_label.trim() : "";
    if (!label || label.length > MAX_LABEL) {
      return reject("Missing or invalid account_label.");
    }
    const rawPerms = Array.isArray(entry.permissions) ? entry.permissions : ["read"];
    const permissions = rawPerms.filter((p): p is "read" | "trade" =>
      (PERMISSIONS as readonly unknown[]).includes(p),
    );
    if (permissions.length === 0) {
      return reject("No valid permissions (read or trade).");
    }
    connections.push({
      exchange_id: exchange,
      account_label: label,
      permissions: Array.from(new Set(permissions)),
    });
  });

  return { ok: true, connections, rejected };
}

/** Save the export as a JSON download. Returns false when the host cannot download. */
export function downloadConnectionFile(filename: string, json: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  if (typeof URL.createObjectURL !== "function") return false;
  try {
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return true;
  } catch {
    return false;
  }
}
