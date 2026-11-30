/**
 * WBDA — World Bank Explorer. Any World Bank indicator for up to six countries
 * on one chart, with a searchable indicator list, a searchable country list,
 * a year preset (5, 10, 20 or 50 years) or a custom start and end year.
 *
 * Explore tab: the comparison chart, the latest value and rank per country,
 * and a table by year with each country's value (a year the World Bank does not
 * report is "—", never zero). Find indicator / Find countries tabs keep the
 * searches apart from the chart. The indicator id is always shown.
 *
 * Honesty rules: the rank counts real countries that report a value in the same
 * year (aggregates such as "World" are not ranked) and the pane states how many
 * were compared. A country the provider cannot answer keeps its named state; the
 * other countries still chart. Every panel names the World Bank and the year of
 * its latest observation.
 */
import {
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactElement,
} from "react";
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
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { Segmented, TimeSeriesChart, formatCompact } from "@/viz";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import { lastRecession, recessionBands } from "./ECST-model";
import type { FunctionPaneProps } from "./registry-types";
import {
  WBDA_DEFAULT_COUNTRY,
  WBDA_DEFAULT_INDICATOR,
  WBDA_FIRST_YEAR,
  WBDA_MAX_COUNTRIES,
  WBDA_YEAR_LABELS,
  WBDA_YEAR_OPTIONS,
  countryParams,
  countriesParam,
  customWindowError,
  indicatorParams,
  overlaySeries,
  parseStoredCountries,
  rankLabel,
  seriesParams,
  toggleCountry,
  type WbdaYears,
} from "./WBDA-math";

interface WbdaLatest {
  date: string;
  year: number;
  value: number | null;
}

interface WbdaRank {
  rank: number;
  of: number;
  year: number;
  value: number | null;
  unit: string | null;
}

interface WbdaCountry {
  iso3: string;
  name: string;
  data_state: string;
  reason: string | null;
  latest: WbdaLatest | null;
  rank: WbdaRank | null;
}

interface WbdaObservation {
  date: string;
  value: number | null;
}

interface WbdaSeriesOut {
  id: string;
  label: string;
  unit: string | null;
  observations: WbdaObservation[];
}

interface WbdaRow {
  date: string;
  year: number;
  values: Record<string, number | null>;
}

interface IndicatorRow {
  id: string;
  title: string;
  unit?: string | null;
  dataset?: string | null;
}

interface CountryRow {
  iso3: string;
  name: string;
  region?: string | null;
  income_level?: string | null;
  aggregate?: boolean;
}

interface WbdaRecessions {
  status?: string;
  reason?: string | null;
  as_of?: string | null;
  periods?: { start: string; end: string }[];
}

interface WbdaCard {
  key: string;
  label: string;
  value?: number | null;
  of?: number | null;
  unit?: string | null;
  as_of?: string | null;
}

interface WbdaData {
  status?: string;
  data_state?: string;
  reason?: string | null;
  indicator?: { id: string; title: string; unit: string | null; source: string } | null;
  start_year?: number;
  end_year?: number;
  countries?: WbdaCountry[];
  series?: WbdaSeriesOut[];
  rows?: WbdaRow[];
  cards?: WbdaCard[];
  recessions?: WbdaRecessions | null;
  as_of?: string | null;
  source?: string | null;
  next_actions?: string[];
  results?: unknown[];
  count?: number;
}

type Tab = "explore" | "indicator" | "countries";

const TAB_ITEMS = [
  { id: "explore" as Tab, label: "Explore" },
  { id: "indicator" as Tab, label: "Find indicator" },
  { id: "countries" as Tab, label: "Find countries" },
];

const YEAR_OPTIONS = WBDA_YEAR_OPTIONS.map((id) => ({ id, label: WBDA_YEAR_LABELS[id] }));
const RECESSION_IDS = ["on", "off"] as const;
type RecessionChoice = (typeof RECESSION_IDS)[number];
const RECESSION_OPTIONS = [
  {
    id: "on" as RecessionChoice,
    label: "On",
    title: "Shade US recession periods (FRED USREC)",
  },
  { id: "off" as RecessionChoice, label: "Off", title: "Hide recession shading" },
];
const CURRENT_YEAR = new Date().getFullYear();

export function WBDAPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = useState<Tab>("explore");
  const [indicator, setIndicator] = usePersistentString(
    "showme.wbda.indicator",
    WBDA_DEFAULT_INDICATOR,
  );
  const [storedCountries, setStoredCountries] = usePersistentString(
    "showme.wbda.countries",
    WBDA_DEFAULT_COUNTRY,
  );
  const [years, setYears] = usePersistentOption<WbdaYears>(
    "showme.wbda.years",
    WBDA_YEAR_OPTIONS,
    "10",
  );
  const [startYear, setStartYear] = usePersistentString(
    "showme.wbda.start",
    String(CURRENT_YEAR - 9),
  );
  const [endYear, setEndYear] = usePersistentString(
    "showme.wbda.end",
    String(CURRENT_YEAR),
  );
  const [indicatorInput, setIndicatorInput] = useState("");
  const [indicatorQuery, setIndicatorQuery] = useState("");
  const [countryInput, setCountryInput] = useState("");
  const [limitNote, setLimitNote] = useState<string | null>(null);
  const [recessionChoice, setRecessionChoice] = usePersistentOption<RecessionChoice>(
    "showme.wbda.recessions",
    RECESSION_IDS,
    "on",
  );

  const selected = useMemo(() => parseStoredCountries(storedCountries), [storedCountries]);
  const windowError =
    years === "custom" ? customWindowError(startYear, endYear, CURRENT_YEAR) : null;

  const seriesRequest = useMemo(
    () => ({
      ...seriesParams({
        indicator: indicator.trim(),
        countries: selected,
        years,
        startYear,
        endYear,
      }),
      // Shading off is sent so the backend skips the USREC read; on is the backend default.
      ...(recessionChoice === "off" ? { recessions: "off" } : {}),
    }),
    [indicator, selected, years, startYear, endYear, recessionChoice],
  );
  const seriesEnabled =
    selected.length > 0 && windowError === null && indicator.trim().length > 0;
  const series = useFunction<WbdaData>({
    code,
    params: seriesRequest,
    enabled: seriesEnabled,
  });

  const indicatorRequest = useMemo(
    () => indicatorParams(indicatorQuery) ?? { mode: "indicators" },
    [indicatorQuery],
  );
  const indicators = useFunction<WbdaData>({
    code,
    params: indicatorRequest,
    enabled: tab === "indicator" && indicatorParams(indicatorQuery) !== null,
  });

  const countryRequest = useMemo(
    () => countryParams(countryInput) ?? { mode: "countries" },
    [countryInput],
  );
  const countries = useFunction<WbdaData>({
    code,
    params: countryRequest,
    enabled: tab === "countries" && countryParams(countryInput) !== null,
  });

  const payload = series.data?.data;
  const countryRows = payload?.countries ?? [];
  const overlay = useMemo(
    () =>
      overlaySeries(
        (payload?.series ?? []).map((s) => ({
          id: s.id,
          label: s.label,
          observations: s.observations,
        })),
      ),
    [payload],
  );
  const indicatorId = payload?.indicator?.id ?? indicator.trim();
  const recessionsOn = recessionChoice === "on";
  const recession = payload?.recessions ?? null;
  const recessionShade = useMemo(
    () =>
      recessionsOn && recession?.status === "ok" ? recessionBands(recession.periods) : [],
    [recessionsOn, recession],
  );
  const lastRecessionLabel = useMemo(
    () =>
      recessionsOn && recession?.status === "ok"
        ? lastRecession(recession.periods, recession.as_of)
        : null,
    [recessionsOn, recession],
  );
  const recessionNote = !recessionsOn
    ? "Recession shading off."
    : recession?.status === "ok"
      ? `Shaded: US recessions, FRED USREC through ${recession.as_of ?? "—"}.` +
        (lastRecessionLabel
          ? ` Last recession: peak ${lastRecessionLabel.peak}${
              lastRecessionLabel.trough
                ? `, trough ${lastRecessionLabel.trough}`
                : ", still ongoing"
            }.`
          : "")
      : `Recession dates unavailable${recession?.reason ? `: ${recession.reason}` : ""}.`;
  const indicatorTitle = payload?.indicator?.title ?? null;
  const unit = payload?.indicator?.unit ?? null;
  const asOf = payload?.as_of ?? null;
  const source = payload?.source ?? "World Bank Indicators API";

  const pickCountry = (iso3: string) => {
    const next = toggleCountry(selected, iso3);
    setLimitNote(
      next.blocked
        ? `${WBDA_MAX_COUNTRIES} countries is the limit. Remove one to add ${iso3}.`
        : null,
    );
    if (!next.blocked) setStoredCountries(countriesParam(next.selected));
  };

  const useIndicator = (id: string) => {
    setIndicator(id);
    setTab("explore");
  };

  const onIndicatorSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIndicatorQuery(indicatorInput.trim().replace(/\s+/g, " "));
  };

  const cards = payload?.cards ?? [];
  const yearLabel = payload
    ? `${payload.start_year ?? "—"}–${payload.end_year ?? "—"}`
    : "—";

  let explore: ReactElement;
  if (!seriesEnabled) {
    explore = (
      <Empty
        title={
          windowError
            ? "Check the year window"
            : selected.length === 0
              ? "Choose a country"
              : "Choose an indicator"
        }
        body={
          windowError ??
          "Pick up to six countries on Find countries, and an indicator on Find indicator."
        }
        icon="⌕"
      />
    );
  } else if (series.state === "loading" || series.state === "idle") {
    explore = (
      <div className="u-grid-gap-8">
        <Skeleton height={48} />
        <Skeleton height={300} />
      </div>
    );
  } else if (series.state === "error") {
    explore = <Empty title="Function error" body={series.error?.message ?? "—"} icon="!" />;
  } else if (!payload || payload.data_state !== "ok") {
    explore = (
      <Empty
        title={stateTitle(payload?.data_state ?? "provider_unavailable")}
        body={
          payload?.reason ?? payload?.next_actions?.[0] ?? "The World Bank did not answer."
        }
        icon="!"
      />
    );
  } else {
    explore = (
      <div className="u-grid-gap-14">
        <section style={cardGridStyle} aria-label="WBDA latest values and ranks">
          {cards.map((card) => (
            <StatCard
              key={card.key}
              label={card.label}
              value={
                card.key === "rank"
                  ? rankLabel(card.value, card.of)
                  : formatCompact(card.value ?? null, 2)
              }
              caption={
                card.as_of ? `as of ${card.as_of.slice(0, 4)}` : "no value in window"
              }
              tone="neutral"
            />
          ))}
        </section>
        <TimeSeriesChart
          series={overlay}
          bands={recessionShade}
          height={300}
          hidePresets
          source={source}
          asOf={asOf}
          exportName={`wbda-${indicatorId}`}
          emptyText="No World Bank values in this window"
          testId="wbda-chart"
        />
        <p style={muteBlock} role="note">
          {recessionNote}
        </p>
        <section aria-label="Country summary" style={tableScrollStyle}>
          <table style={tableStyle} className="wbda-countries">
            <thead>
              <tr>
                <th style={thStyle} scope="col">
                  Country
                </th>
                <th style={{ ...thStyle, ...thRight }} scope="col">
                  Latest year
                </th>
                <th style={{ ...thStyle, ...thRight }} scope="col">
                  Latest value
                </th>
                <th style={{ ...thStyle, ...thRight }} scope="col">
                  Rank
                </th>
              </tr>
            </thead>
            <tbody>
              {countryRows.map((row) => (
                <tr key={row.iso3}>
                  <td style={tdStyle}>
                    <span style={strongStyle}>{row.name}</span>{" "}
                    <span style={monoMute}>{row.iso3}</span>
                    {row.latest ? null : (
                      <span style={muteBlock}>
                        {row.reason ?? stateTitle(row.data_state)}
                      </span>
                    )}
                  </td>
                  <td style={{ ...tdStyle, ...tdRight }}>{row.latest?.year ?? "—"}</td>
                  <td style={{ ...tdStyle, ...tdRight }}>
                    {formatCompact(row.latest?.value ?? null, 2)}
                  </td>
                  <td style={{ ...tdStyle, ...tdRight }}>
                    {row.rank ? rankLabel(row.rank.rank, row.rank.of) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section aria-label="WBDA values by year" style={tableScrollStyle}>
          <table style={tableStyle} className="wbda-values">
            <thead>
              <tr>
                <th style={thStyle} scope="col">
                  Year
                </th>
                {countryRows.map((row) => (
                  <th key={row.iso3} style={{ ...thStyle, ...thRight }} scope="col">
                    {row.iso3}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(payload.rows ?? []).map((row) => (
                <tr key={row.date}>
                  <td style={tdStyle}>{row.year}</td>
                  {countryRows.map((c) => (
                    <td key={c.iso3} style={{ ...tdStyle, ...tdRight }}>
                      {formatCompact(row.values[c.iso3] ?? null, 2)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    );
  }

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="World Bank Explorer"
        subtitle={indicatorTitle ? `${indicatorTitle}` : `Indicator ${indicatorId}`}
      />
      <PaneBody>
        <div className="u-grid-gap-14">
          <Tabs
            items={TAB_ITEMS}
            active={tab}
            onChange={(id) => setTab(id as Tab)}
            ariaLabel="WBDA views"
          />
          {tab === "explore" ? (
            <div
              className="u-grid-gap-8"
              role="group"
              aria-label="World Bank series controls"
              style={controlRowStyle}
            >
              <span style={indicatorChipStyle}>
                Indicator <strong style={monoStrong}>{indicatorId}</strong>
                {unit ? <span style={monoMute}>{` · unit: ${unit}`}</span> : null}
              </span>
              <span style={chipRowStyle} aria-label="Selected countries">
                {selected.map((iso) => (
                  <button
                    key={iso}
                    type="button"
                    className="btn"
                    aria-label={`Remove ${iso}`}
                    onClick={() =>
                      setStoredCountries(countriesParam(selected.filter((c) => c !== iso)))
                    }
                    style={chipStyle}
                  >
                    {iso} ×
                  </button>
                ))}
              </span>
              <Segmented
                options={YEAR_OPTIONS}
                value={years}
                onChange={setYears}
                ariaLabel="Year window"
              />
              <Segmented
                options={RECESSION_OPTIONS}
                value={recessionChoice}
                onChange={setRecessionChoice}
                ariaLabel="Recession shading"
              />
              {years === "custom" ? (
                <span style={controlRowStyle}>
                  <input
                    type="number"
                    aria-label="Start year"
                    min={WBDA_FIRST_YEAR}
                    max={CURRENT_YEAR}
                    value={startYear}
                    onChange={(event) => setStartYear(event.target.value)}
                    style={numberStyle}
                  />
                  <span style={monoMute}>to</span>
                  <input
                    type="number"
                    aria-label="End year"
                    min={WBDA_FIRST_YEAR}
                    max={CURRENT_YEAR}
                    value={endYear}
                    onChange={(event) => setEndYear(event.target.value)}
                    style={numberStyle}
                  />
                </span>
              ) : null}
              {windowError ? (
                <span role="alert" style={errorStyle}>
                  {windowError}
                </span>
              ) : null}
            </div>
          ) : null}
          {tab === "explore" ? explore : null}
          {tab === "indicator" ? (
            <div className="u-grid-gap-14">
              <form
                onSubmit={onIndicatorSearch}
                role="search"
                aria-label="World Bank indicator search"
                style={controlRowStyle}
              >
                <input
                  type="text"
                  value={indicatorInput}
                  onChange={(event) => setIndicatorInput(event.target.value)}
                  placeholder="gdp, population, inflation"
                  aria-label="Indicator search"
                  style={inputStyle}
                />
                <button
                  type="submit"
                  className="btn"
                  disabled={indicatorInput.trim().length < 2}
                >
                  Search
                </button>
              </form>
              <IndicatorResults
                ready={indicatorParams(indicatorQuery) !== null}
                state={indicators.state}
                error={indicators.error}
                data={indicators.data?.data}
                onUse={useIndicator}
                activeId={indicatorId}
              />
            </div>
          ) : null}
          {tab === "countries" ? (
            <div className="u-grid-gap-14">
              <form
                role="search"
                aria-label="World Bank country search"
                style={controlRowStyle}
                onSubmit={(e) => e.preventDefault()}
              >
                <input
                  type="text"
                  value={countryInput}
                  onChange={(event) => setCountryInput(event.target.value)}
                  placeholder="Name or ISO3 code, for example Germany or DEU"
                  aria-label="Country search"
                  style={{ ...inputStyle, minWidth: 320 }}
                />
                <span style={monoMute}>
                  {selected.length} of {WBDA_MAX_COUNTRIES} selected
                </span>
              </form>
              {limitNote ? (
                <p role="status" style={errorStyle}>
                  {limitNote}
                </p>
              ) : null}
              <CountryResults
                ready={countryParams(countryInput) !== null}
                state={countries.state}
                error={countries.error}
                data={countries.data?.data}
                selected={selected}
                onToggle={pickCountry}
              />
            </div>
          ) : null}
        </div>
      </PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={source} />
        <StatusDivider />
        <StatusSection label="latest year" value={asOf ? asOf.slice(0, 4) : "—"} />
        <StatusDivider />
        <StatusSection label="window" value={yearLabel} />
        <StatusDivider />
        <StatusSection label="indicator" value={indicatorId} />
      </PaneFooter>
    </Pane>
  );
}

function stateTitle(state: string): string {
  switch (state) {
    case "not_found":
      return "Not found at the World Bank";
    case "empty":
      return "No values in this window";
    case "rate_limited":
      return "World Bank is rate limiting";
    case "input_error":
      return "Check the selection";
    default:
      return "World Bank unavailable";
  }
}

interface IndicatorResultsProps {
  ready: boolean;
  state: string;
  error?: { message?: string } | null;
  data: WbdaData | undefined;
  onUse: (id: string) => void;
  activeId: string;
}

function IndicatorResults({
  ready,
  state,
  error,
  data,
  onUse,
  activeId,
}: IndicatorResultsProps) {
  if (!ready)
    return (
      <Empty
        title="Search the World Bank catalogue"
        body="Type at least two letters, for example gdp or population."
        icon="⌕"
      />
    );
  if (state === "loading" || state === "idle" || state === "refreshing")
    return <Skeleton height={80} />;
  if (state === "error")
    return <Empty title="Search failed" body={error?.message ?? "—"} icon="!" />;
  if (!data || data.data_state !== "ok") {
    return (
      <Empty
        title={
          data?.data_state === "empty" ? "No indicator matched" : "Catalogue unavailable"
        }
        body={data?.reason ?? data?.next_actions?.[0] ?? "The World Bank did not answer."}
        icon="!"
      />
    );
  }
  const rows = (data.results ?? []) as IndicatorRow[];
  return (
    <div style={tableScrollStyle}>
      <table
        style={tableStyle}
        className="wbda-indicators"
        aria-label="World Bank indicator results"
      >
        <thead>
          <tr>
            <th style={thStyle} scope="col">
              Indicator
            </th>
            <th style={thStyle} scope="col">
              Unit
            </th>
            <th style={thStyle} scope="col">
              Source
            </th>
            <th style={{ ...thStyle, ...thRight }} scope="col">
              Use
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td style={tdStyle}>
                <span style={strongStyle}>{row.title}</span>
                <span style={{ ...monoMute, display: "block" }}>{row.id}</span>
              </td>
              <td style={tdStyle}>{row.unit ?? "—"}</td>
              <td style={tdStyle}>{row.dataset ?? "—"}</td>
              <td style={{ ...tdStyle, ...tdRight }}>
                <button
                  type="button"
                  className="btn"
                  aria-label={`Use ${row.id}`}
                  aria-pressed={row.id === activeId}
                  onClick={() => onUse(row.id)}
                >
                  Use
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface CountryResultsProps {
  ready: boolean;
  state: string;
  error?: { message?: string } | null;
  data: WbdaData | undefined;
  selected: string[];
  onToggle: (iso3: string) => void;
}

function CountryResults({
  ready,
  state,
  error,
  data,
  selected,
  onToggle,
}: CountryResultsProps) {
  if (!ready)
    return (
      <Empty
        title="Search countries"
        body="Type at least two letters, a country name or ISO3 code."
        icon="⌕"
      />
    );
  if (state === "loading" || state === "idle" || state === "refreshing")
    return <Skeleton height={80} />;
  if (state === "error")
    return <Empty title="Search failed" body={error?.message ?? "—"} icon="!" />;
  if (!data || data.data_state !== "ok") {
    return (
      <Empty
        title="No country matched"
        body={data?.reason ?? "Try a country name or ISO3 code."}
        icon="!"
      />
    );
  }
  const rows = (data.results ?? []) as CountryRow[];
  return (
    <div style={tableScrollStyle}>
      <table
        style={tableStyle}
        className="wbda-country-results"
        aria-label="World Bank country results"
      >
        <thead>
          <tr>
            <th style={thStyle} scope="col">
              Country
            </th>
            <th style={thStyle} scope="col">
              Region
            </th>
            <th style={thStyle} scope="col">
              Income
            </th>
            <th style={{ ...thStyle, ...thRight }} scope="col">
              Compare
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const on = selected.includes(row.iso3);
            return (
              <tr key={row.iso3}>
                <td style={tdStyle}>
                  <span style={strongStyle}>{row.name}</span>{" "}
                  <span style={monoMute}>{row.iso3}</span>
                  {row.aggregate ? (
                    <span style={muteBlock}>aggregate, not a country</span>
                  ) : null}
                </td>
                <td style={tdStyle}>{row.region ?? "—"}</td>
                <td style={tdStyle}>{row.income_level ?? "—"}</td>
                <td style={{ ...tdStyle, ...tdRight }}>
                  <button
                    type="button"
                    className="btn"
                    aria-pressed={on}
                    aria-label={`${on ? "Remove" : "Add"} ${row.iso3}`}
                    onClick={() => onToggle(row.iso3)}
                  >
                    {on ? "Selected" : "Add"}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const cardGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
  gap: 10,
};
const controlRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
};
const chipRowStyle: CSSProperties = { display: "inline-flex", flexWrap: "wrap", gap: 6 };
const chipStyle: CSSProperties = {
  padding: "2px 8px",
  fontFamily: "JetBrains Mono, monospace",
};
const indicatorChipStyle: CSSProperties = {
  fontSize: "var(--font-size-sm)",
  color: "var(--text-primary)",
};
const inputStyle: CSSProperties = {
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "4px 8px",
  minWidth: 240,
  fontSize: "var(--font-size-sm)",
};
const numberStyle: CSSProperties = {
  ...inputStyle,
  minWidth: 96,
  width: 96,
  fontVariantNumeric: "tabular-nums",
};
const errorStyle: CSSProperties = {
  color: "var(--warn)",
  fontSize: "var(--font-size-sm)",
  margin: 0,
};
const tableScrollStyle: CSSProperties = { overflowX: "auto" };
const tableStyle: CSSProperties = {
  borderCollapse: "collapse",
  width: "100%",
  fontSize: "var(--font-size-md)",
};
const thStyle: CSSProperties = {
  textAlign: "left",
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  whiteSpace: "nowrap",
};
const thRight: CSSProperties = { textAlign: "right" };
const tdStyle: CSSProperties = {
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  textAlign: "left",
  verticalAlign: "top",
};
const tdRight: CSSProperties = {
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
};
const strongStyle: CSSProperties = { fontWeight: 600, color: "var(--text-primary)" };
const monoStrong: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontWeight: 600,
};
const monoMute: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
};
const muteBlock: CSSProperties = {
  display: "block",
  color: "var(--text-mute)",
  fontSize: "var(--font-size-xs)",
};
