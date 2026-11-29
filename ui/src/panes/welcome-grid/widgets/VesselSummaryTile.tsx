/**
 * Vessel summary home tile. Reads the VSLS function: the count of vessels seen in
 * the local AIS store, how many are moving, and the speed summary, with the time of
 * the newest fix. Without an AISStream key the tile names the key and shows no
 * vessel figures at all. Missing values are dashes, never zeros.
 */
import { useFunction } from "@/lib/useFunction";
import { StatCell, TileFooter, asOfLabel } from "./TileParts";

export interface VesselSummaryPayload {
  status: string;
  reason?: string | null;
  env?: string | null;
  vessels_loaded?: number | null;
  moving?: number | null;
  anchored?: number | null;
  speed_unknown?: number | null;
  avg_speed_kn?: number | null;
  max_speed_kn?: number | null;
  as_of?: string | null;
  window_hours?: number | null;
}

const KEY_ENV_FALLBACK = "AISSTREAM_API_KEY";

function count(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "—";
}

function knots(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `${value.toFixed(1)} kn`
    : "—";
}

export function VesselSummaryTile() {
  const result = useFunction<VesselSummaryPayload>({ code: "VSLS" });
  const payload = result.data?.data ?? null;

  if (!payload) {
    return (
      <div className="wgt" data-testid="widget-vessel-summary">
        {result.state === "error" ? (
          <p className="wgt__error" role="alert">
            The vessel summary is unavailable right now.
          </p>
        ) : (
          <p className="wgt__muted">Loading vessel summary</p>
        )}
        <TileFooter source="AISStream via local store" asOf="no data yet" />
      </div>
    );
  }

  if (payload.status === "key_missing") {
    const env = payload.env ?? KEY_ENV_FALLBACK;
    return (
      <div className="wgt" data-testid="widget-vessel-summary">
        <div data-testid="vessel-key-missing">
          <p>{payload.reason ?? `AISStream needs a free key. Set ${env}.`}</p>
          <p className="wgt__muted">
            Set <code>{env}</code> to a free AISStream key. No vessel is shown without it.
          </p>
        </div>
        <TileFooter source="AISStream" asOf="not configured" />
      </div>
    );
  }

  const asOfMs = payload.as_of ? Date.parse(payload.as_of) : null;
  const hours = payload.window_hours ?? null;
  return (
    <div className="wgt" data-testid="widget-vessel-summary">
      {payload.status === "provider_unavailable" ? (
        <p className="wgt__error" role="alert">
          {payload.reason ?? "The AIS feed is unavailable. Showing what the store holds."}
        </p>
      ) : null}
      {payload.status === "empty" ? (
        <p className="wgt__muted">
          No vessel positions are stored yet. Open the Maritime pane while AIS coverage is
          active.
        </p>
      ) : null}
      <div className="wgt__stats" data-testid="vessel-summary-stats">
        <StatCell
          label={hours ? `Vessels seen (${hours} h)` : "Vessels seen"}
          value={count(payload.vessels_loaded)}
          testId="vessel-stat-loaded"
        />
        <StatCell
          label="Moving"
          value={count(payload.moving)}
          testId="vessel-stat-moving"
        />
        <StatCell
          label="Anchored"
          value={count(payload.anchored)}
          testId="vessel-stat-anchored"
        />
        <StatCell
          label="Avg speed"
          value={knots(payload.avg_speed_kn)}
          testId="vessel-stat-avg"
        />
        <StatCell
          label="Top speed"
          value={knots(payload.max_speed_kn)}
          testId="vessel-stat-max"
        />
        <StatCell
          label="Speed not sent"
          value={count(payload.speed_unknown)}
          testId="vessel-stat-unknown"
        />
      </div>
      <TileFooter
        source="AISStream via local store"
        asOf={asOfLabel(asOfMs)}
        note={payload.as_of ? "Time of the newest fix" : undefined}
      />
    </div>
  );
}
