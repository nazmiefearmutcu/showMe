/**
 * Preferences client for LLM settings and provider API keys.
 *
 * Keys go to the sidecar, which stores them in the OS vault. The responses
 * only ever carry a masked preview, so no key value is kept in browser
 * storage or React state after a save.
 */
import { sidecarFetch } from "./sidecar";

export type LlmProvider = "anthropic" | "openai" | "openai_compatible";

export interface LlmSettings {
  provider: LlmProvider;
  model: string;
  base_url: string;
  temperature: number;
  max_tokens: number;
  system_prompt: string;
  daily_cap_usd: number;
}

export interface KeyStatus {
  id: string;
  label: string;
  kind: "llm" | "data";
  env: string;
  note: string;
  configured: boolean;
  source: "environment" | "keychain" | null;
  masked: string | null;
  stored_in_vault: boolean;
  vault_error: string | null;
  testable: boolean;
}

export interface LlmConfigResponse {
  settings: LlmSettings;
  providers: KeyStatus[];
  active: { provider: LlmProvider; model: string; configured: boolean };
  limits: {
    temperature: [number, number];
    max_tokens: [number, number];
    daily_cap_usd: [number, number];
    system_prompt_chars: number;
  };
  models_defaults: Record<LlmProvider, string>;
}

export interface ModelListResult {
  ok: boolean;
  models: string[];
  as_of: string | null;
  error: string | null;
  message: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  latency_ms: number | null;
  model?: string;
  error: string | null;
  message: string | null;
}

export interface KeysResponse {
  providers: KeyStatus[];
  backend: string;
}

const JSON_HEADERS = { "content-type": "application/json" };

export function fetchLlmConfig(): Promise<LlmConfigResponse> {
  return sidecarFetch<LlmConfigResponse>("/api/llm/config");
}

/**
 * Fired on window after the active provider, model or a provider key changes, so
 * the header pills (ASK, AGENT) re-read the configuration without a reload.
 */
export const LLM_CONFIG_CHANGED_EVENT = "showme:llm-config-changed";

function announceLlmConfigChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(LLM_CONFIG_CHANGED_EVENT));
}

export async function saveLlmConfig(patch: Partial<LlmSettings>): Promise<LlmConfigResponse> {
  const next = await sidecarFetch<LlmConfigResponse>("/api/llm/config", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  announceLlmConfigChanged();
  return next;
}

export function fetchLlmModels(
  provider: LlmProvider,
  baseUrl?: string,
): Promise<ModelListResult> {
  const params = new URLSearchParams({ provider });
  if (baseUrl !== undefined) params.set("base_url", baseUrl);
  return sidecarFetch<ModelListResult>(`/api/llm/models?${params.toString()}`);
}

export function testLlmConnection(
  provider: LlmProvider,
  model?: string,
  baseUrl?: string,
): Promise<ConnectionTestResult> {
  return sidecarFetch<ConnectionTestResult>("/api/llm/test", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ provider, model, base_url: baseUrl }),
  });
}

export function fetchKeys(): Promise<KeysResponse> {
  return sidecarFetch<KeysResponse>("/api/keys");
}

export async function saveKey(id: string, value: string): Promise<KeyStatus> {
  const status = await sidecarFetch<KeyStatus>(`/api/keys/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify({ value }),
  });
  announceLlmConfigChanged();
  return status;
}

export async function deleteKey(id: string): Promise<{ deleted: boolean; status: KeyStatus }> {
  const res = await sidecarFetch<{ deleted: boolean; status: KeyStatus }>(
    `/api/keys/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  announceLlmConfigChanged();
  return res;
}

export interface KeyTestResult {
  ok: boolean;
  latency_ms: number | null;
  /** HTTP status of the provider's answer; null when no answer came back. */
  http_status?: number | null;
  /** The probe URL with the key masked as "***". Never contains the key. */
  redacted_url?: string | null;
  error: string | null;
  message: string | null;
  status?: KeyStatus;
}

/** One line for the secrets row: the outcome, latency, HTTP status and the masked URL asked. */
export function describeKeyTest(res: KeyTestResult): string {
  const head = res.ok ? "Verified" : (res.message ?? res.error ?? "Test failed");
  /* The failure message usually names the HTTP status already. */
  const statusShown = res.http_status != null && head.startsWith(`HTTP ${res.http_status}`);
  const stats = [
    res.latency_ms != null ? `${res.latency_ms} ms` : null,
    res.http_status != null && !statusShown ? `HTTP ${res.http_status}` : null,
    res.redacted_url ?? null,
  ];
  return [head, ...stats].filter((part): part is string => Boolean(part)).join(" · ");
}

export function testKey(id: string): Promise<KeyTestResult> {
  return sidecarFetch<KeyTestResult>(`/api/keys/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}
