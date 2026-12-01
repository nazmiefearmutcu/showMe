/**
 * Keyword monitors and news alert settings (GET /api/news/monitors/state, monitor CRUD,
 * GET /api/news/alerts, GET|PUT /api/news/alert-settings).
 *
 * One shared store backs every `useMonitors()` caller, so the watch counter in the feed header,
 * the row stripes and the drawer's Matches section all read the same state. The state is
 * refreshed every minute while anything is subscribed (the server scans the news window on its
 * own cycle, so the view only has to read it). Mutations refresh the store straight away.
 *
 * Nothing here invents a count: the header shows what the server returned, and a failed read
 * is shown as unavailable with the reason.
 */
import { useCallback, useMemo, useSyncExternalStore } from "react";

export const MONITOR_POLL_MS = 60_000;

export type WatchColor = "accent" | "positive" | "negative" | "warn";
export const WATCH_COLORS: readonly WatchColor[] = [
  "accent",
  "positive",
  "negative",
  "warn",
];

export const WATCH_COLOR_LABEL: Record<WatchColor, string> = {
  accent: "Accent",
  positive: "Green",
  negative: "Red",
  warn: "Amber",
};

export interface Monitor {
  id: string;
  label: string;
  keywords: string[];
  color: WatchColor;
  enabled: boolean;
  created_utc: string;
  updated_utc: string;
}

export interface MonitorHit {
  monitor_id: string;
  label: string;
  color: WatchColor;
  matched: string[];
  hit_utc: string;
}

export interface AlertSettings {
  monitor_hits: boolean;
  critical: boolean;
  volume_spikes: boolean;
  max_age_hours: number;
}

export interface MonitorsState {
  monitors: Monitor[];
  watches: number;
  hits: Record<string, MonitorHit[]>;
  hit_stories: number;
  window_hours: number;
  last_scan_utc: string | null;
  as_of: string;
  settings: AlertSettings;
}

export interface NewsAlert {
  dedupe_key: string;
  kind: "monitor" | "critical" | "volume";
  story_id: string | null;
  monitor_id: string | null;
  title: string;
  detail: string;
  severity: string | null;
  created_utc: string;
}

export interface MonitorInput {
  label: string;
  keywords: string[];
  color?: WatchColor | null;
  enabled?: boolean;
}

export type MonitorPatch = Partial<MonitorInput>;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const mod = await import("@/lib/sidecar");
  return mod.sidecarFetch<T>(path, init);
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** Reads the monitor state; a reply missing its lists or hit map is read as empty, never as a crash. */
export async function fetchMonitorsState(): Promise<MonitorsState> {
  const raw = await call<Partial<MonitorsState> | null>("/api/news/monitors/state");
  const body = raw && typeof raw === "object" ? raw : {};
  return {
    ...body,
    monitors: Array.isArray(body.monitors) ? body.monitors : [],
    hits: body.hits && typeof body.hits === "object" ? body.hits : {},
  } as MonitorsState;
}

export async function createMonitorRequest(input: MonitorInput): Promise<Monitor> {
  const res = await call<{ item: Monitor }>("/api/news/monitors", jsonInit("POST", input));
  return res.item;
}

export async function updateMonitorRequest(
  id: string,
  patch: MonitorPatch,
): Promise<Monitor> {
  const res = await call<{ item: Monitor }>(
    `/api/news/monitors/${encodeURIComponent(id)}`,
    jsonInit("PATCH", patch),
  );
  return res.item;
}

export async function deleteMonitorRequest(id: string): Promise<boolean> {
  const res = await call<{ deleted: boolean }>(
    `/api/news/monitors/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return Boolean(res?.deleted);
}

export async function listNewsAlerts(limit = 50): Promise<{
  items: NewsAlert[];
  settings: AlertSettings;
  lastScanUtc: string | null;
}> {
  const res = await call<{
    items?: NewsAlert[];
    settings?: AlertSettings;
    last_scan_utc?: string | null;
  }>(`/api/news/alerts?limit=${limit}`);
  return {
    items: Array.isArray(res?.items) ? res.items : [],
    settings: res?.settings as AlertSettings,
    lastScanUtc: res?.last_scan_utc ?? null,
  };
}

export async function saveAlertSettings(
  patch: Partial<AlertSettings>,
): Promise<AlertSettings> {
  const res = await call<{ settings: AlertSettings }>(
    "/api/news/alert-settings",
    jsonInit("PUT", patch),
  );
  return res.settings;
}

/** CSS colour for a watch colour; theme tokens only. */
export function watchColorVar(color: string | null | undefined): string {
  switch (color) {
    case "positive":
      return "var(--positive)";
    case "negative":
      return "var(--negative)";
    case "warn":
      return "var(--warn)";
    default:
      return "var(--accent)";
  }
}

/** Comma-separated keyword text to the list the server stores (trimmed, non-empty). */
export function keywordsFromText(text: string): string[] {
  return text
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

interface StoreState {
  state: MonitorsState | null;
  error: string | null;
}

let store: StoreState = { state: null, error: null };
let inflight: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function publish(next: StoreState) {
  store = next;
  listeners.forEach((listener) => listener());
}

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : "Monitors unavailable";
}

export function refreshMonitors(): Promise<void> {
  if (inflight) return inflight;
  inflight = fetchMonitorsState()
    .then((state) => publish({ state, error: null }))
    .catch((e: unknown) => publish({ state: store.state, error: messageOf(e) }))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshMonitors();
    timer = setInterval(() => void refreshMonitors(), MONITOR_POLL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function snapshot(): StoreState {
  return store;
}

/** Test seam: drop the shared state so each test starts unloaded. */
export function resetMonitorStoreForTests(): void {
  store = { state: null, error: null };
  inflight = null;
  if (timer !== null) clearInterval(timer);
  timer = null;
  listeners.clear();
}

export interface Monitors {
  /** The state has been read at least once. */
  loaded: boolean;
  /** Why the last read failed, or null. */
  error: string | null;
  monitors: Monitor[];
  watches: number;
  hitStories: number;
  windowHours: number;
  lastScanUtc: string | null;
  asOf: string | null;
  settings: AlertSettings | null;
  /** Hits for one story, as the server grouped them. Empty when none. */
  hitsFor: (storyId: string) => MonitorHit[];
  refresh: () => Promise<void>;
  create: (input: MonitorInput) => Promise<Monitor>;
  update: (id: string, patch: MonitorPatch) => Promise<Monitor>;
  remove: (id: string) => Promise<boolean>;
}

const NO_HITS: MonitorHit[] = [];

export function useMonitors(): Monitors {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const state = current.state;

  const hitsFor = useCallback(
    (storyId: string) => state?.hits?.[storyId] ?? NO_HITS,
    [state],
  );

  return useMemo<Monitors>(
    () => ({
      loaded: state !== null,
      error: current.error,
      monitors: state?.monitors ?? [],
      watches: state?.watches ?? 0,
      hitStories: state?.hit_stories ?? 0,
      windowHours: state?.window_hours ?? 24,
      lastScanUtc: state?.last_scan_utc ?? null,
      asOf: state?.as_of ?? null,
      settings: state?.settings ?? null,
      hitsFor,
      refresh: refreshMonitors,
      create: async (input) => {
        const item = await createMonitorRequest(input);
        await refreshMonitors();
        return item;
      },
      update: async (id, patch) => {
        const item = await updateMonitorRequest(id, patch);
        await refreshMonitors();
        return item;
      },
      remove: async (id) => {
        const ok = await deleteMonitorRequest(id);
        await refreshMonitors();
        return ok;
      },
    }),
    [state, current.error, hitsFor],
  );
}
