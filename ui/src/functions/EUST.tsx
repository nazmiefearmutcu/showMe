/**
 * EUST: Eurostat indicators by country. GDP growth, unemployment, HICP inflation and
 * population, with a frequency choice where Eurostat publishes it and up to five
 * countries or aggregates on one chart (compare mode).
 *
 * Data: the EUST function (keyless Eurostat dissemination API). Each country is its
 * own request on the backend, so one country that fails shows its named state while the
 * others still chart. The dataset code and filter string are shown for every country.
 *
 * Honesty: a gap is a break in the line and "—" in the table, never zero; the footer
 * names the source and the latest period; a stored copy is labelled as one.
 */
import { useMemo, useState } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Skeleton,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { TimeSeriesChart, fileSlug, type TsSeries } from "@/viz";
import { SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { OfflineBanner, ProvenanceLine, useLastGood } from "./macro-panel-kit";
import {
  DEFAULT_GEOS,
  FREQ_IDS,
  FREQ_OPTIONS,
  GEO_OPTIONS,
  INDICATOR_IDS,
  INDICATOR_OPTIONS,
  MAX_GEOS,
  RANGE_IDS,
  buildEustParams,
  formatChangeFor,
  formatPeriodValue,
  frequencyFor,
  geoLabel,
  indicatorOption,
  latestValue,
  parseGeoSelection,
  previousValue,
  toPoints,
  toggleGeo,
  type EustObservation,
  type FreqId,
  type IndicatorId,
  type RangeId,
  type ToggleOutcome,
} from "./EUST-model";
import "./EUST.css";

interface EustSeriesPayload {
  geo: string;
  state: string;
  reason: string | null;
  observations: EustObservation[];
  as_of: string | null;
  dataset: string;
  filter_string: string;
  seasonal_adjustment: string;
  endpoint: string;
  eurostat_unit: string | null;
  from_cache: boolean;
  dropped_rows: number;
}

interface EustPayload {
  status: string;
  data_state: string;
  reason: string | null;
  indicator: IndicatorId | string;
  label: string;
  unit: string;
  freq: FreqId | string;
  freq_label: string;
  series: EustSeriesPayload[];
  as_of: string | null;
  source: string;
  next_actions: string[];
}

const OUTCOME_NOTE: Partial<Record<ToggleOutcome, string>> = {
  full: `Compare mode takes up to ${MAX_GEOS} countries. Remove one to add another.`,
  last: "At least one country stays selected.",
};

export function EUST({ code }: FunctionPaneProps) {
  const [indicator, setIndicator] = usePersistentOption<IndicatorId>(
    "showme.eust-indicator",
    INDICATOR_IDS,
    "gdp_growth",
  );
  const [freqRaw, setFreq] = usePersistentOption<FreqId>("showme.eust-freq", FREQ_IDS, "Q");
  const [range, setRange] = usePersistentOption<RangeId>(
    "showme.eust-range",
    RANGE_IDS,
    "10Y",
  );
  const [geoText, setGeoText] = usePersistentString("showme.eust-geos", DEFAULT_GEOS);
  const geos = useMemo(() => {
    const parsed = parseGeoSelection(geoText);
    return parsed.length > 0 ? parsed : parseGeoSelection(DEFAULT_GEOS);
  }, [geoText]);
  const freq = frequencyFor(indicator, freqRaw);
  const option = indicatorOption(indicator);

  const params = buildEustParams({ indicator, freq, geos, range });
  const { state, data, error, refetch } = useFunction<EustPayload>({ code, params });
  const payload = data?.data as EustPayload | undefined;
  const scope = `${indicator}|${freq}|${geos.join(",")}|${range}`;
  const good = useLastGood(state, payload, data?.fetched_at, scope);
  const shown = good.shown;

  const chartSeries: TsSeries[] = (shown?.series ?? [])
    .filter((item) => item.state === "ok")
    .map((item) => ({
      id: item.geo,
      label: geoLabel(item.geo),
      points: toPoints(item.observations),
    }));
  const asOf = shown?.as_of ?? null;
  const okSeries = (shown?.series ?? []).filter((item) => item.state === "ok");

  const [lastOutcome, setLastOutcome] = useState<ToggleOutcome | null>(null);
  const onCountryChip = (geo: string) => {
    const result = toggleGeo(geos, geo);
    setLastOutcome(result.outcome);
    if (result.outcome === "added" || result.outcome === "removed") {
      setGeoText(result.next.join(","));
    }
  };

  const selectionLabel = `${option.label} · ${FREQ_OPTIONS.find((item) => item.value === freq)?.label ?? freq}`;
  const seriesLabel = shown ? shown.label : option.label;

  return (
    <div className="eust-root">
      <Pane>
        <PaneHeader
          code={code}
          title="Eurostat indicators"
          subtitle={`${selectionLabel} · ${geos.length} ${geos.length === 1 ? "country" : "countries"} · ${seriesLabel}`}
        />
        <PaneBody>
          <div className="eust-controls" role="group" aria-label="Eurostat selection">
            <SegmentedControl
              label="INDICATOR"
              value={indicator}
              options={INDICATOR_OPTIONS.map((item) => ({
                value: item.value,
                label: item.label,
              }))}
              onChange={(next) => setIndicator(next as IndicatorId)}
              disabled={state === "loading"}
            />
            <SegmentedControl
              label="FREQ"
              value={freq}
              options={FREQ_OPTIONS.filter((item) =>
                (option.freqs as readonly string[]).includes(item.value),
              ).map((item) => ({ value: item.value, label: item.label }))}
              onChange={(next) => setFreq(next as FreqId)}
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

          <div
            className="eust-countries"
            role="group"
            aria-label={`Countries, up to ${MAX_GEOS}`}
          >
            <span className="eust-label">COUNTRIES</span>
            {GEO_OPTIONS.map((item) => {
              const active = geos.includes(item.code);
              return (
                <button
                  key={item.code}
                  type="button"
                  className={`eust-chip${active ? " eust-chip--active" : ""}`}
                  aria-pressed={active}
                  data-testid={`eust-geo-${item.code}`}
                  title={`${item.label} (${item.code})`}
                  onClick={() => onCountryChip(item.code)}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          {lastOutcome && OUTCOME_NOTE[lastOutcome] ? (
            <p className="eust-hint" role="status">
              {OUTCOME_NOTE[lastOutcome]}
            </p>
          ) : null}

          <OfflineBanner
            active={good.usingStoredCopy}
            storedAt={good.storedAt}
            hasStoredCopy={good.shown !== undefined}
            onRetry={() => refetch()}
            testId="eust-offline"
          />

          {!shown && (state === "idle" || state === "loading") ? (
            <Skeleton height={300} />
          ) : !shown && state === "error" ? (
            <Empty
              title="Function error"
              body={error?.message ?? "The Eurostat call failed."}
              icon="!"
            />
          ) : !shown || shown.status !== "ok" ? (
            <Empty
              title={
                shown?.reason
                  ? `No Eurostat values: ${shown.data_state}`
                  : "No Eurostat values"
              }
              body={shown?.reason ?? "Choose an indicator and a country."}
              icon="∅"
            />
          ) : (
            <>
              <div className="eust-chart">
                <TimeSeriesChart
                  series={chartSeries}
                  height={320}
                  allowTypeSwitch
                  hidePresets
                  source={shown.source}
                  asOf={asOf}
                  exportName={fileSlug("eust", shown.indicator, shown.freq, range)}
                  testId="eust-chart"
                  emptyText="No plottable values for the chosen countries in this window"
                  note={`Unit: ${shown.unit} · seasonal adjustment: ${shown.series[0]?.seasonal_adjustment ?? "not stated"}. Gaps are breaks in the line, never zero.`}
                />
              </div>

              <div className="eust-table-wrap">
                <table className="eust-table" data-testid="eust-table">
                  <caption className="eust-sr">
                    Latest Eurostat value per country, with the dataset and filter used
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Country</th>
                      <th scope="col" className="eust-num">
                        Latest
                      </th>
                      <th scope="col">Period</th>
                      <th scope="col" className="eust-num">
                        Change
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.series.map((item) => {
                      const latest = latestValue(item.observations);
                      const previous = previousValue(item.observations);
                      const ok = item.state === "ok";
                      return (
                        <tr key={item.geo} data-testid={`eust-row-${item.geo}`}>
                          <th scope="row">{geoLabel(item.geo)}</th>
                          <td className="eust-num">
                            {ok && latest
                              ? formatPeriodValue(
                                  shown.indicator as IndicatorId,
                                  latest.value,
                                )
                              : "—"}
                          </td>
                          <td>{ok && latest ? latest.date : (item.reason ?? "—")}</td>
                          <td className="eust-num">
                            {ok && latest && previous
                              ? formatChangeFor(shown.indicator as IndicatorId, latest.value, previous.value)
                              : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <details className="eust-details">
                <summary>Dataset codes and filter strings</summary>
                <ul className="eust-filters">
                  {shown.series.map((item) => (
                    <li key={item.geo}>
                      <span className="eust-geo-code">{item.geo}</span>{" "}
                      <code data-testid={`eust-filter-${item.geo}`}>
                        {item.dataset}?{item.filter_string}
                      </code>
                      {item.state !== "ok" ? (
                        <span className="eust-state"> · {item.state}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <p className="eust-hint">
                  Each country is one request to the Eurostat dissemination API (JSON-stat
                  2.0) with the dataset and filters above.
                </p>
              </details>
            </>
          )}
        </PaneBody>
        <PaneFooter>
          <ProvenanceLine
            source={shown?.source ?? null}
            asOf={asOf}
            fetchedAt={data?.fetched_at ?? null}
            cached={shown ? shown.series.some((item) => item.from_cache) : false}
            testId="eust-provenance"
          />
          <StatusDivider />
          <StatusSection label="dataset" value={shown?.series[0]?.dataset ?? "—"} />
          <StatusDivider />
          <StatusSection
            label="countries"
            value={shown ? `${okSeries.length}/${shown.series.length}` : "—"}
          />
          <StatusDivider />
          <StatusSection label="unit" value={shown?.unit ?? option.unit} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default EUST;
