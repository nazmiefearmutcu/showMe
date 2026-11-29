/**
 * IMFX — IMF indicator explorer. One DataMapper indicator for up to twelve
 * countries over a year range, drawn on one chart, with a table of the latest
 * published value per country.
 *
 * Data: the IMFX function (modes data, indicators, countries). The indicator
 * filter, the ISO3 country list and the year range are the only controls; every
 * request is checked in the pane first, so a bad country or year never reaches
 * the provider.
 *
 * Honesty rules: a year without a published value is a gap (shown as an em
 * dash, never zero); the unit is the one DataMapper states and says "not
 * stated" otherwise; recent years can be IMF projections and the pane says so;
 * the source and the latest year are in the footer.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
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
import { formatMissing } from "@/lib/format";
import { TimeSeriesChart, fileSlug, type TsSeries } from "@/viz";
import { usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { toTsPoints, formatCardValue, type DexpObservation } from "./DEXP-math";
import {
  IMFX_MAX_COUNTRIES,
  countryLabel,
  isIndicatorCode,
  parseCountryList,
  toggleCountry,
  yearRangeProblem,
} from "./macro-country-math";
import "./macro-explorer.css";

const DEFAULT_INDICATOR = "NGDP_RPCH";
const DEFAULT_COUNTRIES = "USA, GBR, DEU";
const INDICATOR_ROWS = 12;
const COUNTRY_ROWS = 14;
const DEBOUNCE_MS = 300;

interface IndicatorRow {
  code: string;
  label: string;
  description?: string | null;
  dataset?: string | null;
  unit?: string | null;
}

interface IndicatorsPayload {
  data_state?: string;
  reason?: string | null;
  results?: IndicatorRow[];
  truncated?: boolean;
}

interface CountryRow {
  iso3: string;
  name: string;
}

interface CountriesPayload {
  results?: CountryRow[];
  reason?: string | null;
}

interface IndicatorMeta {
  code: string;
  label: string;
  unit?: string | null;
  scale?: string | null;
  dataset?: string | null;
  description?: string | null;
}

interface CountryData {
  iso3: string;
  name: string;
  observations: DexpObservation[];
  has_values: boolean;
  dropped_rows?: number;
  latest: DexpObservation | null;
  state: "ok" | "empty";
}

interface DataPayload {
  data_state?: string;
  reason?: string | null;
  next_actions?: string[];
  indicator?: IndicatorMeta;
  series_id?: string;
  countries?: CountryData[];
  unit?: string | null;
  scale?: string | null;
  as_of?: string | null;
  source?: string | null;
  source_mode?: string;
  note?: string | null;
  window?: { start_year: number | null; end_year: number | null };
}

export function IMFX({ code }: FunctionPaneProps) {
  const [indicator, setIndicator] = usePersistentString(
    "showme.imfx-indicator",
    DEFAULT_INDICATOR,
  );
  const [countriesText, setCountriesText] = usePersistentString(
    "showme.imfx-countries",
    DEFAULT_COUNTRIES,
  );
  const [fromYear, setFromYear] = usePersistentString("showme.imfx-from", "");
  const [toYear, setToYear] = usePersistentString("showme.imfx-to", "");
  const [indicatorFilter, setIndicatorFilter] = useState("");
  const [countryFilter, setCountryFilter] = useState("");
  const debouncedIndicatorFilter = useDebounced(indicatorFilter.trim(), DEBOUNCE_MS);

  const parsed = useMemo(
    () => parseCountryList(countriesText, IMFX_MAX_COUNTRIES),
    [countriesText],
  );
  const selectedCodes = parsed.codes;
  const yearProblem = yearRangeProblem(fromYear, toYear);
  const indicatorOk = isIndicatorCode(indicator);
  const dataEnabled =
    indicatorOk && selectedCodes.length > 0 && yearProblem === null && !parsed.overLimit;

  const indicatorsQ = useFunction<IndicatorsPayload>({
    code,
    params: { mode: "indicators", query: debouncedIndicatorFilter },
  });
  const countriesQ = useFunction<CountriesPayload>({
    code,
    params: { mode: "countries" },
  });
  const dataQ = useFunction<DataPayload>({
    code,
    enabled: dataEnabled,
    params: {
      mode: "data",
      indicator: indicator.trim(),
      countries: selectedCodes.join(","),
      start_year: fromYear.trim(),
      end_year: toYear.trim(),
    },
  });

  const payload = dataQ.data?.data;
  const countries = useMemo(() => payload?.countries ?? [], [payload]);
  const drawn = countries.filter((row) => row.has_values);
  const unit = payload?.indicator?.unit ?? payload?.unit ?? null;
  const scale = payload?.indicator?.scale ?? payload?.scale ?? null;
  // Unit and scale as DataMapper states them; a missing one is said, never guessed.
  const unitText =
    [unit, scale ? `scale ${scale}` : null].filter(Boolean).join(" · ") || "unit not stated";
  const indicatorLabel = payload?.indicator?.label ?? (indicatorOk ? indicator.trim() : "");
  const series: TsSeries[] = drawn.map((row) => ({
    id: row.iso3,
    label: countryLabel(row.name, row.iso3),
    points: toTsPoints(row.observations),
  }));
  const sourceNames = payload?.source ? [payload.source] : [];

  const setCountries = useCallback(
    (next: string[]) => setCountriesText(next.join(", ")),
    [setCountriesText],
  );

  const catalogue = indicatorsQ.data?.data?.results ?? [];
  const catalogueRows = catalogue.slice(0, INDICATOR_ROWS);
  const countryCatalogue = useMemo(
    () => countriesQ.data?.data?.results ?? [],
    [countriesQ.data],
  );
  const countryMatches = useMemo(() => {
    const needle = countryFilter.trim().toLowerCase();
    return countryCatalogue
      .filter((row) => !needle || `${row.iso3} ${row.name}`.toLowerCase().includes(needle))
      .slice(0, COUNTRY_ROWS);
  }, [countryCatalogue, countryFilter]);

  const subtitle = [
    indicatorLabel || "Choose an indicator",
    payload ? unitText : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const body = (
    <div className="imfx-body">
      <section className="imfx-controls" aria-label="IMF controls">
        <details className="imfx-details">
          <summary>
            Indicator: <strong>{indicatorOk ? indicator.trim() : "not set"}</strong>
            {indicatorLabel && indicatorOk ? ` · ${indicatorLabel}` : ""}
          </summary>
          <label className="imfx-field">
            <span className="imfx-field__label">Filter indicators</span>
            <input
              type="search"
              value={indicatorFilter}
              onChange={(e) => setIndicatorFilter(e.target.value)}
              placeholder="inflation, GDP, unemployment"
              aria-label="Filter IMF indicators"
            />
          </label>
          {indicatorsQ.state === "loading" ? <Skeleton height={16} /> : null}
          {indicatorsQ.state === "error" ? (
            <p className="imfx-state" role="status">
              Indicator list failed: {indicatorsQ.error?.message ?? "unknown error"}
            </p>
          ) : null}
          {indicatorsQ.data && catalogue.length === 0 ? (
            <p className="imfx-state" role="status">
              {indicatorsQ.data.data?.reason ?? "No indicator matched."}
            </p>
          ) : null}
          <ul className="imfx-list" aria-label="IMF indicators">
            {catalogueRows.map((row) => (
              <li key={row.code} className="imfx-row">
                <button
                  type="button"
                  className="imfx-row__button"
                  aria-pressed={row.code === indicator.trim()}
                  aria-label={`Use ${row.label} (${row.code})`}
                  onClick={() => setIndicator(row.code)}
                >
                  <span className="imfx-row__title">{row.label}</span>
                  <span className="imfx-row__meta">
                    {[row.code, row.dataset, row.unit ?? "unit not stated"]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {catalogue.length > INDICATOR_ROWS ? (
            <p className="imfx-hint">
              Showing {INDICATOR_ROWS} of {catalogue.length}. Type more words to narrow the
              list.
            </p>
          ) : null}
        </details>

        <div className="imfx-countries">
          <span className="imfx-field__label">
            Countries (ISO3, up to {IMFX_MAX_COUNTRIES})
          </span>
          <ul className="imfx-chips" aria-label="Selected countries">
            {selectedCodes.map((iso3) => (
              <li key={iso3}>
                <button
                  type="button"
                  className="imfx-chip"
                  aria-label={`Remove ${iso3}`}
                  onClick={() =>
                    setCountries(toggleCountry(selectedCodes, iso3, IMFX_MAX_COUNTRIES))
                  }
                >
                  {iso3} ×
                </button>
              </li>
            ))}
          </ul>
          <label className="imfx-field">
            <span className="imfx-field__label">Type codes or names</span>
            <input
              value={countriesText}
              onChange={(e) => setCountriesText(e.target.value)}
              aria-label="IMF country codes"
              placeholder="USA, GBR, DEU"
            />
          </label>
          {parsed.rejected.length > 0 ? (
            <p className="imfx-state" role="status">
              Not country codes: {parsed.rejected.join(", ")}. Use ISO3 codes such as USA or
              DEU.
            </p>
          ) : null}
          {parsed.overLimit ? (
            <p className="imfx-state" role="status">
              Choose at most {IMFX_MAX_COUNTRIES} countries. Remove one to add another.
            </p>
          ) : null}
          <label className="imfx-field">
            <span className="imfx-field__label">Search the country list</span>
            <input
              type="search"
              value={countryFilter}
              onChange={(e) => setCountryFilter(e.target.value)}
              aria-label="Search IMF countries"
              placeholder="Germany or DEU"
            />
          </label>
          {countriesQ.state === "error" ? (
            <p className="imfx-state" role="status">
              Country list failed: {countriesQ.error?.message ?? "unknown error"}. Type ISO3
              codes directly.
            </p>
          ) : null}
          <ul className="imfx-list" aria-label="IMF country matches">
            {countryMatches.map((row) => {
              const picked = selectedCodes.includes(row.iso3);
              return (
                <li key={row.iso3} className="imfx-row">
                  <button
                    type="button"
                    className="imfx-row__button"
                    aria-pressed={picked}
                    aria-label={`${picked ? "Remove" : "Add"} ${row.name} (${row.iso3})`}
                    onClick={() =>
                      setCountries(
                        toggleCountry(selectedCodes, row.iso3, IMFX_MAX_COUNTRIES),
                      )
                    }
                  >
                    <span className="imfx-row__title">{row.name}</span>
                    <span className="imfx-row__meta">
                      {picked ? `${row.iso3} · selected` : row.iso3}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <fieldset className="imfx-years">
          <legend className="imfx-field__label">Year range</legend>
          <label className="imfx-field imfx-field--narrow">
            <span className="imfx-field__label">From</span>
            <input
              inputMode="numeric"
              value={fromYear}
              onChange={(e) => setFromYear(e.target.value)}
              placeholder="2005"
              aria-label="From year"
              aria-invalid={yearProblem !== null}
            />
          </label>
          <label className="imfx-field imfx-field--narrow">
            <span className="imfx-field__label">To</span>
            <input
              inputMode="numeric"
              value={toYear}
              onChange={(e) => setToYear(e.target.value)}
              placeholder="latest"
              aria-label="To year"
              aria-invalid={yearProblem !== null}
            />
          </label>
          {yearProblem ? (
            <p className="imfx-state" role="status">
              {yearProblem}
            </p>
          ) : null}
        </fieldset>
      </section>

      {!indicatorOk ? (
        <Empty
          title="Choose an indicator"
          body="Open the indicator filter and pick one, for example Real GDP growth."
        />
      ) : null}
      {indicatorOk && selectedCodes.length === 0 ? (
        <Empty
          title="Choose countries"
          body={`Pick up to ${IMFX_MAX_COUNTRIES} countries to draw.`}
        />
      ) : null}

      {dataEnabled && dataQ.state === "loading" ? <Skeleton height={240} /> : null}
      {dataQ.state === "error" ? (
        <p className="imfx-state" role="status">
          The IMF request failed: {dataQ.error?.message ?? "unknown error"}
        </p>
      ) : null}
      {payload && payload.data_state && payload.data_state !== "ok" ? (
        <div className="imfx-state-block" role="status">
          <p className="imfx-state">{payload.reason ?? payload.data_state}</p>
          {payload.next_actions?.[0] ? (
            <p className="imfx-hint">{payload.next_actions[0]}</p>
          ) : null}
        </div>
      ) : null}

      {payload?.data_state === "ok" && countries.length > 0 ? (
        <>
          <div className="imfx-chart">
            <TimeSeriesChart
              series={series}
              height={320}
              allowTypeSwitch
              hidePresets
              hideValueModes
              source={sourceNames.join(" · ") || null}
              asOf={payload.as_of ?? null}
              exportName={fileSlug(
                "imfx",
                payload.series_id ?? indicator.trim(),
                "countries",
              )}
              testId="imfx-chart"
              emptyText="No published values for these countries in this window"
              note={payload.note ?? undefined}
            />
          </div>

          <div className="imfx-table-wrap">
            <h3 className="imfx-table-title">
              Latest published value{" "}
              <span className="imfx-table-unit">({unitText})</span>
            </h3>
            <div className="imfx-table-scroll">
              <table className="imfx-table" aria-label="Latest IMF values by country">
                <caption className="imfx-sr">
                  Latest published value for each selected country
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Country</th>
                    <th scope="col" className="imfx-num">
                      Latest year
                    </th>
                    <th scope="col" className="imfx-num">
                      Value
                    </th>
                    <th scope="col" className="imfx-num">
                      Years shown
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {countries.map((row) => (
                    <tr key={row.iso3}>
                      <td>
                        {countryLabel(row.name, row.iso3)}
                        {row.has_values ? null : (
                          <span className="imfx-hint">
                            {" "}
                            · no published values in this window
                          </span>
                        )}
                      </td>
                      <td className="imfx-num">
                        {row.latest ? row.latest.date.slice(0, 4) : formatMissing}
                      </td>
                      <td className="imfx-num">
                        {row.latest ? formatCardValue(row.latest.value) : formatMissing}
                      </td>
                      <td className="imfx-num">
                        {row.observations.filter((o) => o.value != null).length}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {payload.note ? <p className="imfx-hint">{payload.note}</p> : null}
          </div>
        </>
      ) : null}
    </div>
  );

  return (
    <Pane>
      <PaneHeader code={code} title="IMF Indicators" subtitle={subtitle} />
      <PaneBody>{body}</PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={payload?.source ?? "IMF DataMapper"} />
        <StatusDivider />
        <StatusSection
          label="as of"
          value={payload?.as_of ? payload.as_of.slice(0, 4) : "—"}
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
