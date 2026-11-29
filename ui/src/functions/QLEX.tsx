/**
 * QLEX — Pricing and Risk Explorer: forty curated local endpoints.
 *
 * A searchable module tree on the left, the selected endpoint's typed parameter form and
 * assumptions, and the result with Table, Chart, JSON and CSV views. Every run goes through
 * the validated run route; the catalogue is read once from the catalogue route. Each result
 * states its assumptions, its source and its time. An invalid input is named beside its
 * field and never sent. There is no refresh button: a run happens when the user runs it.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DataGrid,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  Tabs,
  type DataGridColumn,
} from "@/design-system";
import { SurfaceView, downloadCsv } from "@/viz";
import { sidecarFetch, type SidecarError } from "@/lib/sidecar";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  buildPayload,
  csvTable,
  DASH,
  filterEndpoints,
  fmtValue,
  groupByModule,
  hasContent,
  initialValues,
  lineData,
  outputRows,
  rowColumns,
  statusNotice,
  type Catalogue,
  type CatalogueEndpoint,
  type CatalogueParam,
  type ResultError,
  type RunResult,
  type OutputRow,
} from "./QLEX-model";

const VIEW_OPTIONS = [
  { id: "table", label: "Table" },
  { id: "chart", label: "Chart" },
  { id: "json", label: "JSON" },
  { id: "csv", label: "CSV" },
] as const;
type QlexView = (typeof VIEW_OPTIONS)[number]["id"];
const VIEW_IDS: QlexView[] = VIEW_OPTIONS.map((v) => v.id);
const DEFAULT_ENDPOINT = "bs_price";

const CATALOGUE_PATH = "/api/pricing-explorer/catalogue";
const RUN_PATH = "/api/pricing-explorer/run";
const LIVE_SPOT_PATH = "/api/pricing-explorer/live-spot";
const FRED_RATE_PATH = "/api/pricing-explorer/fred-rate";
const FRED_SERIES_OPTIONS: { id: string; label: string }[] = [
  { id: "DGS3MO", label: "3-month Treasury (DGS3MO)" },
  { id: "DGS2", label: "2-year Treasury (DGS2)" },
  { id: "DGS10", label: "10-year Treasury (DGS10)" },
];
const RATE_PARAMS = ["rate", "r0"] as const;

interface LiveSpot {
  status: string;
  symbol: string;
  spot: number | null;
  source: string;
  as_of: string;
  reason: string | null;
}

interface FredRate {
  status: string;
  series: string;
  rate: number | null;
  percent: number | null;
  date: string | null;
  label: string | null;
  source: string;
  as_of: string;
  reason: string | null;
}

function errorsFrom(err: unknown): { errors: ResultError[]; message: string } {
  const sidecar = err as SidecarError | undefined;
  const detail = sidecar?.detail;
  if (detail && typeof detail === "object" && "errors" in detail) {
    const errors = (detail as { errors: unknown }).errors;
    if (Array.isArray(errors)) {
      const list = errors.filter(
        (e): e is ResultError =>
          !!e && typeof e === "object" && typeof (e as ResultError).message === "string",
      );
      if (list.length) return { errors: list, message: "The run was refused." };
    }
  }
  return {
    errors: [
      { param: "request", message: err instanceof Error ? err.message : "The run failed." },
    ],
    message: "The run failed.",
  };
}

function ParamField({
  param,
  value,
  onChange,
  error,
}: {
  param: CatalogueParam;
  value: string;
  onChange: (value: string) => void;
  error: string | undefined;
}) {
  const id = `qlex-param-${param.name}`;
  let control: ReactNode;
  if (param.kind === "choice") {
    control = (
      <select
        id={id}
        aria-label={param.label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {(param.choices ?? []).map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    );
  } else if (param.kind === "list") {
    control = (
      <textarea
        id={id}
        aria-label={param.label}
        rows={2}
        placeholder="0.01, -0.02, 0.005"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  } else {
    control = (
      <input
        id={id}
        aria-label={param.label}
        type="number"
        inputMode="decimal"
        step={param.kind === "integer" ? 1 : "any"}
        min={param.min}
        max={param.max}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <div className="u-grid-gap-14" style={{ display: "grid", gap: 4 }}>
      <label htmlFor={id} style={{ fontSize: 12, color: "var(--text-primary)" }}>
        {param.label}
        {param.unit ? (
          <span style={{ color: "var(--text-mute)" }}> ({param.unit})</span>
        ) : null}
        {param.required ? (
          <span style={{ color: "var(--text-mute)" }}> · required</span>
        ) : null}
      </label>
      {control}
      {param.description ? (
        <span style={{ fontSize: 11, color: "var(--text-mute)" }}>{param.description}</span>
      ) : null}
      {error ? (
        <span role="alert" style={{ fontSize: 12, color: "var(--negative)" }}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

function OutputsTable({ rows }: { rows: OutputRow[] }) {
  const columns: DataGridColumn<OutputRow>[] = [
    { key: "metric", header: "Metric", render: (r) => r.metric },
    {
      key: "value",
      header: "Value",
      align: "right",
      numeric: true,
      render: (r) => <span style={{ fontVariantNumeric: "tabular-nums" }}>{r.value}</span>,
    },
  ];
  return (
    <DataGrid
      columns={columns}
      rows={rows}
      rowKey={(r) => r.metric}
      density="compact"
      ariaLabel="Scalar outputs"
      empty={
        <Empty title="No scalar outputs" body="This endpoint returns a table or a curve." />
      }
    />
  );
}

function RowsTable({ rows }: { rows: Array<Record<string, unknown>> }) {
  const keys = rowColumns(rows, 12);
  const columns: DataGridColumn<Record<string, unknown>>[] = keys.map((key) => ({
    key,
    header: key,
    align: "right",
    render: (row) => (
      <span style={{ fontVariantNumeric: "tabular-nums" }}>{fmtValue(row[key])}</span>
    ),
  }));
  return (
    <DataGrid
      columns={columns}
      rows={rows}
      rowKey={(_r, i) => String(i)}
      density="compact"
      ariaLabel="Result rows"
      empty={<Empty title="No rows" body="The endpoint returned no rows." />}
    />
  );
}

function ResultView({
  result,
  view,
  endpointId,
}: {
  result: RunResult;
  view: QlexView;
  endpointId: string;
}) {
  if (view === "json") {
    return (
      <pre
        aria-label="Result JSON"
        style={{ maxHeight: 360, overflow: "auto", fontSize: 11 }}
      >
        {JSON.stringify(result, null, 2)}
      </pre>
    );
  }
  if (view === "csv") {
    const table = csvTable(result);
    const preview = [table.header, ...table.rows.slice(0, 19)]
      .map((r) => r.map((c) => (c === null || c === undefined ? "" : String(c))).join(","))
      .join("\n");
    return (
      <div className="u-grid-gap-14" style={{ display: "grid", gap: 8 }}>
        <pre
          aria-label="CSV preview"
          style={{ maxHeight: 280, overflow: "auto", fontSize: 11 }}
        >
          {preview}
        </pre>
        <div>
          <button
            type="button"
            onClick={() =>
              downloadCsv(`qlex-${endpointId}`, table.header, table.rows, {
                source: result.source,
                asOf: result.as_of,
                note: "QLEX result; assumptions are in the result JSON.",
              })
            }
          >
            Download CSV
          </button>
        </div>
      </div>
    );
  }
  if (view === "chart") {
    const data = lineData(result.series);
    if (!data) {
      return (
        <Empty
          title="No curve to chart"
          body="This endpoint returns scalars or a table. Use the Table view."
        />
      );
    }
    return (
      <SurfaceView
        data={data}
        views={["lines"]}
        defaultView="lines"
        height={300}
        source={result.source}
        asOf={result.as_of}
        exportName={`qlex-${endpointId}`}
        testId="qlex-chart"
        emptyText="No curve to chart"
      />
    );
  }
  const outs = outputRows(result.outputs);
  return (
    <div className="u-grid-gap-14" style={{ display: "grid", gap: 12 }}>
      {outs.length > 0 ? <OutputsTable rows={outs} /> : null}
      {result.rows.length > 0 ? <RowsTable rows={result.rows} /> : null}
      {outs.length === 0 && result.rows.length === 0 ? (
        <Empty
          title="No table"
          body="Open the Chart view for the curve this endpoint returns."
        />
      ) : null}
    </div>
  );
}

export function QLEXPane({ code }: FunctionPaneProps) {
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [catalogueError, setCatalogueError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [endpointId, setEndpointId] = usePersistentString(
    "qlex.endpoint",
    DEFAULT_ENDPOINT,
  );
  const [view, setView] = usePersistentOption<QlexView>("qlex.view", VIEW_IDS, "table");
  const [values, setValues] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<ResultError[]>([]);
  const [result, setResult] = useState<RunResult | null>(null);
  const [running, setRunning] = useState(false);
  const [liveSymbol, setLiveSymbol] = usePersistentString("qlex.liveSymbol", "");
  const [liveNote, setLiveNote] = useState<string | null>(null);
  const [fredSeries, setFredSeries] = usePersistentString("qlex.fredSeries", "DGS3MO");
  const [fredNote, setFredNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    sidecarFetch<Catalogue>(CATALOGUE_PATH)
      .then((c) => {
        if (!cancelled) setCatalogue(c);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setCatalogueError(err instanceof Error ? err.message : "Catalogue unavailable.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const endpoints = useMemo(() => catalogue?.endpoints ?? [], [catalogue]);
  const selected: CatalogueEndpoint | undefined =
    endpoints.find((e) => e.id === endpointId) ?? endpoints[0];

  // Reset the form whenever the selected endpoint changes; defaults come from the schema.
  const [formFor, setFormFor] = useState<string>("");
  if (selected && formFor !== selected.id) {
    setFormFor(selected.id);
    setValues(initialValues(selected));
    setFieldErrors([]);
    setResult(null);
  }

  const groups = useMemo(
    () =>
      groupByModule(
        filterEndpoints(endpoints, catalogue?.modules ?? [], query),
        catalogue?.modules ?? [],
      ),
    [endpoints, catalogue, query],
  );

  const run = async () => {
    if (!selected) return;
    const built = buildPayload(selected, values);
    if (!built.ok) {
      setFieldErrors(built.errors);
      return;
    }
    setFieldErrors([]);
    setRunning(true);
    try {
      const res = await sidecarFetch<RunResult>(RUN_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: selected.id, params: built.params }),
      });
      setResult(res);
    } catch (err) {
      const { errors } = errorsFrom(err);
      setFieldErrors(errors);
      setResult(null);
    } finally {
      setRunning(false);
    }
  };

  const fillLiveSpot = async (paramName: string) => {
    const symbol = liveSymbol.trim();
    if (!symbol) {
      setLiveNote("Type a ticker first.");
      return;
    }
    try {
      const res = await sidecarFetch<LiveSpot>(
        LIVE_SPOT_PATH + "?symbol=" + encodeURIComponent(symbol),
      );
      if (res.status === "ok" && res.spot !== null) {
        setValues((prev) => ({ ...prev, [paramName]: String(res.spot) }));
        setLiveNote(
          res.symbol +
            " spot " +
            String(res.spot) +
            " from " +
            res.source +
            ", as of " +
            res.as_of +
            ".",
        );
      } else {
        setLiveNote(res.reason ?? "No live spot is available for this symbol.");
      }
    } catch (err) {
      setLiveNote(
        err instanceof Error ? err.message : "The live spot could not be loaded.",
      );
    }
  };

  const fillFredRate = async (paramName: string) => {
    try {
      const res = await sidecarFetch<FredRate>(
        FRED_RATE_PATH + "?series=" + encodeURIComponent(fredSeries),
      );
      if (res.status === "ok" && res.rate !== null) {
        setValues((prev) => ({ ...prev, [paramName]: String(res.rate) }));
        setFredNote(
          (res.label ?? res.series) +
            " " +
            String(res.percent) +
            "% on " +
            (res.date ?? "the latest date") +
            " from " +
            res.source +
            ", as of " +
            res.as_of +
            ".",
        );
      } else {
        setFredNote(res.reason ?? "No FRED rate is available for this series.");
      }
    } catch (err) {
      setFredNote(
        err instanceof Error ? err.message : "The FRED rate could not be loaded.",
      );
    }
  };

  const errorFor = (name: string) => fieldErrors.find((e) => e.param === name)?.message;
  const generalErrors = fieldErrors.filter(
    (e) => !selected || !selected.params.some((p) => p.name === e.param),
  );
  const notice = result ? statusNotice(result.status) : null;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Pricing and risk explorer"
          subtitle="Forty curated endpoints · typed parameters · computed locally"
          trailing={
            <Pill tone="muted" variant="soft" withDot={false}>
              {catalogue ? `${catalogue.count} endpoints` : "loading"}
            </Pill>
          }
        />
        <PaneBody>
          {catalogueError ? (
            <Empty title="Catalogue unavailable" body={catalogueError} />
          ) : !catalogue ? (
            <Skeleton height={320} />
          ) : (
            <div
              className="u-grid-gap-14"
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(200px, 260px) minmax(0, 1fr)",
                gap: 16,
                alignItems: "start",
              }}
            >
              <nav
                aria-label="Endpoint tree"
                style={{ display: "grid", gap: 8, minWidth: 0 }}
              >
                <input
                  type="search"
                  aria-label="Search endpoints"
                  placeholder="Search endpoints"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {groups.length === 0 ? (
                  <Empty title="No endpoints" body="Nothing matches the search." />
                ) : (
                  groups.map((g) => (
                    <div key={g.id} style={{ display: "grid", gap: 4 }}>
                      <div
                        style={{
                          fontSize: 11,
                          color: "var(--text-mute)",
                          textTransform: "uppercase",
                        }}
                      >
                        {g.title} ({g.endpoints.length})
                      </div>
                      {g.endpoints.map((e) => (
                        <button
                          key={e.id}
                          type="button"
                          aria-pressed={selected?.id === e.id}
                          onClick={() => setEndpointId(e.id)}
                          style={{ textAlign: "left" }}
                        >
                          {e.title}
                        </button>
                      ))}
                    </div>
                  ))
                )}
              </nav>
              {selected ? (
                <section
                  aria-label="Endpoint"
                  style={{ display: "grid", gap: 14, minWidth: 0 }}
                >
                  <div>
                    <div style={{ fontSize: 15, color: "var(--text-primary)" }}>
                      {selected.title}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-mute)" }}>
                      {selected.description}
                    </div>
                  </div>
                  <form
                    aria-label="Parameters"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run();
                    }}
                    style={{
                      display: "grid",
                      gap: 12,
                      gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))",
                    }}
                  >
                    {selected.params.some((p) => p.name === "spot") ? (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 8,
                          alignItems: "end",
                          gridColumn: "1 / -1",
                        }}
                      >
                        <label
                          style={{
                            display: "grid",
                            gap: 2,
                            fontSize: 11,
                            color: "var(--text-mute)",
                          }}
                        >
                          Ticker for live spot
                          <input
                            aria-label="Ticker for live spot"
                            placeholder="AAPL"
                            value={liveSymbol}
                            onChange={(e) => setLiveSymbol(e.target.value)}
                            style={{ minWidth: 110 }}
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => void fillLiveSpot("spot")}
                        >
                          Fill spot from live chain
                        </button>
                        {liveNote ? (
                          <span style={{ fontSize: 11, color: "var(--text-mute)" }}>
                            {liveNote}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {selected.params.some((p) => p.name === "forward") ? (
                      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)", gridColumn: "1 / -1" }}>
                        A forward is not the spot: enter it from your curve or forward quote. The live
                        chain fill is offered for spot inputs only.
                      </p>
                    ) : null}
                    {selected.params.some((p) => (RATE_PARAMS as readonly string[]).includes(p.name)) ? (
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          gap: 8,
                          alignItems: "end",
                          gridColumn: "1 / -1",
                        }}
                      >
                        <label
                          style={{
                            display: "grid",
                            gap: 2,
                            fontSize: 11,
                            color: "var(--text-mute)",
                          }}
                        >
                          FRED Treasury series
                          <select
                            aria-label="FRED Treasury series"
                            value={fredSeries}
                            onChange={(e) => setFredSeries(e.target.value)}
                          >
                            {FRED_SERIES_OPTIONS.map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            void fillFredRate(
                              selected.params.some((p) => p.name === "rate") ? "rate" : "r0",
                            )
                          }
                        >
                          Fill rate from FRED
                        </button>
                        {fredNote ? (
                          <span style={{ fontSize: 11, color: "var(--text-mute)" }}>
                            {fredNote}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {selected.params.map((p) => (
                      <ParamField
                        key={p.name}
                        param={p}
                        value={values[p.name] ?? ""}
                        onChange={(v) => setValues((prev) => ({ ...prev, [p.name]: v }))}
                        error={errorFor(p.name)}
                      />
                    ))}
                    <div>
                      <button type="submit" disabled={running}>
                        {running ? "Running" : "Run"}
                      </button>
                    </div>
                  </form>
                  {generalErrors.length > 0 ? (
                    <div role="alert" style={{ fontSize: 12, color: "var(--negative)" }}>
                      {generalErrors.map((e) => (
                        <div key={`${e.param}-${e.message}`}>{e.message}</div>
                      ))}
                    </div>
                  ) : null}
                  <details>
                    <summary
                      style={{ cursor: "pointer", fontSize: 12, color: "var(--text-mute)" }}
                    >
                      Assumptions and source
                    </summary>
                    <ul style={{ fontSize: 12, color: "var(--text-mute)" }}>
                      {selected.assumptions.map((a) => (
                        <li key={a}>{a}</li>
                      ))}
                    </ul>
                    <div style={{ fontSize: 11, color: "var(--text-mute)" }}>
                      Source: {selected.source}
                    </div>
                  </details>
                  {notice ? (
                    <div role="status" style={{ fontSize: 12, color: "var(--warn)" }}>
                      <strong>{notice}.</strong>
                    </div>
                  ) : null}
                  {result && hasContent(result) ? (
                    <div className="u-grid-gap-14" style={{ display: "grid", gap: 10 }}>
                      <Tabs
                        variant="segmented"
                        ariaLabel="Result views"
                        items={VIEW_OPTIONS.map((v) => ({ id: v.id, label: v.label }))}
                        active={view}
                        onChange={(id) => setView(id as QlexView)}
                      />
                      <ResultView result={result} view={view} endpointId={selected.id} />
                      {result.warnings.length > 0 ? (
                        <ul style={{ fontSize: 12, color: "var(--warn)" }}>
                          {result.warnings.map((w) => (
                            <li key={w}>{w}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : result ? (
                    <Empty
                      title="No output"
                      body="The run returned no values for these inputs."
                    />
                  ) : null}
                </section>
              ) : (
                <Empty title="Pick an endpoint" body="Choose an endpoint from the tree." />
              )}
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <span style={{ fontSize: 11, color: "var(--text-mute)" }}>
            {result?.as_of
              ? `Computed ${result.as_of}`
              : `Source: local computation ${DASH} live links fetch only when used`}
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default QLEXPane;
