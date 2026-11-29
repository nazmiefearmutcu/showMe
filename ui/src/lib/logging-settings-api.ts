/** Client for the sidecar's logging settings (GET/PUT /api/logging/settings). */
import { sidecarFetch } from "./sidecar";

export const LOG_LEVELS = ["debug", "info", "warning", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LoggingSettings {
  level: LogLevel;
  tags: Record<string, LogLevel>;
  json: boolean;
}

export interface LoggingStatus {
  settings: LoggingSettings;
  levels: LogLevel[];
  log_dir: string | null;
  current_file: string | null;
  current_file_bytes: number | null;
  effective_root_level: string;
}

const JSON_HEADERS = { "content-type": "application/json" };

export function fetchLoggingStatus(): Promise<LoggingStatus> {
  return sidecarFetch<LoggingStatus>("/api/logging/settings");
}

export function saveLoggingSettings(settings: LoggingSettings): Promise<LoggingStatus> {
  return sidecarFetch<LoggingStatus>("/api/logging/settings", {
    method: "PUT",
    headers: JSON_HEADERS,
    body: JSON.stringify(settings),
  });
}

/** Logger names are dotted lower-case words, as the backend accepts them. */
export function isValidLoggerName(name: string): boolean {
  return /^[a-z0-9_]+(\.[a-z0-9_]+)*$/.test(name) && name.length <= 80;
}
