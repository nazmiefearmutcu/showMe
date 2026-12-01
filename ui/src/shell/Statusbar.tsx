import { useEffect, useState } from "react";
import { useAppStore } from "@/lib/store";
import { StatusSection, StatusDivider } from "@/design-system";
import { PRESET_LABELS, readState, THEME_CHANGE_EVENT, type ThemeState } from "@/lib/theme";
import { formatTime, timezoneOffsetLabel, useTimezone } from "@/lib/timezone";
import { describeNyseMarketState, getNyseMarketState } from "@/lib/market-state";
import { worldClocks } from "@/lib/world-clocks";
import { useShowWorldClocks } from "@/lib/statusbar-prefs";
import { useTapeHealth, TAPE_LABEL, formatTickAge } from "@/lib/tape-health";
import { formatLatencyMs, useDeskHealth } from "@/lib/pane-contract-store";
import { CLOCK_ZONE_DEFAULT, useChoice } from "@/panes/welcome-grid/widgets/widget-storage";

/**
 * TapeHealthSection — the one honest "is my tape alive" pill (campaign
 * 2026-09-08, Lane B / U3). Aggregates the EXISTING quote-layer transport
 * registry (lib/tape-health.ts, fed by the multiplexer in market-data.ts)
 * into `LIVE · N sym · <age>` / RECONNECTING / DOWN. No polling loops and no
 * sockets here: state changes arrive via useSyncExternalStore, and the
 * staleness figure rides the Statusbar's existing 1 Hz clock re-render.
 * Hidden entirely when the desk has zero quote subscriptions — no tape, no
 * claim. Labels + age format are single-sourced in lib/tape-health.ts so
 * this pill and the Titlebar mini-tape can never drift (R3 L-2).
 */

function TapeHealthSection() {
  const health = useTapeHealth();
  if (health.totalSymbols === 0) return null;
  // Visible value: when the tape is down/reconnecting the desk still sees
  // how many symbols it WANTS ticks for; the tooltip must not call them
  // "streaming" though — only liveSymbols are actually streaming.
  const subscribed = health.totalSymbols;
  const streaming = health.state === "live" ? health.liveSymbols : 0;
  const ageMs =
    health.lastTickAt != null ? Math.max(0, Date.now() - health.lastTickAt) : null;
  const ageLabel = ageMs == null ? "—" : formatTickAge(ageMs);
  const tone =
    health.state === "live"
      ? "positive"
      : health.state === "reconnecting"
        ? "warn"
        : "negative";
  return (
    <>
      <StatusDivider />
      <span data-testid="tape-health" data-tape-state={health.state}>
        <StatusSection
          label="tape"
          value={`${TAPE_LABEL[health.state]} · ${subscribed} sym · ${ageLabel}`}
          tone={tone}
          withDot
          title={`Market data tape: ${TAPE_LABEL[health.state]} — ${streaming} streaming of ${subscribed} subscribed symbol${subscribed === 1 ? "" : "s"}, freshest tick ${ageLabel} ago`}
        />
      </span>
    </>
  );
}

/**
 * DeskHealthSection — desk-level rollup of per-pane contract health
 * (campaign 2026-09-11, Lane L4). Counts live / degraded / stale contracts
 * across every recorded pane, plus the worst declared latency and the
 * freshest update age. Hidden entirely when no pane has recorded a
 * contract — no data, no claim. The bar's existing 1 Hz clock re-render is
 * what keeps the staleness classification moving (no extra timers here).
 */
function DeskHealthSection() {
  const health = useDeskHealth();
  const total = health.live + health.degraded + health.stale;
  if (total === 0) return null;
  const parts = [`LIVE ${health.live}`];
  if (health.degraded > 0) parts.push(`DEGRADED ${health.degraded}`);
  if (health.stale > 0) parts.push(`STALE ${health.stale}`);
  if (health.worstLatencyMs != null) {
    parts.push(formatLatencyMs(health.worstLatencyMs));
  }
  const ageLabel =
    health.lastUpdatedAt != null
      ? formatTickAge(Math.max(0, Date.now() - health.lastUpdatedAt))
      : "—";
  parts.push(ageLabel);
  const tone =
    health.stale > 0 ? "negative" : health.degraded > 0 ? "warn" : "positive";
  return (
    <>
      <StatusDivider />
      <span
        data-testid="desk-health"
        data-desk-health={`${health.live}/${health.degraded}/${health.stale}`}
      >
        <StatusSection
          label="panes"
          value={parts.join(" · ")}
          tone={tone}
          withDot
          title={`Pane data health: ${health.live} live, ${health.degraded} degraded, ${health.stale} stale${health.worstLatencyMs != null ? ` · worst latency ${formatLatencyMs(health.worstLatencyMs)}` : ""} · last update ${ageLabel} ago`}
        />
      </span>
    </>
  );
}

export function Statusbar() {
  const status = useAppStore((s) => s.sidecarStatus);
  const port = useAppStore((s) => s.sidecarPort);
  const tz = useTimezone();
  const [now, setNow] = useState(() => new Date());
  const [themeLabel, setThemeLabel] = useState(() => PRESET_LABELS[readState().preset]);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const update = (event: Event) => {
      const detail = (event as CustomEvent<ThemeState>).detail;
      setThemeLabel(PRESET_LABELS[detail?.preset ?? readState().preset]);
    };
    window.addEventListener(THEME_CHANGE_EVENT, update);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, update);
  }, []);

  // Shared with the status clock tile (same persisted key). "local" keeps the
  // display timezone preference this bar has always shown.
  const [zone, setZone] = useChoice<"utc" | "local">(
    "clock-zone",
    ["utc", "local"],
    CLOCK_ZONE_DEFAULT,
  );
  const clock =
    zone === "utc"
      ? `${formatTime(now, { tz: "UTC", seconds: true })} UTC`
      : `${formatTime(now, { tz, seconds: true })} ${timezoneOffsetLabel(tz, now)}`;

  const tone =
    status === "healthy" ? "positive" : status === "crashed" ? "negative" : "warn";

  // Canonical NYSE state machine (lib/market-state). Replaces the heuristic
  // "UTC hours 13-21 ≈ NYSE" rule that lit MARKET / open on Saturday.
  const nyseState = getNyseMarketState(now);
  const marketDisplay = describeNyseMarketState(nyseState);
  // Optional segment: the NY / LON / TOK clocks, on by default (Preferences > Appearance).
  const showWorldClocks = useShowWorldClocks();

  return (
    // A11Y-05 P1: drop the footer-wide role="status" so the 1Hz clock no
    // longer makes screen readers announce the entire bar every second.
    // Only the runtime status section gets aria-live.
    <footer className="statusbar" aria-label="App status">
      <span className="u-inline-flex u-items-center u-h-full">
        <StatusSection
          label="theme"
          value={themeLabel}
          tone="muted"
        />
        <StatusDivider />
        <span role="status" aria-live="polite">
          <StatusSection
            label="runtime"
            value={
              <>
                {status}
                {port && <span className="u-text-mute statusbar__port-suffix">:{port}</span>}
              </>
            }
            tone={tone}
            withDot
          />
        </span>
        <StatusDivider />
        <TapeHealthSection />
        <DeskHealthSection />
      </span>
      <span
        className="u-inline-flex u-items-center u-h-full statusbar__market"
        data-testid="market-state"
        data-market-state={nyseState}
      >
        <StatusSection
          label="market"
          value={marketDisplay.label}
          tone={marketDisplay.tone}
          withDot={marketDisplay.withDot}
        />
      </span>
      {showWorldClocks ? (
        <span
          className="u-inline-flex u-items-center u-h-full statusbar__world-clocks"
          data-testid="world-clocks"
          title="Exchange-city clocks: New York, London, Tokyo (local time)"
        >
          {worldClocks(now).map((c) => (
            <span key={c.label} className="u-inline-flex u-items-center u-h-full">
              <StatusSection label={c.label} value={c.time} tone="muted" />
              <StatusDivider />
            </span>
          ))}
        </span>
      ) : null}
      <span className="u-inline-flex u-items-center u-h-full">
        {/* Click toggles UTC / local (the choice the status clock tile shows
            too). A button, not a live region, so the once-per-second time is
            not announced to screen readers. */}
        <button
          type="button"
          className="statusbar__clock"
          data-testid="statusbar-clock"
          data-zone={zone}
          aria-label={zone === "utc" ? "Clock in UTC. Switch to local time" : "Clock in local time. Switch to UTC"}
          title="Click to switch between UTC and local time"
          onClick={() => setZone(zone === "utc" ? "local" : "utc")}
        >
          {/* Law 4 (accent discipline): the clock is data, not chrome —
              full-contrast display ink instead of accent. */}
          <StatusSection value={clock} />
        </button>
      </span>
    </footer>
  );
}
