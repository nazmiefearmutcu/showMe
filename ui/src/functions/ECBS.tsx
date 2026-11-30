/**
 * ECBS: ECB Data Portal series browser (SDMX). The labelled euro-area series (policy
 * rates, HICP, GDP growth, unemployment) or any FLOW/KEY series typed by hand, with the
 * SDMX key shown, the value cards, the policy-rate change history and the state of the
 * meeting-probability pairing.
 *
 * Data: the ECBS function (keyless ECB Data Portal, SDMX 2.1 JSON). A key that matches
 * several series answers with its candidate keys; picking one re-runs the query.
 *
 * Honesty: a gap is a break in the line and "—" in the cards, never zero. The footer
 * names the source and the latest observation date. ECB meeting probabilities are not
 * in any keyless source, so the pairing panel says so and links to the Fed pane only.
 */
import { useState, type FormEvent } from "react";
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
import { useFunction } from "@/lib/useFunction";
import { openFunctionTarget } from "@/lib/palette-actions";
import { TimeSeriesChart, fileSlug, type TsSeries } from "@/viz";
import { SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { OfflineBanner, ProvenanceLine, useLastGood } from "./macro-panel-kit";
import { toPoints, type EustObservation } from "./EUST-model";
import "./ECBS.css";

export const ECB_PRESET_CHOICES = [
  { value: "ecb-dfr", label: "Deposit rate" },
  { value: "ecb-mro", label: "Refi rate" },
  { value: "ecb-hicp", label: "HICP" },
  { value: "ecb-gdp-growth", label: "GDP growth" },
  { value: "ecb-unemployment", label: "Unemployment" },
] as const;
export type EcbPresetId = (typeof ECB_PRESET_CHOICES)[number]["value"];
export const ECB_PRESET_IDS = ECB_PRESET_CHOICES.map((item) => item.value) as EcbPresetId[];
const RANGE_IDS = ["1Y", "5Y", "10Y", "20Y", "MAX"] as const;
type RangeId = (typeof RANGE_IDS)[number];
const DEFAULT_SERIES = "FM/B.U2.EUR.4F.KR.DFR.LEV";

interface RateChange {
  date: string;
  from: number;
  to: number;
  change_bp: number;
}

interface EcbsPayload {
  status: string;
  data_state: string;
  reason: string | null;
  preset: string | null;
  series_id: string | null;
  flow: string | null;
  sdmx_key: string | null;
  label: string | null;
  unit: string | null;
  series: { observations: EustObservation[]; title?: string; unit?: string | null } | null;
  cards: {
    key: string;
    label: string;
    value: number | null;
    unit: string | null;
    as_of: string | null;
    pct?: number | null;
  }[];
  rate_changes: RateChange[];
  chart_kind?: "step" | "line";
  level_carried_from?: string | null;
  rate_changes_note: string | null;
  seasonal_adjustment: string | null;
  wirp_pairing: { available: boolean; note: string };
  candidates: string[];
  as_of: string | null;
  source: string;
  source_mode: string | null;
  dropped_rows: number;
  next_actions: string[];
}

function formatCard(
  value: number | null | undefined,
  unit: string | null | undefined,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const digits = unit === "%" ? 2 : 3;
  return `${value.toFixed(digits)}${unit === "%" ? " %" : ""}`;
}

export function ECBS({ code }: FunctionPaneProps) {
  const [preset, setPreset] = usePersistentOption<EcbPresetId>(
    "showme.ecbs-preset",
    ECB_PRESET_IDS,
    "ecb-dfr",
  );
  const [range, setRange] = usePersistentOption<RangeId>(
    "showme.ecbs-range",
    RANGE_IDS,
    "10Y",
  );
  const [customId, setCustomId] = usePersistentString("showme.ecbs-series", DEFAULT_SERIES);
  const [draft, setDraft] = useState(customId);
  const [custom, setCustom] = useState(false);

  const params: Record<string, unknown> = custom
    ? { series_id: customId.trim(), date_range: range }
    : { preset, date_range: range };
  const { state, data, error, refetch } = useFunction<EcbsPayload>({ code, params });
  const payload = data?.data as EcbsPayload | undefined;
  const scope = `${custom ? customId : preset}|${range}`;
  const good = useLastGood(state, payload, data?.fetched_at, scope);
  const shown = good.shown;

  const chartSeries: TsSeries[] = shown?.series
    ? [
        {
          id: shown.series_id ?? "ecb",
          label: shown.label ?? "ECB series",
          points: toPoints(shown.series.observations),
          kind: shown.chart_kind === "step" ? "step" : "line",
        },
      ]
    : [];
  const asOf = shown?.as_of ?? null;

  const submitCustom = (event: FormEvent) => {
    event.preventDefault();
    const next = draft.trim();
    if (!next) return;
    setCustomId(next);
    setCustom(true);
  };

  const pickCandidate = (candidate: string) => {
    const next = `${shown?.flow ?? customId.split("/")[0]}/${candidate}`;
    setDraft(next);
    setCustomId(next);
    setCustom(true);
  };

  const card = (key: string) => shown?.cards.find((item) => item.key === key);
  const latestCard = card("latest");
  const changeCard = card("change");
  const yoyCard = card("yoy");
  const unit = shown?.unit ?? null;
  // Basis points only for policy-rate series; any other % series shows percentage points.
  const inBasisPoints = shown?.rate_changes_note != null;

  return (
    <div className="ecbs-root">
      <Pane>
        <PaneHeader
          code={code}
          title="ECB Data Portal"
          subtitle={`${shown?.label ?? "ECB series"} · SDMX ${shown?.flow ?? "FLOW"}/${shown?.sdmx_key ?? "KEY"}`}
        />
        <PaneBody>
          <div className="ecbs-controls" role="group" aria-label="ECB series">
            <SegmentedControl
              label="SERIES"
              value={custom ? "custom" : preset}
              options={[
                ...ECB_PRESET_CHOICES.map((item) => ({
                  value: item.value,
                  label: item.label,
                  title: item.label,
                })),
              ]}
              onChange={(next) => {
                setPreset(next as EcbPresetId);
                setCustom(false);
              }}
              disabled={state === "loading"}
            />
            <SegmentedControl
              label="RANGE"
              value={range}
              options={RANGE_IDS.map((value) => ({ value, label: value }))}
              onChange={(next) => setRange(next as RangeId)}
              disabled={state === "loading"}
            />
          </div>

          <form
            className="ecbs-custom"
            onSubmit={submitCustom}
            aria-label="Any ECB series (FLOW/KEY)"
          >
            <label className="ecbs-label" htmlFor="ecbs-series-input">
              FLOW/KEY
            </label>
            <input
              id="ecbs-series-input"
              className="ecbs-input"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="FM/B.U2.EUR.4F.KR.DFR.LEV"
              spellCheck={false}
              autoComplete="off"
            />
            <button type="submit" className="btn" disabled={!draft.trim()}>
              Use series
            </button>
          </form>
          <OfflineBanner
            active={good.usingStoredCopy}
            storedAt={good.storedAt}
            hasStoredCopy={good.shown !== undefined}
            onRetry={() => refetch()}
            testId="ecbs-offline"
          />

          {!shown && (state === "idle" || state === "loading") ? (
            <Skeleton height={300} />
          ) : !shown && state === "error" ? (
            <Empty
              title="Function error"
              body={error?.message ?? "The ECB call failed."}
              icon="!"
            />
          ) : !shown || shown.status !== "ok" ? (
            <div className="ecbs-stack">
              <Empty
                title={
                  shown?.reason ? `No ECB values: ${shown.data_state}` : "No ECB values"
                }
                body={shown?.reason ?? "Choose a series."}
                icon="∅"
              />
              {shown && shown.candidates.length > 0 ? (
                <div
                  className="ecbs-candidates"
                  role="group"
                  aria-label="Candidate SDMX keys"
                >
                  <span className="ecbs-label">Candidate keys</span>
                  {shown.candidates.map((candidate) => (
                    <button
                      key={candidate}
                      type="button"
                      className="ecbs-chip"
                      onClick={() => pickCandidate(candidate)}
                    >
                      {candidate}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <div className="ecbs-cards">
                <StatCard
                  label="Latest"
                  value={formatCard(latestCard?.value, unit)}
                  caption={latestCard?.as_of ? `as of ${latestCard.as_of}` : "no value"}
                />
                <StatCard
                  label="Change vs previous"
                  value={formatChangeValue(changeCard?.value, unit, inBasisPoints)}
                  caption={
                    changeCard?.as_of ? `vs ${changeCard.as_of}` : "no previous value"
                  }
                />
                <StatCard
                  label="Change vs year earlier"
                  value={formatChangeValue(yoyCard?.value, unit, inBasisPoints)}
                  caption={
                    yoyCard?.as_of
                      ? `vs ${yoyCard.as_of}`
                      : "no value within 45 days of a year earlier"
                  }
                />
              </div>

              <div className="ecbs-chart">
                <TimeSeriesChart
                  series={chartSeries}
                  height={300}
                  allowTypeSwitch
                  hidePresets
                  source={shown.source}
                  asOf={asOf}
                  exportName={fileSlug(
                    "ecbs",
                    shown.preset ?? shown.sdmx_key ?? "series",
                    range,
                  )}
                  testId="ecbs-chart"
                  emptyText="No plottable values in this window"
                  note={`SDMX key ${shown.flow}/${shown.sdmx_key}${unit ? ` · unit ${unit}` : ""} · seasonal adjustment: ${shown.seasonal_adjustment ?? "not stated"}. Gaps are breaks, never zero.${shown.chart_kind === "step" ? ` A policy rate is a step line: each level holds until the next move${shown.level_carried_from ? `; the level in force at the window start is carried from ${shown.level_carried_from}` : ""}.` : ""}`}
                />
              </div>

              <section className="ecbs-changes" aria-label="Policy-rate changes">
                <h3 className="ecbs-subtitle">Policy-rate changes</h3>
                {shown.rate_changes_note ? (
                  <p className="ecbs-hint">{shown.rate_changes_note}</p>
                ) : null}
                {shown.rate_changes.length === 0 ? (
                  <p className="ecbs-hint">
                    {shown.rate_changes_note
                      ? "No change of the rate level in this window."
                      : "Rate changes are listed for policy-rate presets only."}
                  </p>
                ) : (
                  <table className="ecbs-table" data-testid="ecbs-rate-changes">
                    <thead>
                      <tr>
                        <th scope="col">Date</th>
                        <th scope="col" className="ecbs-num">
                          From
                        </th>
                        <th scope="col" className="ecbs-num">
                          To
                        </th>
                        <th scope="col" className="ecbs-num">
                          Change
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...shown.rate_changes].reverse().map((move) => (
                        <tr key={move.date}>
                          <td>{move.date}</td>
                          <td className="ecbs-num">{move.from.toFixed(2)} %</td>
                          <td className="ecbs-num">{move.to.toFixed(2)} %</td>
                          <td className="ecbs-num">{`${move.change_bp >= 0 ? "+" : ""}${move.change_bp.toFixed(0)} bp`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="ecbs-pairing" aria-label="Meeting probabilities">
                <h3 className="ecbs-subtitle">Meeting probabilities</h3>
                <p className="ecbs-hint" data-testid="ecbs-wirp-note">
                  {shown.wirp_pairing.note}
                </p>
                <button
                  type="button"
                  className="btn"
                  data-testid="ecbs-wirp-link"
                  onClick={() => openFunctionTarget("WIRP")}
                  title="Open the WIRP pane: FedWatch meeting probabilities for the Federal Reserve"
                >
                  Fed meeting probabilities (WIRP)
                </button>
              </section>
            </>
          )}
        </PaneBody>
        <PaneFooter>
          <ProvenanceLine
            source={shown?.source ?? null}
            asOf={asOf}
            fetchedAt={data?.fetched_at ?? null}
            cached={shown?.source_mode === "cache"}
            testId="ecbs-provenance"
          />
          <StatusDivider />
          <StatusSection
            label="sdmx"
            value={shown ? `${shown.flow}/${shown.sdmx_key}` : "—"}
          />
          <StatusDivider />
          <StatusSection label="dropped" value={shown ? String(shown.dropped_rows) : "—"} />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/** A change in a rate: basis points for a policy rate, percentage points for any other % series. */
function formatChangeValue(
  value: number | null | undefined,
  unit: string | null,
  inBasisPoints: boolean,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const sign = value >= 0 ? "+" : "";
  if (unit === "%" && inBasisPoints) return `${sign}${(value * 100).toFixed(0)} bp`;
  if (unit === "%") return `${sign}${value.toFixed(2)} pp`;
  return `${sign}${value.toFixed(3)}`;
}

export default ECBS;
