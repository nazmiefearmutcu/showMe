/**
 * SUPH — crypto supply history.
 *
 * Implied circulating supply over the chosen window (market cap divided by
 * price, per timestamp, labelled derived), drawn with the shared TimeSeriesChart.
 * The reported total and max supply are horizontal reference lines when
 * CoinGecko publishes them. Burned supply is never plotted: no free verifiable
 * source is wired, so it reads as a gap.
 *
 * Honesty: every value is from the backend payload. A missing value is a dash,
 * never zero. The header names the source and the as-of time.
 */
import { useMemo, type CSSProperties } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { TimeSeriesChart, type TsPoint, type TsRefLine, type TsSeries } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

interface SupplyPoint {
  t: number;
  implied_circulating: number | null;
  price_usd?: number | null;
}

interface SupplySnapshot {
  circulating_supply?: number | null;
  total_supply?: number | null;
  max_supply?: number | null;
  burned_supply?: number | null;
  burned_note?: string;
}

interface SupplyPayload {
  status?: string;
  data_mode?: string;
  symbol?: string | null;
  name?: string | null;
  days?: string;
  as_of?: string;
  reason?: string | null;
  source?: string;
  series?: SupplyPoint[];
  snapshot?: SupplySnapshot;
}

const DAY_OPTIONS = [
  { value: "30", label: "30D" },
  { value: "90", label: "90D" },
  { value: "365", label: "1Y" },
  { value: "max", label: "MAX" },
] as const;
type DaysId = (typeof DAY_OPTIONS)[number]["value"];
const DAY_IDS = DAY_OPTIONS.map((o) => o.value);

const BURN_NOTE = "Burned supply not shown: no free verifiable source.";

export function SUPHPane({ code, symbol }: FunctionPaneProps) {
  const [days, setDays] = usePersistentOption<DaysId>("showme.suph-days", DAY_IDS, "365");
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["CRYPTO"]);
  const { state, data, error } = useFunction<SupplyPayload>({
    code,
    symbol: effectiveSymbol,
    params: { days },
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const status = payload?.status ?? "—";
  const series = useMemo<SupplyPoint[]>(() => payload?.series ?? [], [payload]);
  const snapshot = payload?.snapshot;
  const asset = payload?.symbol ?? effectiveSymbol;

  const chartSeries = useMemo<TsSeries[]>(
    () => [
      {
        id: "implied",
        label: "Implied circulating (derived)",
        kind: "line",
        points: series.map<TsPoint>((p) => ({ t: p.t, v: p.implied_circulating })),
      },
    ],
    [series],
  );

  const refLines = useMemo<TsRefLine[]>(() => {
    const lines: TsRefLine[] = [];
    if (typeof snapshot?.total_supply === "number") {
      lines.push({ value: snapshot.total_supply, label: "Total supply" });
    }
    if (typeof snapshot?.max_supply === "number") {
      lines.push({ value: snapshot.max_supply, label: "Max supply" });
    }
    return lines;
  }, [snapshot]);

  const hasSeries = series.some((p) => p.implied_circulating != null);
  const asOf = payload?.as_of ?? null;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Supply history"
          subtitle={`${asset ?? "—"} · implied circulating · ${days === "max" ? "all history" : `${days} days`}`}
          trailing={
            <FunctionControlGroup>
              <SegmentedControl
                label="Window"
                value={days}
                options={DAY_OPTIONS}
                onChange={(v) => setDays(v as DaysId)}
              />
              <LoadStatePill state={state} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {state === "loading" || state === "idle" ? (
            <Skeleton height={320} />
          ) : state === "error" ? (
            <Empty
              title="Supply history unavailable"
              body={error?.message ?? "The request failed."}
              icon="!"
            />
          ) : status !== "ok" && status !== "empty" ? (
            <Empty
              title={
                status === "invalid_input"
                  ? "Enter a crypto ticker"
                  : status === "not_found"
                    ? "Asset not found"
                    : "Supply history unavailable"
              }
              body={
                payload?.reason ?? "The supply feed did not return data for this asset."
              }
              icon="◇"
            />
          ) : (
            <div className="u-grid-gap-14">
              <section style={statRow} aria-label="Supply snapshot">
                <StatCard
                  label="Circulating"
                  value={fmtSupply(snapshot?.circulating_supply)}
                  caption="reported now"
                  tone="neutral"
                />
                <StatCard
                  label="Total supply"
                  value={fmtSupply(snapshot?.total_supply)}
                  caption={snapshot?.total_supply == null ? "not reported" : "reported now"}
                  tone="neutral"
                />
                <StatCard
                  label="Max supply"
                  value={
                    snapshot?.max_supply == null ? "—" : fmtSupply(snapshot.max_supply)
                  }
                  caption={
                    snapshot?.max_supply == null ? "uncapped or not reported" : "cap"
                  }
                  tone="neutral"
                />
                <StatCard label="Burned" value="—" caption={BURN_NOTE} tone="neutral" />
              </section>
              {hasSeries ? (
                <TimeSeriesChart
                  series={chartSeries}
                  refLines={refLines}
                  title={`${asset ?? ""} implied circulating supply`}
                  subtitle="Market cap divided by price at each timestamp"
                  height={320}
                  hidePresets
                  hideValueModes
                  source={payload?.source ?? "CoinGecko"}
                  asOf={asOf}
                  note={`Derived, not reported. ${BURN_NOTE}`}
                  exportName={`suph-${(asset ?? "asset").toLowerCase()}`}
                  testId="suph-chart"
                />
              ) : (
                <Empty
                  title="No supply history"
                  body={
                    payload?.reason ??
                    "CoinGecko returned no market-cap history for this window."
                  }
                  icon="◇"
                />
              )}
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="provider" value={payload?.source ?? "coingecko"} />
          <StatusDivider />
          <StatusSection label="mode" value={payload?.data_mode ?? "—"} />
          <StatusDivider />
          <StatusSection label="points" value={series.length} />
          <StatusDivider />
          <StatusSection
            label="as of"
            value={asOf ? asOf.slice(0, 16).replace("T", " ") : "—"}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

function fmtSupply(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
  return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

const statRow: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
  fontVariantNumeric: "tabular-nums",
};
