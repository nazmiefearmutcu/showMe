/**
 * MCP client API and pure helpers for the MCP Servers pane.
 *
 * Every call goes through sidecarFetch, so the sidecar auth token applies. The
 * helpers here are pure: they parse the forms the user types, build the tool
 * argument object from a JSON schema and filter the tool matrix. No function in
 * this file starts a server or calls a tool by itself; the pane does that only
 * on an explicit click.
 */
import { sidecarFetch } from "./sidecar";

export type McpStatus = "stopped" | "starting" | "running" | "error";
export type McpTransport = "stdio" | "http";

export interface McpServerRuntime {
  status: McpStatus;
  started_at: string | null;
  last_error: string | null;
  server_info: Record<string, unknown> | null;
  tool_count: number | null;
  log_lines: number;
  as_of: string;
}

export interface McpServer {
  id: string;
  name: string;
  transport: McpTransport;
  command: string;
  args: string[];
  env: Record<string, string>;
  env_keys: string[];
  url: string;
  headers: Record<string, string>;
  header_keys?: string[];
  /**
   * Where the env and header values live. "keychain": the OS keychain.
   * "file_pending_keychain": an older registry still holds them in the file until the keychain accepts them.
   */
  secret_storage?: "keychain" | "file_pending_keychain";
  auto_start: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
  runtime: McpServerRuntime;
}

export interface McpServerList {
  servers: McpServer[];
  count: number;
}

export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  [key: string]: unknown;
}

export interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  [key: string]: unknown;
}

export interface McpToolRow {
  name: string;
  description: string;
  input_schema: JsonSchema;
  write_like: boolean;
  enabled: boolean;
}

export interface McpToolList {
  server_id: string;
  server_name: string;
  tools: McpToolRow[];
  count: number;
  enabled_count: number;
  as_of: string;
}

export interface McpLogLine {
  seq: number;
  at: string;
  stream: string;
  line: string;
}

export interface McpLogs {
  server_id: string;
  lines: McpLogLine[];
  last_seq: number;
  as_of: string;
}

export interface McpCallResult {
  server_id: string;
  tool: string;
  ok: boolean;
  is_error: boolean;
  data_mode: string;
  source: string;
  as_of: string;
  truncated: boolean;
  bytes: number;
  result_id: string | null;
  result: unknown;
  preview?: string;
}

export interface McpResultPage {
  result_id: string;
  total_chars: number;
  offset: number;
  limit: number;
  text: string;
  has_more: boolean;
}

export interface McpExportCategory {
  id: string;
  label: string;
  function_count: number;
  enabled: boolean;
}

export interface McpExportFunction {
  code: string;
  tool: string;
  name: string;
  category: string;
  /** true when the user switched this function off inside an enabled category. */
  disabled: boolean;
}

export interface McpExportStatus {
  enabled_categories: string[];
  categories: McpExportCategory[];
  tool_count: number;
  tools: string[];
  /** Functions of enabled categories, with the user's per-function switch. */
  functions: McpExportFunction[];
  /** Codes the user switched off (saved through PUT disabled_functions). */
  disabled_functions: string[];
  /** Fixed deny list: functions never exported, whatever the user enables. */
  excluded_codes: string[];
  never_exported_categories: string[];
  state_path: string;
  stdio_supported: boolean;
  http_url: string;
  as_of: string;
}

export type McpExportClient = "claude_desktop" | "cursor" | "http";

/** One HTTP request to the export endpoint. No arguments or tokens are ever recorded. */
export interface McpActivityRow {
  ts: string;
  origin: string;
  method: string | null;
  tool: string | null;
  ok: boolean;
  error_code: number | string | null;
  duration_ms: number;
}

export interface McpActivityPayload {
  rows: McpActivityRow[];
  count: number;
  cap: number;
  as_of: string;
  scope: string;
}

export interface McpExportConfig {
  client: McpExportClient;
  file_hint: string;
  supported: boolean;
  config: Record<string, unknown> | null;
  text: string | null;
  notes: string[];
  as_of: string;
}

export interface McpServerDraft {
  name: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  envText: string;
  url: string;
  headersText: string;
  autoStart: boolean;
}

export const EMPTY_DRAFT: McpServerDraft = {
  name: "",
  transport: "stdio",
  command: "",
  argsText: "",
  envText: "",
  url: "",
  headersText: "",
  autoStart: false,
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/** One argument per line. Blank lines are dropped; spaces inside a line are kept. */
export function parseArgLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** KEY=VALUE per line (env) or Name: value per line (headers). Returns errors, never throws. */
export function parsePairLines(
  text: string,
  separator: "=" | ":",
  validKey: RegExp,
): { pairs: Record<string, string>; errors: string[] } {
  const pairs: Record<string, string> = {};
  const errors: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf(separator);
    if (at <= 0) {
      errors.push(
        `"${line}" needs the form ${separator === "=" ? "NAME=value" : "Name: value"}.`,
      );
      continue;
    }
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!validKey.test(key)) {
      errors.push(`"${key}" is not a valid name.`);
      continue;
    }
    pairs[key] = value;
  }
  return { pairs, errors };
}

/** Client-side checks that mirror the backend rules, so obvious mistakes never reach a POST. */
export function validateServerDraft(draft: McpServerDraft): string[] {
  const errors: string[] = [];
  if (!draft.name.trim()) errors.push("Name is required.");
  if (draft.name.trim().length > 64) errors.push("Name must be 64 characters or fewer.");
  if (draft.transport === "stdio") {
    if (!draft.command.trim())
      errors.push("A command is required for a local (stdio) server.");
  } else {
    const url = draft.url.trim();
    if (!/^https?:\/\/\S+$/i.test(url))
      errors.push("The URL must start with http:// or https://.");
  }
  errors.push(...parsePairLines(draft.envText, "=", ENV_KEY).errors);
  errors.push(...parsePairLines(draft.headersText, ":", HEADER_NAME).errors);
  return errors;
}

/** Request body for POST /api/mcp/servers. Only fields the chosen transport uses are sent. */
export function draftToBody(draft: McpServerDraft): Record<string, unknown> {
  const env = parsePairLines(draft.envText, "=", ENV_KEY).pairs;
  const headers = parsePairLines(draft.headersText, ":", HEADER_NAME).pairs;
  const base = {
    name: draft.name.trim(),
    transport: draft.transport,
    auto_start: draft.autoStart,
    enabled: true,
    env,
  };
  if (draft.transport === "stdio") {
    return {
      ...base,
      command: draft.command.trim(),
      args: parseArgLines(draft.argsText),
      url: "",
      headers: {},
    };
  }
  return { ...base, url: draft.url.trim(), headers, command: "", args: [] };
}

export interface McpSchemaField {
  name: string;
  kind: "string" | "enum" | "number" | "integer" | "boolean" | "json";
  required: boolean;
  description: string;
  options: string[];
  /** The enum's original values, so numeric and boolean choices are posted with their type. */
  enumValues: unknown[];
  defaultValue: unknown;
}

/** Turns a tool's input schema into flat form fields. Nested objects and arrays become JSON fields. */
export function schemaFields(schema: JsonSchema | null | undefined): McpSchemaField[] {
  const properties = schema?.properties ?? {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return Object.entries(properties).map(([name, prop]) => {
    const type = Array.isArray(prop.type) ? prop.type.find((t) => t !== "null") : prop.type;
    let kind: McpSchemaField["kind"] = "json";
    if (Array.isArray(prop.enum) && prop.enum.length > 0) kind = "enum";
    else if (type === "string") kind = "string";
    else if (type === "integer") kind = "integer";
    else if (type === "number") kind = "number";
    else if (type === "boolean") kind = "boolean";
    return {
      name,
      kind,
      required: required.has(name),
      description: typeof prop.description === "string" ? prop.description : "",
      options: kind === "enum" ? (prop.enum ?? []).map((v) => String(v)) : [],
      enumValues: kind === "enum" ? [...(prop.enum ?? [])] : [],
      defaultValue: prop.default,
    };
  });
}

export interface McpFormValues {
  [name: string]: string | boolean;
}

/**
 * Builds the arguments object from the form. Empty optional fields are omitted
 * so the server applies its own defaults. Errors name the field that is wrong.
 */
export function buildToolArguments(
  fields: McpSchemaField[],
  values: McpFormValues,
): { args: Record<string, unknown>; errors: string[] } {
  const args: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const field of fields) {
    const raw = values[field.name];
    if (field.kind === "boolean") {
      // Send a flag only when it differs from the schema default, so the server
      // keeps its own default for untouched checkboxes.
      const fallback = field.defaultValue === true;
      if (typeof raw === "boolean" && raw !== fallback) args[field.name] = raw;
      continue;
    }
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      if (field.required) errors.push(`${field.name} is required.`);
      continue;
    }
    if (field.kind === "enum") {
      // Match the typed text back to the schema's own value so 1 is posted as 1, not "1".
      const match = field.enumValues.find((value) => String(value) === text);
      if (match === undefined) {
        errors.push(`${field.name} must be one of: ${field.options.join(", ")}.`);
      } else {
        args[field.name] = match;
      }
    } else if (field.kind === "string") {
      args[field.name] = text;
    } else if (field.kind === "number" || field.kind === "integer") {
      const num = Number(text);
      if (!Number.isFinite(num)) {
        errors.push(`${field.name} must be a number.`);
        continue;
      }
      if (field.kind === "integer" && !Number.isInteger(num)) {
        errors.push(`${field.name} must be a whole number.`);
        continue;
      }
      args[field.name] = num;
    } else {
      try {
        args[field.name] = JSON.parse(text);
      } catch {
        errors.push(`${field.name} must be valid JSON.`);
      }
    }
  }
  return { args, errors };
}

/** Case-insensitive match on tool name or description. An empty query keeps every tool. */
export function filterTools(tools: McpToolRow[], query: string): McpToolRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return tools;
  return tools.filter(
    (tool) =>
      tool.name.toLowerCase().includes(needle) ||
      tool.description.toLowerCase().includes(needle),
  );
}

/** Lamp colour token for a runtime status. Stopped is neutral, never an error. */
export function statusTone(status: McpStatus): "positive" | "warn" | "negative" | "muted" {
  if (status === "running") return "positive";
  if (status === "starting") return "warn";
  if (status === "error") return "negative";
  return "muted";
}

export function statusLabel(status: McpStatus): string {
  if (status === "running") return "Running";
  if (status === "starting") return "Starting";
  if (status === "error") return "Error";
  return "Stopped";
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "Request failed.";
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const mcpApi = {
  listServers: () => sidecarFetch<McpServerList>("/api/mcp/servers"),
  createServer: (body: Record<string, unknown>) =>
    sidecarFetch<McpServer>("/api/mcp/servers", jsonInit("POST", body)),
  updateServer: (id: string, patch: Record<string, unknown>) =>
    sidecarFetch<unknown>(`/api/mcp/servers/${id}`, jsonInit("PUT", patch)),
  deleteServer: (id: string) =>
    sidecarFetch<{ server_id: string; deleted: boolean }>(`/api/mcp/servers/${id}`, {
      method: "DELETE",
    }),
  startServer: (id: string) =>
    sidecarFetch<McpServer>(`/api/mcp/servers/${id}/start`, { method: "POST" }),
  stopServer: (id: string) =>
    sidecarFetch<McpServer>(`/api/mcp/servers/${id}/stop`, { method: "POST" }),
  restartServer: (id: string) =>
    sidecarFetch<McpServer>(`/api/mcp/servers/${id}/restart`, { method: "POST" }),
  logs: (id: string, after: number) =>
    sidecarFetch<McpLogs>(`/api/mcp/servers/${id}/logs?limit=200&after=${after}`),
  tools: (id: string) => sidecarFetch<McpToolList>(`/api/mcp/tools?server_id=${id}`),
  setToolEnabled: (id: string, name: string, enabled: boolean) =>
    sidecarFetch<{ updated: number; enabled: boolean }>(
      `/api/mcp/tools/${id}/${encodeURIComponent(name)}`,
      jsonInit("PUT", { enabled }),
    ),
  bulkTools: (id: string, enabled: boolean, names: string[]) =>
    sidecarFetch<{ updated: number; enabled: boolean }>(
      `/api/mcp/tools/${id}/bulk`,
      jsonInit("POST", { enabled, names }),
    ),
  call: (serverId: string, tool: string, args: Record<string, unknown>) =>
    sidecarFetch<McpCallResult>(
      "/api/mcp/call",
      jsonInit("POST", { server_id: serverId, tool, arguments: args }),
    ),
  readResult: (resultId: string, offset: number, limit: number) =>
    sidecarFetch<McpResultPage>(
      `/api/mcp/results/${resultId}?offset=${offset}&limit=${limit}`,
    ),
  exportStatus: () => sidecarFetch<McpExportStatus>("/api/mcp/export"),
  setExportCategories: (enabled: string[]) =>
    sidecarFetch<McpExportStatus>(
      "/api/mcp/export",
      jsonInit("PUT", { enabled_categories: enabled }),
    ),
  setExportDisabledFunctions: (codes: string[]) =>
    sidecarFetch<McpExportStatus>(
      "/api/mcp/export",
      jsonInit("PUT", { disabled_functions: codes }),
    ),
  exportConfig: (client: McpExportClient) =>
    sidecarFetch<McpExportConfig>(`/api/mcp/export/config?client=${client}`),
  exportActivity: () => sidecarFetch<McpActivityPayload>("/api/mcp/export/activity"),
};
