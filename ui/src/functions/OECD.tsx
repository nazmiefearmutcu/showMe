/**
 * OECD — dataset explorer over the OECD SDMX API. Search the dataflow
 * catalogue, choose a frequency and countries, and draw the observations the
 * SDMX key selects. The key is always shown, exactly as it was requested.
 *
 * Data: the OECD function (modes search and data). The frequency and country
 * controls build the first two key positions (FREQ and REF_AREA); the other
 * dimensions can be typed, or the whole key given. When a key matches more than
 * one series the pane lists the candidate keys and draws nothing until one is
 * chosen.
 *
 * Honesty rules: a missing observation is a gap (an em dash, never zero); the
 * unit is the SDMX UNIT_MEASURE attribute and says "not stated" otherwise; the
 * source and the latest period are in the footer.
 */
import { useEffect, useMemo, useState } from "react";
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
import { formatMissing } from "@/lib/format";
import { TimeSeriesChart, fileSlug, type TsSeries } from "@/viz";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  changeRows,
  formatCardValue,
  formatPercentPoints,
  formatSignedNumber,
  toTsPoints,
  type DexpCard,
  type DexpObservation,
} from "./DEXP-math";
import {
  OECD_MAX_COUNTRIES,
  frequencyLabel,
  parseCountryList,
  yearRangeProblem,
} from "./macro-country-math";
import "./macro-explorer.css";

type Frequency = "A" | "Q" | "M";
const FREQUENCY_IDS: readonly Frequency[] = ["A", "Q", "M"];
const FREQUENCY_LABELS: Record<Frequency, string> = {
  A: "Annual",
  Q: "Quarterly",
  M: "Monthly",
};
// Quarterly real GDP growth, OECD countries: one series per country with the default dimensions.
const DEFAULT_FLOW = "DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD";
const DEFAULT_REST = "TRANSACTION=B1GQ,TRANSFORMATION=G1";
const DEBOUNCE_MS = 300;
const FLOW_ROWS = 10;
const TABLE_LIMIT = 60;
const REST_PATTERN = /^[A-Za-z0-9_.+\-*=, ]{0,200}$/;

interface FlowRow {
  id: string;
  agency?: string;
  version?: string;
  name: string;
  ref?: string;
}

interface SearchPayload {
  data_state?: string;
  reason?: string | null;
  results?: FlowRow[];
  truncated?: boolean;
}

interface SeriesBlock {
  title: string;
  unit: string | null;
  frequency?: string | null;
  source: string;
  observations: DexpObservation[];
}

interface DataPayload {
  data_state?: string;
  reason?: string | null;
  next_actions?: string[];
  dataflow?: string;
  sdmx_key?: string | null;
  frequency?: string;
  series?: SeriesBlock | null;
  rows?: DexpObservation[];
  cards?: DexpCard[];
  as_of?: string | null;
  source?: string | null;
  source_mode?: string;
  candidates?: string[];
  series_count?: number | null;
  /** The dataset's key dimensions, in key order (from its data structure). */
  dimensions?: string[];
}

function composeKey(
  frequency: Frequency,
  countries: readonly string[],
  rest: string,
): string {
  const head = countries.length > 0 ? `${frequency}.${countries.join("+")}` : frequency;
  return rest ? `${head}.${rest}` : head;
}

export function OECD({ code }: FunctionPaneProps) {
  const [flow, setFlow] = usePersistentString("showme.oecd-flow", DEFAULT_FLOW);
  const [frequency, setFrequency] = usePersistentOption<Frequency>(
    "showme.oecd-freq",
    FREQUENCY_IDS,
    "Q",
  );
  const [countriesText, setCountriesText] = usePersistentString(
    "showme.oecd-countries",
    "USA",
  );
  const [rest, setRest] = usePersistentString("showme.oecd-rest", DEFAULT_REST);
  const [fromYear, setFromYear] = usePersistentString("showme.oecd-from", "");
  const [toYear, setToYear] = usePersistentString("showme.oecd-to", "");
  const [exactKey, setExactKey] = useState("");
  const [flowFilter, setFlowFilter] = useState("");
  const debouncedFlowFilter = useDebounced(flowFilter.trim(), DEBOUNCE_MS);

  const parsed = useMemo(
    () => parseCountryList(countriesText, OECD_MAX_COUNTRIES),
    [countriesText],
  );
  const restOk = REST_PATTERN.test(rest.trim());
  const yearProblem = yearRangeProblem(fromYear, toYear);
  const exact = exactKey.trim();
  // DIMENSION=VALUE pairs are placed by the backend from the dataset's own key order,
  // so only the positional form can be previewed here.
  const previewKey =
    exact || (rest.includes("=") ? "" : composeKey(frequency, parsed.codes, rest.trim()));
  const dataEnabled =
    flow.trim() !== "" && restOk && yearProblem === null && !parsed.overLimit;

  const flowsQ = useFunction<SearchPayload>({
    code,
    params: { mode: "search", query: debouncedFlowFilter },
  });
  const dataQ = useFunction<DataPayload>({
    code,
    enabled: dataEnabled,
    params: {
      mode: "data",
      dataflow: flow.trim(),
      frequency,
      countries: parsed.codes.join(","),
      rest: rest.trim(),
      key: exact,
      start_year: fromYear.trim(),
      end_year: toYear.trim(),
    },
  });

  // A candidate that was chosen for one dataset does not carry over to another.
  useEffect(() => {
    setExactKey("");
  }, [flow]);

  const payload = dataQ.data?.data;
  const series = payload?.series ?? null;
  const flows = flowsQ.data?.data?.results ?? [];
  const unit = series?.unit ?? null;
  const chartSeries: TsSeries[] =
    series && payload?.data_state === "ok"
      ? [
          {
            id: payload.sdmx_key ?? previewKey,
            label: series.title,
            points: toTsPoints(series.observations),
          },
        ]
      : [];
  const cards = payload?.cards ?? [];
  const cardByKey = (key: string) => cards.find((c) => c.key === key);
  const tableRows = useMemo(() => changeRows(series?.observations ?? []), [series]);
  const candidates = payload?.candidates ?? [];
  // The frequency the key used (payload) wins over the control: an exact key can name another one.
  const subtitle = [
    payload?.dataflow ?? (flow.trim() || "Choose a dataset"),
    payload?.frequency ?? FREQUENCY_LABELS[frequency],
  ]
    .filter(Boolean)
    .join(" · ");

  const body = (
    <div className="oecd-body">
      <section className="oecd-controls" aria-label="OECD controls">
        <div className="oecd-controls__main">
          <div className="oecd-field">
            <span className="oecd-field__label">Dataset</span>
            <span className="oecd-row__title">
              {flow.trim() || "none"} <span className="oecd-row__meta">selected</span>
            </span>
          </div>
          <label className="oecd-field">
            <span className="oecd-field__label">Search OECD datasets</span>
            <input
              type="search"
              value={flowFilter}
              onChange={(e) => setFlowFilter(e.target.value)}
              placeholder="national accounts, prices, employment"
              aria-label="Search OECD datasets"
            />
          </label>
          {flowsQ.state === "loading" ? <Skeleton height={16} /> : null}
          {flowsQ.state === "error" ? (
            <p className="oecd-state" role="status">
              Dataset search failed: {flowsQ.error?.message ?? "unknown error"}. Type a
              dataset id directly below.
            </p>
          ) : null}
          {flowsQ.data && flows.length === 0 ? (
            <p className="oecd-state" role="status">
              {flowsQ.data.data?.reason ?? "No dataset matched."}
            </p>
          ) : null}
          <ul className="oecd-list" aria-label="OECD datasets">
            {flows.slice(0, FLOW_ROWS).map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  className="oecd-row__button"
                  aria-pressed={row.id === flow.trim()}
                  aria-label={`Use dataset ${row.id}`}
                  onClick={() => setFlow(row.id)}
                >
                  <span className="oecd-row__title">{row.name}</span>
                  <span className="oecd-row__meta">
                    {[row.id, row.agency, row.version].filter(Boolean).join(" · ")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <label className="oecd-field">
            <span className="oecd-field__label">Dataset id</span>
            <input
              value={flow}
              onChange={(e) => setFlow(e.target.value)}
              aria-label="OECD dataset id"
              placeholder="DSD_NAMAIN1@DF_QNA"
            />
          </label>
        </div>

        <div className="oecd-controls__main">
          <div className="oecd-field">
            <span className="oecd-field__label">Frequency</span>
            <div className="oecd-freq" role="group" aria-label="Frequency">
              {FREQUENCY_IDS.map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={frequency === id}
                  onClick={() => setFrequency(id)}
                >
                  {FREQUENCY_LABELS[id]}
                </button>
              ))}
            </div>
          </div>
          <label className="oecd-field">
            <span className="oecd-field__label">
              Countries (ISO3, up to {OECD_MAX_COUNTRIES})
            </span>
            <input
              value={countriesText}
              onChange={(e) => setCountriesText(e.target.value)}
              aria-label="OECD countries"
              placeholder="USA, GBR"
            />
          </label>
          {parsed.rejected.length > 0 ? (
            <p className="oecd-state" role="status">
              Not country codes: {parsed.rejected.join(", ")}. Use ISO3 codes such as USA or
              DEU.
            </p>
          ) : null}
          {parsed.overLimit ? (
            <p className="oecd-state" role="status">
              Choose at most {OECD_MAX_COUNTRIES} countries.
            </p>
          ) : null}
          <label className="oecd-field">
            <span className="oecd-field__label">Other key dimensions</span>
            <input
              value={rest}
              onChange={(e) => setRest(e.target.value)}
              aria-label="Other SDMX key dimensions"
              placeholder="DIMENSION=VALUE, e.g. TRANSACTION=B1GQ (blank = all)"
              aria-invalid={!restOk}
            />
          </label>
          {!restOk ? (
            <p className="oecd-state" role="status">
              Use letters, digits, dots, plus, minus or wildcards in the other dimensions, or
              DIMENSION=VALUE pairs separated by commas.
            </p>
          ) : null}
          <label className="oecd-field">
            <span className="oecd-field__label">Exact SDMX key (optional)</span>
            <input
              value={exactKey}
              onChange={(e) => setExactKey(e.target.value)}
              aria-label="Exact SDMX key"
              placeholder="replaces the controls above"
            />
          </label>
        </div>

        <fieldset className="oecd-years">
          <legend className="oecd-field__label">Year range</legend>
          <label className="oecd-field">
            <span className="oecd-field__label">From</span>
            <input
              inputMode="numeric"
              value={fromYear}
              onChange={(e) => setFromYear(e.target.value)}
              aria-label="From year"
              aria-invalid={yearProblem !== null}
              placeholder="2010"
            />
          </label>
          <label className="oecd-field">
            <span className="oecd-field__label">To</span>
            <input
              inputMode="numeric"
              value={toYear}
              onChange={(e) => setToYear(e.target.value)}
              aria-label="To year"
              aria-invalid={yearProblem !== null}
              placeholder="latest"
            />
          </label>
          {yearProblem ? (
            <p className="oecd-state" role="status">
              {yearProblem}
            </p>
          ) : null}
        </fieldset>
      </section>

      <p className="oecd-hint">
        SDMX key:{" "}
        <code className="oecd-key">
          {payload?.sdmx_key ?? (previewKey || "built from the dataset structure")}
        </code>
        {exact ? " (exact key in use)" : ""}
      </p>
      {payload?.dimensions && payload.dimensions.length > 0 ? (
        <p className="oecd-hint" data-testid="oecd-dimensions">
          Key order for this dataset: <code className="oecd-key">{payload.dimensions.join(".")}</code>
        </p>
      ) : null}

      {!flow.trim() ? (
        <Empty
          title="Choose a dataset"
          body="Search the OECD catalogue above and pick one."
        />
      ) : null}

      {dataEnabled && dataQ.state === "loading" ? <Skeleton height={240} /> : null}
      {dataQ.state === "error" ? (
        <p className="oecd-state" role="status">
          The OECD request failed: {dataQ.error?.message ?? "unknown error"}
        </p>
      ) : null}

      {payload?.data_state === "input_error" && candidates.length > 0 ? (
        <div className="oecd-state-block" role="status">
          <p className="oecd-state">
            {payload.reason ?? "The key matches several series."} Pick one candidate key to
            draw it:
          </p>
          <ul className="oecd-candidates" aria-label="Candidate SDMX keys">
            {candidates.map((candidate) => (
              <li key={candidate}>
                <button
                  type="button"
                  className="oecd-chip"
                  aria-label={`Use key ${candidate}`}
                  onClick={() => setExactKey(candidate)}
                >
                  {candidate}
                </button>
              </li>
            ))}
          </ul>
          {payload.series_count ? (
            <p className="oecd-hint">
              {payload.series_count} series match. Showing {candidates.length} candidates.
            </p>
          ) : null}
        </div>
      ) : null}

      {payload &&
      payload.data_state &&
      payload.data_state !== "ok" &&
      candidates.length === 0 ? (
        <div className="oecd-state-block" role="status">
          <p className="oecd-state">{payload.reason ?? payload.data_state}</p>
          {payload.next_actions?.[0] ? (
            <p className="oecd-hint">{payload.next_actions[0]}</p>
          ) : null}
        </div>
      ) : null}

      {payload?.data_state === "ok" && series ? (
        <>
          <div className="oecd-cards" aria-label="Latest values">
            <StatCard
              label="Latest"
              value={formatCardValue(cardByKey("latest")?.value, unit)}
              caption={
                cardByKey("latest")?.as_of
                  ? `as of ${cardByKey("latest")?.as_of}`
                  : formatMissing
              }
            />
            <StatCard
              label="Change vs previous"
              value={formatSignedNumber(cardByKey("change")?.value)}
              caption={
                cardByKey("change")?.as_of
                  ? `vs ${cardByKey("change")?.as_of}`
                  : "no previous value"
              }
            />
            <StatCard
              label="Change vs year earlier"
              value={formatSignedNumber(cardByKey("yoy")?.value)}
              caption={
                cardByKey("yoy")?.as_of
                  ? `${formatPercentPoints(cardByKey("yoy")?.pct)} · vs ${cardByKey("yoy")?.as_of}`
                  : "no year-earlier value within 45 days"
              }
            />
          </div>

          <div className="oecd-chart">
            <TimeSeriesChart
              series={chartSeries}
              height={320}
              allowTypeSwitch
              hidePresets
              hideValueModes
              source={payload.source ?? series.source}
              asOf={payload.as_of ?? null}
              exportName={fileSlug(
                "oecd",
                payload.dataflow ?? "series",
                payload.sdmx_key ?? "key",
              )}
              testId="oecd-chart"
              emptyText="No plottable values in this window"
              note="Gaps are shown as breaks, never as zero. Source and as-of are in the footer."
            />
          </div>

          <div className="oecd-table-wrap">
            <h3 className="oecd-table-title">
              Observations{" "}
              <span className="imfx-table-unit">({unit ?? "unit not stated"})</span>
            </h3>
            <div className="oecd-table-scroll">
              <table className="oecd-table" aria-label="OECD observations, newest first">
                <caption className="oecd-sr">Observations, newest first</caption>
                <thead>
                  <tr>
                    <th scope="col">Period</th>
                    <th scope="col" className="oecd-num">
                      Value
                    </th>
                    <th scope="col" className="oecd-num">
                      Change
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.slice(0, TABLE_LIMIT).map((row) => (
                    <tr key={row.date}>
                      <td>{row.date}</td>
                      <td className="oecd-num">
                        {row.value == null ? formatMissing : formatCardValue(row.value)}
                      </td>
                      <td className="oecd-num">
                        {row.change == null
                          ? formatMissing
                          : formatSignedNumber(row.change, 4)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {tableRows.length > TABLE_LIMIT ? (
              <p className="oecd-hint">
                Showing the newest {TABLE_LIMIT} of {tableRows.length} observations.
              </p>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );

  return (
    <Pane>
      <PaneHeader code={code} title="OECD Datasets" subtitle={subtitle} />
      <PaneBody>{body}</PaneBody>
      <PaneFooter>
        <StatusSection
          label="source"
          value={payload?.source ?? series?.source ?? "OECD SDMX"}
        />
        <StatusDivider />
        <StatusSection label="as of" value={payload?.as_of ?? "—"} />
        <StatusDivider />
        <StatusSection
          label="frequency"
          value={payload?.frequency ?? frequencyLabel(frequency)}
        />
        <StatusDivider />
        <StatusSection
          label="cache"
          value={payload ? (payload.source_mode === "cache" ? "cached" : "live") : "—"}
        />
      </PaneFooter>
    </Pane>
  );
}

function useDebounced<T>(value: T, ms: number): T {
  const [current, setCurrent] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setCurrent(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return current;
}
