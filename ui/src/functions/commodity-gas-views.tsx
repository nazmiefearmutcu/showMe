/**
 * Natural gas views shared by BGAS and NGAS: the NG=F versus Henry Hub spot basis, and
 * the EIA series browser (Henry Hub spot, WTI, weekly storage).
 *
 * Honesty contract: every number comes from the backend. The basis needs an EIA key, so
 * without one the view names the missing key and draws nothing. The EIA view reads the
 * explorer's EIA presets (DEXP), states the last observation date and names the source.
 */
import type { CSSProperties, ReactNode } from "react";
import { Empty, Skeleton } from "@/design-system";
import { TimeSeriesChart } from "@/viz";
import { SegmentedControl } from "./function-controls";

export interface GasBasisRow {
  date: string;
  futures: number;
  spot: number;
  basis: number;
}

export interface GasBasisPayload {
  status?: string;
  reason?: string | null;
  basis_rows?: GasBasisRow[];
  basis_as_of?: string | null;
  spot_as_of?: string | null;
  futures_as_of?: string | null;
  methodology?: string;
  next_actions?: string[];
}

/** The explorer presets the EIA tab can select (DEXP mode fetch). */
export const EIA_SERIES_OPTIONS = [
  {
    value: "eia-henry-hub",
    label: "Henry Hub",
    title: "EIA Henry Hub natural gas spot price (RNGWHHD)",
  },
  { value: "eia-wti", label: "WTI", title: "EIA WTI Cushing crude oil spot price (RWTC)" },
  {
    value: "eia-gas-storage",
    label: "Storage",
    title: "EIA weekly working gas in storage, Lower 48 (NW2_EPG0_SWO_R48_BCF)",
  },
] as const;
export type EiaSeriesId = (typeof EIA_SERIES_OPTIONS)[number]["value"];
export const EIA_SERIES_IDS = EIA_SERIES_OPTIONS.map((o) => o.value) as EiaSeriesId[];

export interface GasEiaObservation {
  date: string;
  value: number | null;
}

export interface GasEiaPayload {
  status?: string;
  /** Finer reason from DEXP: the envelope status is provider_unavailable for a missing key. */
  data_state?: string;
  reason?: string | null;
  next_actions?: string[];
  source?: string;
  endpoint?: string;
  as_of?: string | null;
  window_start?: string | null;
  series?: {
    title?: string;
    unit?: string;
    observations?: GasEiaObservation[];
  };
}

const EIA_KEY_NAME = "EIA_API_KEY";

/**
 * DEXP reports a missing EIA key as status provider_unavailable with data_state key_missing
 * (dexp.py _state), so the key state is read from data_state, not from status.
 */
function isEiaKeyMissing(payload: GasEiaPayload | undefined): boolean {
  return payload?.data_state === "key_missing" || payload?.status === "key_missing";
}

export function GasBasisView({
  state,
  payload,
  error,
  refetch,
  code,
}: {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  payload: GasBasisPayload | undefined;
  error: Error | null | undefined;
  refetch: () => void;
  code: string;
}) {
  if (state === "loading" || state === "idle") {
    return (
      <div className="u-grid-gap-8" data-testid="gas-basis-loading">
        <Skeleton height={56} />
        <Skeleton height={180} />
      </div>
    );
  }
  if (state === "error") {
    return (
      <Empty
        title="Basis request failed"
        body={error?.message ?? "—"}
        icon="!"
        action={
          <button onClick={refetch} className="btn">
            Retry
          </button>
        }
      />
    );
  }
  if (payload?.status === "needs_eia_key") {
    return (
      <Empty
        title={`Needs ${EIA_KEY_NAME}`}
        body={
          payload.reason ??
          `The basis needs the EIA Henry Hub spot series. Set ${EIA_KEY_NAME} to see it.`
        }
        icon="∅"
        action={null}
      />
    );
  }
  const points = payload?.basis_rows ?? [];
  if (payload?.status !== "ok" || points.length < 2) {
    return (
      <Empty
        title={
          payload?.status === "provider_unavailable"
            ? "Basis unavailable"
            : "No overlapping dates"
        }
        body={
          payload?.reason ??
          "NG=F and the EIA Henry Hub spot series share no dates in this window."
        }
        icon="∅"
        action={
          <button onClick={refetch} className="btn">
            Retry
          </button>
        }
      />
    );
  }
  const latest = points[points.length - 1];
  const sign = latest.basis > 0 ? "+" : "";
  return (
    <div className="u-grid-gap-14" data-testid={`${code.toLowerCase()}-basis-view`}>
      <div style={basisCardStyle}>
        <span style={basisLabelStyle}>Latest basis</span>
        <span style={basisValueStyle}>
          {sign}
          {latest.basis.toLocaleString("en-US", { maximumFractionDigits: 4 })}
          <span style={basisUnitStyle}> USD/MMBtu</span>
        </span>
        <span style={basisLabelStyle}>
          NG=F {latest.futures.toLocaleString("en-US", { maximumFractionDigits: 4 })} · spot{" "}
          {latest.spot.toLocaleString("en-US", { maximumFractionDigits: 4 })} ·{" "}
          {latest.date}
        </span>
      </div>
      <TimeSeriesChart
        series={[
          {
            id: "ngf-basis",
            label: "NG=F minus Henry Hub spot",
            points: points.map((p) => ({ t: Date.parse(p.date), v: p.basis })),
          },
        ]}
        title="NG=F minus Henry Hub spot"
        subtitle="USD/MMBtu · daily · dates both series observe"
        height={200}
        allowTypeSwitch
        source="Yahoo NG=F futures · EIA RNGWHHD spot"
        asOf={payload?.basis_as_of ?? null}
        note={`basis = futures close minus spot · NG=F as of ${payload?.futures_as_of ?? "—"} · spot as of ${payload?.spot_as_of ?? "—"}`}
        exportName={`${code.toLowerCase()}-basis`}
        testId={`${code.toLowerCase()}-basis-chart`}
      />
    </div>
  );
}

export function GasEiaView({
  state,
  payload,
  error,
  refetch,
  seriesId,
  onSeriesChange,
}: {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  payload: GasEiaPayload | undefined;
  error: Error | null | undefined;
  refetch: () => void;
  seriesId: EiaSeriesId;
  onSeriesChange: (next: EiaSeriesId) => void;
}) {
  const picker = (
    <SegmentedControl
      label="EIA"
      value={seriesId}
      options={EIA_SERIES_OPTIONS}
      onChange={onSeriesChange}
      title="EIA series"
    />
  );
  let body: ReactNode;
  if (state === "loading" || state === "idle") {
    body = <Skeleton height={200} />;
  } else if (state === "error") {
    body = (
      <Empty
        title="EIA request failed"
        body={error?.message ?? "—"}
        icon="!"
        action={
          <button onClick={refetch} className="btn">
            Retry
          </button>
        }
      />
    );
  } else if (isEiaKeyMissing(payload)) {
    body = (
      <Empty
        title={`Needs ${EIA_KEY_NAME}`}
        body={payload?.reason ?? `EIA series need a free EIA key in ${EIA_KEY_NAME}.`}
        icon="∅"
        action={null}
      />
    );
  } else if (payload?.status !== "ok") {
    body = (
      <Empty
        title={
          payload?.status === "input_error"
            ? "Invalid EIA request"
            : "EIA series unavailable"
        }
        body={payload?.reason ?? "The EIA series returned no usable observations."}
        icon="∅"
        action={
          <button onClick={refetch} className="btn">
            Retry
          </button>
        }
      />
    );
  } else {
    const observations = payload.series?.observations ?? [];
    const unit = payload.series?.unit ?? "";
    const title = payload.series?.title ?? seriesId;
    const asOf = payload.as_of ?? observations[observations.length - 1]?.date ?? null;
    body = (
      <div className="u-grid-gap-14" data-testid="gas-eia-view">
        <p role="note" style={lastUpdateStyle}>
          Last update: {asOf ?? "—"} · the EIA publishes with a lag · window from{" "}
          {payload.window_start ?? "—"}
        </p>
        <TimeSeriesChart
          series={[
            {
              id: seriesId,
              label: title,
              points: observations.map((o) => ({
                t: Date.parse(o.date),
                v: o.value == null ? null : Number(o.value),
              })),
            },
          ]}
          title={title}
          subtitle={`${unit || "unit not stated"} · ${observations.length} observations`}
          height={220}
          allowTypeSwitch
          source={payload.source ?? "EIA"}
          asOf={asOf}
          note="a missing observation is a gap, never zero"
          exportName={`eia-${seriesId}`}
          testId="gas-eia-chart"
        />
      </div>
    );
  }
  return (
    <div className="u-grid-gap-12">
      {picker}
      {body}
    </div>
  );
}

const basisCardStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
};

const basisLabelStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.04em",
};

const basisValueStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-xl, 22px)",
  color: "var(--text-primary)",
  fontWeight: 600,
};

const basisUnitStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontWeight: 400,
};

const lastUpdateStyle: CSSProperties = {
  margin: 0,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.04em",
};
