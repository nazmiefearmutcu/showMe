/**
 * Status and clock tile: UTC and local time, the NYSE session, feed lamps
 * (sidecar reachable, live quote transport) and the sidecar round-trip time.
 * A lamp that has no evidence yet says "checking", never "ok".
 */
import { useEffect, useState } from "react";
import { fetchHealth } from "@/lib/sidecar";
import { useLiveQuotes } from "@/lib/market-data";
import { describeNyseMarketState, getNyseMarketState } from "@/lib/market-state";
import { useVisibilityTick } from "@/lib/useVisibilityTick";
import { StatCell, TileFooter, asOfLabel } from "./TileParts";
import { CLOCK_ZONE_DEFAULT, useChoice } from "./widget-storage";
import { formatUtcClock } from "./widget-math";

const HEALTH_INTERVAL_MS = 30_000;
const LAMP_SYMBOL = "SPY";

interface HealthState {
  status: "checking" | "ok" | "down";
  latencyMs: number | null;
  checkedAt: number | null;
  memoryMb: number | null;
  memoryKind: string | null;
  memoryReason: string | null;
}

export function StatusClockTile() {
  const clockTick = useVisibilityTick(1_000);
  const healthTick = useVisibilityTick(HEALTH_INTERVAL_MS);
  const [health, setHealth] = useState<HealthState>({
    status: "checking",
    latencyMs: null,
    checkedAt: null,
    memoryMb: null,
    memoryKind: null,
    memoryReason: null,
  });
  const quotes = useLiveQuotes([LAMP_SYMBOL]);
  const lamp = quotes[LAMP_SYMBOL]?.transportState ?? "idle";

  useEffect(() => {
    let cancelled = false;
    const started = performance.now();
    fetchHealth()
      .then((h) => {
        if (cancelled) return;
        setHealth({
          status: h.ok ? "ok" : "down",
          latencyMs: Math.round(performance.now() - started),
          checkedAt: Date.now(),
          memoryMb: typeof h.memory_mb === "number" && Number.isFinite(h.memory_mb) ? h.memory_mb : null,
          memoryKind: h.memory_kind ?? null,
          memoryReason: h.memory_reason ?? null,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setHealth({
          status: "down",
          latencyMs: null,
          checkedAt: Date.now(),
          memoryMb: null,
          memoryKind: null,
          memoryReason: "sidecar not reachable",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [healthTick]);

  const [zone, setZone] = useChoice<"utc" | "local">(
    "clock-zone",
    ["utc", "local"],
    CLOCK_ZONE_DEFAULT,
  );
  const now = new Date();
  const market = describeNyseMarketState(getNyseMarketState(now));
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  const localTime = now.toLocaleTimeString(undefined, { hour12: false });

  return (
    <div className="wgt" data-testid="widget-status-clock" data-tick={clockTick}>
      <div className="wgt__clock">
        <StatCell
          label={zone === "utc" ? "UTC" : localZone}
          value={zone === "utc" ? formatUtcClock(now) : localTime}
          testId="clock-primary"
        />
        <button
          type="button"
          className="wgt__btn"
          aria-pressed={zone === "local"}
          aria-label={zone === "utc" ? "Show local time" : "Show UTC"}
          onClick={() => setZone(zone === "utc" ? "local" : "utc")}
          data-testid="clock-zone-toggle"
        >
          {zone === "utc" ? "Local" : "UTC"}
        </button>
        <StatCell
          label="Other zone"
          value={zone === "utc" ? localTime : formatUtcClock(now)}
          testId="clock-secondary"
        />
      </div>
      <StatCell label="NYSE session" value={market.label} testId="clock-market" />
      <ul className="wgt__lamps" aria-label="Feed status">
        <li>
          <Lamp
            tone={health.status === "ok" ? "ok" : health.status === "down" ? "bad" : "wait"}
            label={
              health.status === "ok"
                ? "Sidecar reachable"
                : health.status === "down"
                  ? "Sidecar not reachable"
                  : "Sidecar: checking"
            }
          />
        </li>
        <li>
          <Lamp
            tone={
              lamp === "live"
                ? "ok"
                : lamp === "offline" || lamp === "error"
                  ? "bad"
                  : "wait"
            }
            label={`Quote stream: ${lamp}`}
          />
        </li>
      </ul>
      <StatCell
        label="API latency"
        value={health.latencyMs == null ? "—" : `${health.latencyMs} ms`}
        testId="clock-latency"
      />
      <StatCell
        label={memoryLabel(health.memoryKind)}
        value={health.memoryMb == null ? "—" : formatMemory(health.memoryMb)}
        title={health.memoryMb == null ? health.memoryReason ?? undefined : undefined}
        testId="clock-memory"
      />
      <TileFooter
        source="local clock; sidecar /api/health; quote transport"
        asOf={asOfLabel(health.checkedAt)}
      />
    </div>
  );
}

/** Names what the sidecar figure measures, so a peak is never shown as current use. */
function memoryLabel(kind: string | null): string {
  if (kind === "working_set" || kind === "rss") return "Sidecar memory";
  if (kind === "peak_rss") return "Sidecar memory (peak)";
  return "Sidecar memory";
}

function formatMemory(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.round(mb)} MB`;
}

function Lamp({ tone, label }: { tone: "ok" | "bad" | "wait"; label: string }) {
  return (
    <span className={`wgt__lamp wgt__lamp--${tone}`}>
      <span className="wgt__lamp-dot" aria-hidden />
      {label}
    </span>
  );
}
