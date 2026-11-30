/**
 * STCA — Statistics Canada. GDP, CPI, labour force and housing starts from the
 * keyless Statistics Canada WDS (see backend/showme/engine/functions/macro/stca.py).
 *
 * Series tab: a topic, a series, a province (only where the series carries
 * provinces) and a window. The chart, latest-value cards and a table show the
 * observations; the table number, vector id and the coordinate's member names
 * say exactly which Statistics Canada cube the numbers came from.
 * Vector finder tab: a table number plus member words (for example
 * "36-10-0104 Ontario") searches the table's dimension members and resolves
 * each one to a vector. "Chart this vector" plots it on the series tab.
 *
 * Honesty rules: a missing period is a gap ("—") and never plotted as zero; a
 * provider or input problem is shown with its named state and the backend's next
 * action; the source and the date of the latest observation are always stated.
 * Nothing refreshes by hand: the pane follows the live cadence like every pane.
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
import { Segmented, TimeSeriesChart, type TsSeries } from "@/viz";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  DEFAULT_STCA_PRESET,
  DEFAULT_STCA_RANGE,
  STCA_RANGES,
  STCA_TOPICS,
  cubeParams,
  findParams,
  formatStcaChange,
  formatStcaValue,
  normaliseTable,
  provincesFor,
  resolveProvince,
  seriesParams,
  tableLabel,
  tableSeriesParams,
  toPoints,
  topicOf,
  type StcaRange,
  type StcaTopic,
} from "./STCA-math";

const PRESET_KEYS = STCA_TOPICS.flatMap((topic) =>
  topic.presets.map((preset) => preset.key),
);
const TABLE_ROWS = 120;

interface StcaObservation {
  date: string;
  value: number | null;
}

interface StcaSeriesPayload {
  date?: string;
  observations: StcaObservation[];
  title?: string;
  unit?: string | null;
}

interface StcaCard {
  key: string;
  label: string;
  value?: number | null;
  pct?: number | null;
  unit?: string | null;
  as_of?: string | null;
}

interface StcaMember {
  dimension: string;
  member: string;
}

interface StcaData {
  status?: string;
  data_state?: string;
  reason?: string | null;
  series?: StcaSeriesPayload | null;
  rows?: StcaObservation[];
  cards?: StcaCard[];
  as_of?: string | null;
  source?: string | null;
  vector?: string | null;
  table?: string | null;
  product_id?: number | null;
  coordinate?: string | null;
  cube_title?: string | null;
  members?: StcaMember[];
  province?: string | null;
  province_options?: string[];
  source_mode?: string;
  table_mode?: boolean;
  filters?: StcaMember[];
  defaults?: StcaMember[];
  next_actions?: string[];
}

interface FindRow {
  id: string;
  title: string;
  dataset?: string | null;
  coordinate?: string | null;
}

interface FindData {
  status?: string;
  data_state?: string;
  reason?: string | null;
  results?: FindRow[];
  count?: number;
  note?: string | null;
  source?: string | null;
  next_actions?: string[];
}

interface StcaCubeMember {
  id: number;
  name: string;
}

interface StcaCubeDim {
  position: number;
  name: string;
  members: StcaCubeMember[];
}

interface StcaCubeData {
  status?: string;
  data_state?: string;
  reason?: string | null;
  table?: string | null;
  cube_title?: string | null;
  dimensions?: StcaCubeDim[];
  truncated?: boolean;
  next_actions?: string[];
}

type Tab = "series" | "finder" | "table";

const TAB_ITEMS = [
  { id: "series" as Tab, label: "Series" },
  { id: "table" as Tab, label: "Table filters" },
  { id: "finder" as Tab, label: "Vector finder" },
];

const RANGE_OPTIONS = STCA_RANGES.map((range) => ({ id: range, label: range }));
const TOPIC_OPTIONS = STCA_TOPICS.map((topic) => ({
  id: topic.id as StcaTopic,
  label: topic.label,
}));

export function STCAPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = useState<Tab>("series");
  const [preset, setPreset] = usePersistentOption<string>(
    "showme.stca.preset",
    PRESET_KEYS,
    DEFAULT_STCA_PRESET,
  );
  const [province, setProvince] = usePersistentString("showme.stca.province", "Canada");
  const [range, setRange] = usePersistentOption<StcaRange>(
    "showme.stca.range",
    STCA_RANGES,
    DEFAULT_STCA_RANGE,
  );
  const [customVector, setCustomVector] = useState<string | null>(null);
  const [finderInput, setFinderInput] = useState("");
  const [finderQuery, setFinderQuery] = useState("");
  const [savedTable, setSavedTable] = usePersistentString("showme.stca.table", "");
  const [tableInput, setTableInput] = useState(savedTable);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const tableQuery = normaliseTable(savedTable) ?? "";

  const topic = topicOf(preset);
  const provinceChoices = provincesFor(preset);
  const effectiveProvince = resolveProvince(preset, province);

  const seriesRequest = useMemo(
    () =>
      seriesParams({ preset, province: effectiveProvince, range, vector: customVector }),
    [preset, effectiveProvince, range, customVector],
  );
  const series = useFunction<StcaData>({
    code,
    params: seriesRequest,
    enabled: tab === "series",
  });

  const finderRequest = useMemo(() => findParams(finderQuery), [finderQuery]);
  const finder = useFunction<FindData>({
    code,
    params: finderRequest ?? {},
    enabled: tab === "finder" && finderRequest !== null,
  });

  const cubeRequest = useMemo(() => cubeParams(tableQuery), [tableQuery]);
  const cube = useFunction<StcaCubeData>({
    code,
    params: cubeRequest ?? {},
    enabled: tab === "table" && cubeRequest !== null,
  });
  const cubeDimensions = cube.data?.data?.dimensions ?? [];
  const cubeReady =
    cube.data?.data?.status === "ok" &&
    cube.data?.data?.table === tableQuery &&
    cubeDimensions.length > 0;
  const tableSeriesRequest = useMemo(
    () => (cubeReady ? tableSeriesParams(tableQuery, selections, range) : null),
    [cubeReady, tableQuery, selections, range],
  );
  const tableSeries = useFunction<StcaData>({
    code,
    params: tableSeriesRequest ?? {},
    enabled: tab === "table" && tableSeriesRequest !== null,
  });
  const active = tab === "table" ? tableSeries : series;

  const payload = active.data?.data;
  const cards = payload?.cards ?? [];
  const dataState = payload?.data_state ?? payload?.status ?? "—";
  const points: TsSeries[] = useMemo(() => {
    if (!payload?.series) return [];
    return [
      {
        id: "stca",
        label: payload.series.title ?? payload.vector ?? "Series",
        points: toPoints(payload.series.observations),
      },
    ];
  }, [payload]);
  const tableRows = useMemo(() => (payload?.rows ?? []).slice(0, TABLE_ROWS), [payload]);
  const periodCount = payload?.rows?.length ?? 0;
  const asOf = payload?.as_of ?? null;
  const source = payload?.source ?? "Statistics Canada (WDS)";
  // The footer describes what is on screen: on the finder tab it names the finder, not the last series.
  const onFinderTab = tab === "finder";
  const finderPayload = finder.data?.data;
  const footerSource = onFinderTab
    ? (finderPayload?.source ?? "Statistics Canada (WDS table metadata)")
    : source;
  const footerAsOf = onFinderTab ? null : asOf;
  const footerState = onFinderTab ? (finderPayload?.data_state ?? "—") : dataState;
  const footerTable = onFinderTab ? "—" : tableLabel(payload?.table);
  const footerVector = onFinderTab ? "—" : (payload?.vector ?? "—");

  const onTopic = (next: StcaTopic) => {
    const first = STCA_TOPICS.find((t) => t.id === next)?.presets[0];
    if (first) {
      setPreset(first.key);
      setCustomVector(null);
    }
  };

  const onTable = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normal = normaliseTable(tableInput);
    if (normal === null) return;
    setSavedTable(normal);
    setSelections({});
  };

  const onSelect = (dimension: string, member: string) => {
    setSelections((prev) => {
      const next = { ...prev };
      if (member) next[dimension] = member;
      else delete next[dimension];
      return next;
    });
  };

  const onFinder = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFinderQuery(finderInput.trim().replace(/\s+/g, " "));
  };

  const chart = (
    <section aria-label="Statistics Canada chart" className="u-grid-gap-8">
      <TimeSeriesChart
        series={points}
        height={300}
        hidePresets
        source={source}
        asOf={asOf}
        exportName={`stca-${payload?.vector ?? "series"}`}
        emptyText="No numeric observations in this window"
        testId="stca-chart"
      />
    </section>
  );

  let body: ReactElement;
  if (tab === "finder") {
    body = (
      <FinderView
        input={finderInput}
        onInput={setFinderInput}
        onSubmit={onFinder}
        state={finder.state}
        error={finder.error}
        data={finder.data?.data}
        hasQuery={finderRequest !== null}
        onChart={(id) => {
          setCustomVector(id);
          setTab("series");
        }}
      />
    );
  } else if (tab === "table" && !cubeReady) {
    body =
      tableQuery === "" ? (
        <Empty
          title="Choose a table"
          body="Enter a Statistics Canada table number, for example 14-10-0287 (labour force by sex and age) or 36-10-0104 (GDP by industry)."
          icon="⌕"
        />
      ) : cube.state === "error" ? (
        <Empty title="Function error" body={cube.error?.message ?? "—"} icon="!" />
      ) : cube.data?.data && cube.data.data.status !== "ok" ? (
        <Empty
          title={stateTitle(cube.data.data.data_state ?? "")}
          body={
            cube.data.data.reason ??
            cube.data.data.next_actions?.[0] ??
            "Statistics Canada did not answer."
          }
          icon="!"
        />
      ) : (
        <Skeleton height={48} />
      );
  } else if (active.state === "loading" || active.state === "idle") {
    body = (
      <div className="u-grid-gap-8">
        <Skeleton height={48} />
        <Skeleton height={300} />
      </div>
    );
  } else if (active.state === "error") {
    body = <Empty title="Function error" body={active.error?.message ?? "—"} icon="!" />;
  } else if (
    !payload ||
    payload.status === "provider_unavailable" ||
    payload.status === "input_error" ||
    !payload.series
  ) {
    body = (
      <Empty
        title={stateTitle(dataState)}
        body={
          payload?.reason ??
          payload?.next_actions?.[0] ??
          "Statistics Canada did not answer."
        }
        icon="!"
      />
    );
  } else {
    body = (
      <div className="u-grid-gap-14">
        <section style={cardGridStyle} aria-label="STCA latest values">
          {cards.map((card) => (
            <StatCard
              key={card.key}
              label={card.label}
              value={cardValue(card)}
              caption={card.as_of ? `as of ${card.as_of}` : "no value in window"}
              tone={
                card.key === "change" || card.key === "yoy" ? toneOf(card.value) : "neutral"
              }
            />
          ))}
        </section>
        {chart}
        <Identifiers payload={payload} />
        <div style={tableScrollStyle}>
          <table
            className="stca-table"
            style={tableStyle}
            aria-label="Statistics Canada observations"
          >
            <thead>
              <tr>
                <th style={thStyle} scope="col">
                  Period
                </th>
                <th style={{ ...thStyle, ...thRightStyle }} scope="col">
                  Value{payload.series.unit ? ` (${payload.series.unit})` : ""}
                </th>
              </tr>
            </thead>
            <tbody>
              {tableRows.map((row) => (
                <tr key={row.date}>
                  <td style={tdStyle}>{row.date}</td>
                  <td style={{ ...tdStyle, ...tdRightStyle }}>
                    {formatStcaValue(row.value)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {periodCount > TABLE_ROWS ? (
            <p style={muteStyle} role="note">
              Showing the latest {TABLE_ROWS} of {periodCount} periods. The chart shows the whole window.
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Statistics Canada"
        subtitle={payload?.cube_title ?? "GDP, CPI, labour force and housing starts"}
      />
      <PaneBody>
        <div className="u-grid-gap-14">
          <Tabs
            items={TAB_ITEMS}
            active={tab}
            onChange={(id) => setTab(id as Tab)}
            ariaLabel="STCA views"
          />
          {tab === "series" ? (
            <div
              className="u-grid-gap-8"
              role="group"
              aria-label="Statistics Canada series controls"
              style={controlRowStyle}
            >
              <Segmented
                options={TOPIC_OPTIONS}
                value={topic.id}
                onChange={onTopic}
                ariaLabel="Topic"
              />
              {topic.presets.length > 1 ? (
                <span style={inlineLabelStyle}>
                  <select
                    aria-label="Series"
                    value={preset}
                    onChange={(event) => {
                      setPreset(event.target.value);
                      setCustomVector(null);
                    }}
                    style={selectStyle}
                  >
                    {topic.presets.map((choice) => (
                      <option key={choice.key} value={choice.key}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                </span>
              ) : null}
              <span style={inlineLabelStyle}>
                <select
                  aria-label="Province"
                  value={effectiveProvince}
                  disabled={provinceChoices.length === 0 || customVector !== null}
                  title={
                    provinceChoices.length === 0
                      ? "This series is national (Canada) only"
                      : undefined
                  }
                  onChange={(event) => setProvince(event.target.value)}
                  style={selectStyle}
                >
                  {(provinceChoices.length ? provinceChoices : ["Canada"]).map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </span>
              <Segmented
                options={RANGE_OPTIONS}
                value={range}
                onChange={setRange}
                ariaLabel="Date range"
              />
              {customVector ? (
                <span style={customChipStyle} role="status">
                  Vector {customVector}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setCustomVector(null)}
                    aria-label="Show the preset series again"
                    style={clearButtonStyle}
                  >
                    Clear
                  </button>
                </span>
              ) : null}
            </div>
          ) : null}
          {tab === "table" ? (
            <TableControls
              input={tableInput}
              invalid={tableInput.trim() !== "" && normaliseTable(tableInput) === null}
              onInput={setTableInput}
              onSubmit={onTable}
              dimensions={cubeDimensions}
              truncated={cube.data?.data?.truncated === true}
              selections={selections}
              onSelect={onSelect}
            />
          ) : null}
          {body}
        </div>
      </PaneBody>
      <PaneFooter>
        <StatusSection label="source" value={footerSource} />
        <StatusDivider />
        <StatusSection label="as of" value={footerAsOf ?? "—"} />
        <StatusDivider />
        <StatusSection label="state" value={footerState} />
        <StatusDivider />
        <StatusSection label="table" value={footerTable} />
        <StatusDivider />
        <StatusSection label="vector" value={footerVector} />
      </PaneFooter>
    </Pane>
  );
}

function stateTitle(state: string): string {
  switch (state) {
    case "input_error":
      return "Check the series choice";
    case "empty":
      return "No values in this window";
    case "provider_unavailable":
      return "Statistics Canada unavailable";
    case "rate_limited":
      return "Statistics Canada is rate limiting";
    default:
      return "No Statistics Canada data";
  }
}

function cardValue(card: StcaCard): string {
  if (card.key === "as_of") return card.as_of ?? "—";
  if (card.key === "change" || card.key === "yoy") {
    const pct =
      card.pct != null && Number.isFinite(card.pct)
        ? ` (${formatStcaChange(card.pct)}%)`
        : "";
    return `${formatStcaChange(card.value)}${pct}`;
  }
  return formatStcaValue(card.value);
}

function toneOf(value: number | null | undefined): "positive" | "negative" | "neutral" {
  if (value == null || !Number.isFinite(value) || value === 0) return "neutral";
  return value > 0 ? "positive" : "negative";
}

function Identifiers({ payload }: { payload: StcaData }) {
  const members = payload.members ?? [];
  const defaults = payload.defaults ?? [];
  return (
    <section aria-label="Table and vector identifiers" style={identifierStyle}>
      <span>
        Table <strong style={monoStrong}>{tableLabel(payload.table)}</strong>
      </span>
      <span>
        Vector <strong style={monoStrong}>{payload.vector ?? "—"}</strong>
      </span>
      {payload.coordinate ? (
        <span style={monoMute}>coordinate {payload.coordinate}</span>
      ) : null}
      {payload.cube_title ? <span style={muteStyle}>{payload.cube_title}</span> : null}
      {members.length > 0 ? (
        <span style={muteStyle}>
          {members.map((m) => `${m.dimension}: ${m.member}`).join(" · ")}
        </span>
      ) : null}
      {defaults.length > 0 ? (
        <span style={muteStyle}>
          Not filtered, first member used: {defaults.map((d) => `${d.dimension} = ${d.member}`).join(" · ")}
        </span>
      ) : null}
    </section>
  );
}

interface TableControlsProps {
  input: string;
  invalid: boolean;
  onInput: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  dimensions: StcaCubeDim[];
  truncated: boolean;
  selections: Readonly<Record<string, string>>;
  onSelect: (dimension: string, member: string) => void;
}

/** Table number box and one member picker per table dimension (sex, age, product, geography...). */
function TableControls({
  input,
  invalid,
  onInput,
  onSubmit,
  dimensions,
  truncated,
  selections,
  onSelect,
}: TableControlsProps) {
  return (
    <div className="u-grid-gap-8" role="group" aria-label="Table filters" style={controlRowStyle}>
      <form onSubmit={onSubmit} aria-label="Open a table" style={controlRowStyle}>
        <span style={inlineLabelStyle}>
          <span style={muteStyle}>Table&nbsp;</span>
          <input
            type="text"
            aria-label="Statistics Canada table number"
            placeholder="14-10-0287"
            value={input}
            aria-invalid={invalid}
            onChange={(event) => onInput(event.target.value)}
            style={{ ...inputStyle, width: 130 }}
          />
        </span>
        <button type="submit" className="btn">
          Open table
        </button>
      </form>
      {invalid ? (
        <span role="alert" style={muteStyle}>
          Enter an 8-digit table number, for example 14-10-0287.
        </span>
      ) : null}
      {truncated ? (
        <span role="note" style={muteStyle}>
          Each dimension lists its first 300 members.
        </span>
      ) : null}
      {dimensions.map((dim) => (
        <span key={dim.position} style={inlineLabelStyle}>
          <span style={muteStyle}>{dim.name}&nbsp;</span>
          <select
            aria-label={`${dim.name} member`}
            value={selections[dim.name] ?? ""}
            onChange={(event) => onSelect(dim.name, event.target.value)}
            style={selectStyle}
          >
            <option value="">{`First: ${dim.members[0]?.name ?? "—"}`}</option>
            {dim.members.map((member) => (
              <option key={member.id} value={member.name}>
                {member.name}
              </option>
            ))}
          </select>
        </span>
      ))}
    </div>
  );
}

interface FinderViewProps {
  input: string;
  onInput: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  state: string;
  error?: { message?: string } | null;
  data: FindData | undefined;
  hasQuery: boolean;
  onChart: (vector: string) => void;
}

function FinderView({
  input,
  onInput,
  onSubmit,
  state,
  error,
  data,
  hasQuery,
  onChart,
}: FinderViewProps) {
  const rows = data?.results ?? [];
  let result: ReactElement | null = null;
  if (!hasQuery) {
    result = (
      <Empty
        title="Search a table"
        body="Type a table number and a member, for example 36-10-0104 Ontario or 14-10-0287 Quebec."
        icon="⌕"
      />
    );
  } else if (state === "loading" || state === "refreshing") {
    result = <Skeleton height={80} />;
  } else if (state === "error") {
    result = <Empty title="Search failed" body={error?.message ?? "—"} icon="!" />;
  } else if (!data || data.data_state !== "ok") {
    result = (
      <Empty
        title={data?.data_state === "empty" ? "No vector matched" : "Finder unavailable"}
        body={data?.reason ?? data?.next_actions?.[0] ?? "The finder did not answer."}
        icon="!"
      />
    );
  } else {
    result = (
      <div style={tableScrollStyle}>
        <table
          className="stca-finder"
          style={tableStyle}
          aria-label="Vector finder results"
        >
          <thead>
            <tr>
              <th style={thStyle} scope="col">
                Vector
              </th>
              <th style={thStyle} scope="col">
                Series
              </th>
              <th style={thStyle} scope="col">
                Table
              </th>
              <th style={{ ...thStyle, ...thRightStyle }} scope="col">
                Chart
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td style={{ ...tdStyle, ...monoStrong }}>{row.id}</td>
                <td style={tdStyle}>
                  <span>{row.title}</span>
                  {row.coordinate ? (
                    <span style={{ ...monoMute, display: "block" }}>
                      coordinate {row.coordinate}
                    </span>
                  ) : null}
                </td>
                <td style={{ ...tdStyle, ...monoMute }}>{row.dataset ?? "—"}</td>
                <td style={{ ...tdStyle, ...tdRightStyle }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onChart(row.id)}
                    aria-label={`Chart ${row.id}`}
                  >
                    Chart
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.note ? <p style={muteStyle}>{data.note}</p> : null}
      </div>
    );
  }
  return (
    <div className="u-grid-gap-14">
      <form
        onSubmit={onSubmit}
        role="search"
        aria-label="Statistics Canada vector finder"
        style={controlRowStyle}
      >
        <span style={inlineLabelStyle}>
          <input
            type="text"
            value={input}
            onChange={(event) => onInput(event.target.value)}
            placeholder="36-10-0104 Ontario"
            aria-label="Table number and member words"
            style={inputStyle}
          />
        </span>
        <button type="submit" className="btn" disabled={input.trim().length < 3}>
          Search
        </button>
      </form>
      {result}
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
const inlineLabelStyle: CSSProperties = { display: "inline-flex", alignItems: "center" };
const selectStyle: CSSProperties = {
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "4px 6px",
  fontSize: "var(--font-size-sm)",
  maxWidth: 360,
};
const inputStyle: CSSProperties = {
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "4px 8px",
  minWidth: 260,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
};
const customChipStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
};
const clearButtonStyle: CSSProperties = { padding: "2px 6px" };
const identifierStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "6px 14px",
  fontSize: "var(--font-size-sm)",
  color: "var(--text-primary)",
};
const monoStrong: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontWeight: 600,
  fontVariantNumeric: "tabular-nums",
};
const monoMute: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
};
const muteStyle: CSSProperties = {
  color: "var(--text-mute)",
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
const thRightStyle: CSSProperties = { textAlign: "right" };
const tdStyle: CSSProperties = {
  padding: "4px 8px",
  borderBottom: "1px solid var(--border-subtle)",
  textAlign: "left",
  verticalAlign: "top",
};
const tdRightStyle: CSSProperties = {
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
};
