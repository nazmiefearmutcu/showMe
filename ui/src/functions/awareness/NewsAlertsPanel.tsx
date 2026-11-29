/**
 * News alert settings and the delivered alerts list, shown in NALRT.
 *
 * Alert types are toggled on the server (watch matches, critical stories, volume spikes) and
 * the age cutoff says how old a story can be and still alert, so a launch does not flood the
 * user with old stories. The list is the alert log the scanner writes; nothing is invented here.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { hhmmUtc } from "./format";
import {
  listNewsAlerts,
  saveAlertSettings,
  type AlertSettings,
  type NewsAlert,
} from "./monitors";

const ALERT_REFRESH_MS = 60_000;
const AGE_OPTIONS: readonly number[] = [1, 3, 6, 24];

const KIND_LABEL: Record<NewsAlert["kind"], string> = {
  monitor: "Watch",
  critical: "Critical",
  volume: "Volume",
};

/** The standard cutoffs, plus the saved value when it is not one of them, so the select always shows it. */
function ageOptions(current: number): number[] {
  return AGE_OPTIONS.includes(current) ? [...AGE_OPTIONS] : [...AGE_OPTIONS, current].sort((a, b) => a - b);
}

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

export function NewsAlertsPanel() {
  const [alerts, setAlerts] = useState<NewsAlert[] | null>(null);
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [lastScan, setLastScan] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const tick = useVisibilityTick(ALERT_REFRESH_MS);
  const mounted = useRef(true);

  const load = useCallback(() => {
    listNewsAlerts(50)
      .then((res) => {
        if (!mounted.current) return;
        setAlerts(res.items);
        setSettings(res.settings ?? null);
        setLastScan(res.lastScanUtc);
        setError(null);
      })
      .catch((e: unknown) => {
        if (!mounted.current) return;
        setError(messageOf(e, "Alerts unavailable"));
      });
  }, []);

  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (tick > 0) load();
  }, [tick, load]);

  const change = async (patch: Partial<AlertSettings>) => {
    setSaveError(null);
    const previous = settings;
    setSettings((s) => (s ? { ...s, ...patch } : s));
    try {
      const saved = await saveAlertSettings(patch);
      setSettings(saved);
    } catch (e: unknown) {
      setSettings(previous);
      setSaveError(messageOf(e, "The setting could not be saved."));
    }
  };

  return (
    <div className="aw-alerts" aria-label="News alert settings and history">
      <fieldset className="aw-alerts__settings">
        <legend className="aw-muted">Alert types</legend>
        {settings ? (
          <>
            <label>
              <input
                type="checkbox"
                checked={settings.monitor_hits}
                onChange={(e) => void change({ monitor_hits: e.target.checked })}
              />
              Watch matches
            </label>
            <label>
              <input
                type="checkbox"
                checked={settings.critical}
                onChange={(e) => void change({ critical: e.target.checked })}
              />
              Critical stories (importance 85+)
            </label>
            <label>
              <input
                type="checkbox"
                checked={settings.volume_spikes}
                onChange={(e) => void change({ volume_spikes: e.target.checked })}
              />
              Volume spikes by topic
            </label>
            <label>
              Ignore stories older than{" "}
              <select
                className="aw-input"
                aria-label="Ignore stories older than"
                value={settings.max_age_hours}
                onChange={(e) => void change({ max_age_hours: Number(e.target.value) })}
              >
                {ageOptions(settings.max_age_hours).map((h) => (
                  <option key={h} value={h}>
                    {h}h
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <span className="aw-muted">
            {error ? "Settings unavailable" : "Loading settings"}
          </span>
        )}
      </fieldset>
      {saveError ? (
        <p className="aw-drawer__empty" role="alert">
          {saveError}
        </p>
      ) : null}

      <p className="aw-muted aw-alerts__source">
        Source: local alert log written by the background news scanner (once a minute).{" "}
        {lastScan
          ? `Last scan ${hhmmUtc(lastScan)} UTC.`
          : "The scanner has not reported a run yet."}
      </p>
      {error ? (
        <p className="aw-drawer__empty" role="alert">
          Alert history unavailable: {error}
        </p>
      ) : alerts === null ? (
        <p className="aw-drawer__empty">Loading alerts</p>
      ) : alerts.length === 0 ? (
        <p className="aw-drawer__empty">
          No alerts delivered yet. The news scanner checks once a minute, and a story alerts
          only when it was published within the last {settings?.max_age_hours ?? 1}h.
        </p>
      ) : (
        <ul className="aw-alerts__list" aria-label="Delivered alerts">
          {alerts.map((a) => (
            <li key={a.dedupe_key} className="aw-alerts__item">
              <span className="aw-alerts__time aw-mono">{hhmmUtc(a.created_utc)}</span>
              <span
                className={`aw-alerts__kind${a.kind === "critical" ? " aw-alerts__kind--critical" : ""}`}
              >
                {KIND_LABEL[a.kind]}
              </span>
              <span>
                <span>{a.title}</span>
                <span className="aw-alerts__detail"> {a.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
