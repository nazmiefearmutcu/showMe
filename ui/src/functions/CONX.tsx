/**
 * CONX — Data Connectors pane.
 *
 * Five views over one backend function:
 *  - Catalogue: every adapter with its key requirement, status, rate limit and last
 *    successful call; search and category filters; per-connector Test, an On switch
 *    (switched-off connectors are not called) and Clone (copies a free probe under a new id).
 *  - Run: one documented endpoint with typed parameters, a rows preview and CSV export.
 *  - Mapping: a five-step wizard from a pasted JSON or CSV sample to a saved dataset.
 *  - Environment: interpreter and package versions, read only.
 *  - Data hub: live stream-hub channels on the function's live cadence (the live policy
 *    sets it; a pane-level interval would be clamped to 10 s by useFunction).
 *
 * Honesty: a connector is "Ready" only after a call succeeded in this session. A
 * missing key or a down provider is named as such. Gaps are dashes, never zero.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  Tabs,
} from "@/design-system";
import { downloadCsv } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { isText, oneOf, usePaneState } from "@/lib/workspace";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";
import {
  canClone,
  categoriesOf,
  categoryLabel,
  csvTable,
  defaultParamsText,
  draftsFromFields,
  filterChannels,
  filterConnectors,
  fmtCell,
  formatAgeMs,
  isSwitchedOn,
  canTest,
  keyLabel,
  mappingFromDrafts,
  parseParams,
  reasonLine,
  rowStatusWord,
  statusWord,
  dataModeLabel,
  sourceKeyWord,
  type SourceRow,
  type SourcesPayload,
  type CatalogPayload,
  type ConnectorActionPayload,
  type ConnectorRow,
  type ConnectorTestPayload,
  type DatasetMeta,
  type EnvPayload,
  type FeedPayload,
  type HubChannel,
  type HubPayload,
  type InspectPayload,
  type MapPayload,
  type MappingDraft,
  type MappingType,
  type RunPayload,
} from "./CONX-model";

type TabId = "catalogue" | "sources" | "run" | "mapping" | "environment" | "hub";

const TABS: { id: TabId; label: string }[] = [
  { id: "catalogue", label: "Catalogue" },
  { id: "sources", label: "Sources" },
  { id: "run", label: "Run" },
  { id: "mapping", label: "Mapping" },
  { id: "environment", label: "Environment" },
  { id: "hub", label: "Data hub" },
];

const STATUS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "ready", label: "Ready" },
  { value: "not_observed", label: "Not called" },
  { value: "no_key", label: "Key missing" },
  { value: "not_configured", label: "Not configured" },
  { value: "driver_missing", label: "Driver missing" },
  { value: "error", label: "Failed" },
  { value: "disabled", label: "Switched off" },
] as const;
type StatusFilter = (typeof STATUS_OPTIONS)[number]["value"];
const isStatusFilter = oneOf(STATUS_OPTIONS.map((option) => option.value));

const TYPE_OPTIONS: MappingType[] = ["text", "number", "date", "bool"];

const sourceLine = (asOf?: string | null, source?: string | null) =>
  [
    source ? `Source: ${source}` : null,
    asOf ? `as of ${new Date(asOf).toLocaleString()}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

function payloadOf<T>(data: unknown): T {
  return (data && typeof data === "object" ? data : {}) as T;
}

export function CONXPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = useState<TabId>("catalogue");

  /* ---- catalogue -------------------------------------------------------- */
  // The catalogue re-imports the adapter modules, so it refreshes on a slow cadence.
  const catalogQ = useFunction<CatalogPayload>({
    code,
    params: { action: "catalogue" },
    autoRefreshMs: 30_000,
  });
  const catalog = useMemo(
    () => payloadOf<CatalogPayload>(catalogQ.data?.data),
    [catalogQ.data],
  );
  const connectors = useMemo<ConnectorRow[]>(() => catalog.rows ?? [], [catalog.rows]);
  const categoryOptions = useMemo(() => categoriesOf(connectors), [connectors]);
  const [query, setQuery] = usePaneState<string>("query", "", isText);
  const [storedCategory, setCategory] = usePaneState<string>("category", "all", isText);
  // A category remembered from an earlier catalogue may be gone; fall back to all
  // so the select and the list agree.
  const category =
    storedCategory === "all" || categoryOptions.includes(storedCategory) ? storedCategory : "all";
  const [statusFilter, setStatusFilter] = usePaneState<StatusFilter>("status", "all", isStatusFilter);
  const visible = useMemo(
    () =>
      filterConnectors(connectors, {
        query,
        category: category === "all" ? null : category,
        status: statusFilter === "all" ? null : statusFilter,
      }),
    [connectors, query, category, statusFilter],
  );

  const [testId, setTestId] = useState<string | null>(null);
  const testQ = useFunction<ConnectorTestPayload>({
    code,
    params: { action: "test", connector_id: testId ?? "" },
    enabled: testId != null,
    autoRefreshMs: false,
  });
  const testResult = useMemo(
    () => (testId != null ? payloadOf<ConnectorTestPayload>(testQ.data?.data) : null),
    [testId, testQ.data],
  );
  const requestTest = (id: string) => {
    if (testId === id) testQ.refetch();
    else setTestId(id);
  };

  /* ---- switch and clone ------------------------------------------------- */
  // A switch is a backend write; the catalogue is read again after it succeeds so the row
  // shows the stored state, not the one the click asked for.
  const [switchReq, setSwitchReq] = useState<{ connector_id: string; enabled: boolean } | null>(
    null,
  );
  const switchQ = useFunction<ConnectorActionPayload>({
    code,
    params: switchReq ? { action: "set_enabled", ...switchReq } : { action: "set_enabled" },
    enabled: switchReq != null,
    autoRefreshMs: false,
  });
  const switchResult = useMemo(
    () =>
      switchReq != null ? payloadOf<ConnectorActionPayload>(switchQ.data?.data) : null,
    [switchReq, switchQ.data],
  );
  const requestSwitch = (id: string, enabled: boolean) => {
    const next = { connector_id: id, enabled };
    if (switchReq && JSON.stringify(switchReq) === JSON.stringify(next)) switchQ.refetch();
    else setSwitchReq(next);
  };

  // Each clone is a new copy, so every click carries a sequence number and never refetches.
  const [cloneReq, setCloneReq] = useState<{ connector_id: string; seq: number } | null>(null);
  const cloneQ = useFunction<ConnectorActionPayload>({
    code,
    params: cloneReq
      ? { action: "clone", connector_id: cloneReq.connector_id, seq: cloneReq.seq }
      : { action: "clone" },
    enabled: cloneReq != null,
    autoRefreshMs: false,
  });
  const cloneResult = useMemo(
    () => (cloneReq != null ? payloadOf<ConnectorActionPayload>(cloneQ.data?.data) : null),
    [cloneReq, cloneQ.data],
  );
  const requestClone = (id: string) =>
    setCloneReq((prev) => ({ connector_id: id, seq: (prev?.seq ?? 0) + 1 }));

  const reloadCatalog = catalogQ.refetch;
  useEffect(() => {
    if (switchResult?.status === "ok" || cloneResult?.status === "ok") reloadCatalog();
  }, [switchResult, cloneResult, reloadCatalog]);
  const actionLine = (
    payload: ConnectorActionPayload | null,
    done: (p: ConnectorActionPayload) => string,
  ): string | null => {
    if (!payload || !payload.status) return null;
    return payload.status === "ok" ? done(payload) : reasonLine(payload) || statusWord(payload.status).label;
  };
  const switchMessage = actionLine(switchResult, (p) =>
    p.enabled === false
      ? `${p.name ?? p.connector_id} is switched off. Its tests and runs are paused.`
      : `${p.name ?? p.connector_id} is switched on.`,
  );
  const cloneMessage = actionLine(
    cloneResult,
    (p) => `Cloned as ${p.connector_id}. It is listed under custom; test it from its row.`,
  );

  // A feed from a URL or a local file, loaded into the sample box for the mapping wizard.
  const [feedSource, setFeedSource] = useState("");
  const [feedReq, setFeedReq] = useState<{ source: string; seq: number } | null>(null);
  const feedQ = useFunction<FeedPayload>({
    code,
    params: feedReq
      ? { action: "feed_fetch", source: feedReq.source, seq: feedReq.seq }
      : { action: "feed_fetch" },
    enabled: feedReq != null,
    autoRefreshMs: false,
  });
  const feedResult = useMemo(
    () => (feedReq != null ? payloadOf<FeedPayload>(feedQ.data?.data) : null),
    [feedReq, feedQ.data],
  );
  const loadFeed = () => {
    const source = feedSource.trim();
    if (!source) return;
    setFeedReq((prev) => ({ source, seq: (prev?.seq ?? 0) + 1 }));
  };

  /* ---- run -------------------------------------------------------------- */
  const [runConnector, setRunConnector] = useState<string>("");
  const [runEndpoint, setRunEndpoint] = useState<string>("");
  const [paramsText, setParamsText] = useState<string>("{}");
  const [paramsError, setParamsError] = useState<string | null>(null);
  const [runReq, setRunReq] = useState<{
    connector_id: string;
    endpoint: string;
    params: Record<string, unknown>;
  } | null>(null);
  const runQ = useFunction<RunPayload>({
    code,
    params: runReq ? { action: "run", ...runReq } : { action: "run" },
    enabled: runReq != null,
    autoRefreshMs: false,
  });
  const runResult = useMemo(
    () => (runReq != null ? payloadOf<RunPayload>(runQ.data?.data) : null),
    [runReq, runQ.data],
  );
  const probeConnectors = useMemo(() => connectors.filter((c) => c.probe), [connectors]);
  const runConn = probeConnectors.find((c) => c.id === runConnector) ?? null;
  const runEndpointDef =
    runConn?.endpoints.find((e) => e.id === runEndpoint) ?? runConn?.endpoints[0];

  const chooseRunConnector = (id: string) => {
    const conn = probeConnectors.find((c) => c.id === id);
    setRunConnector(id);
    setRunEndpoint(conn?.endpoints[0]?.id ?? "");
    setParamsText(defaultParamsText(conn?.endpoints[0]));
    setParamsError(null);
  };
  const submitRun = () => {
    if (!runConn || !runEndpointDef) return;
    const parsed = parseParams(paramsText);
    if (!parsed.ok) {
      setParamsError(parsed.error);
      return;
    }
    setParamsError(null);
    const next = {
      connector_id: runConn.id,
      endpoint: runEndpointDef.id,
      params: parsed.value,
    };
    if (runReq && JSON.stringify(runReq) === JSON.stringify(next)) runQ.refetch();
    else setRunReq(next);
  };
  const exportRun = () => {
    if (!runResult?.rows || !runResult.columns?.length) return;
    const { header, body } = csvTable(runResult.columns, runResult.rows);
    // The run keeps only the first rows for the preview; the file says so when it is partial.
    const partial = runResult.rows_truncated
      ? `preview only: the first ${runResult.rows.length} of ${runResult.count ?? "more"} rows`
      : null;
    downloadCsv(`conx-${runReq?.connector_id.replace("/", "-") ?? "run"}`, header, body, {
      source: runResult.source ?? null,
      asOf: runResult.as_of ?? null,
      note: partial,
    });
  };

  /* ---- mapping wizard -------------------------------------------------- */
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  const [sample, setSample] = useState("");
  const [sampleApplied, setSampleApplied] = useState<string | null>(null);
  const [rowsPath, setRowsPath] = useState("");
  const [drafts, setDrafts] = useState<MappingDraft[]>([]);
  const [datasetName, setDatasetName] = useState("");
  const [savedMeta, setSavedMeta] = useState<DatasetMeta | null>(null);

  const inspectQ = useFunction<InspectPayload>({
    code,
    params: { action: "inspect", payload_text: sampleApplied ?? "" },
    enabled: step >= 2 && sampleApplied != null,
    autoRefreshMs: false,
  });
  const inspect = payloadOf<InspectPayload>(inspectQ.data?.data);

  const fieldsQ = useFunction<MapPayload>({
    code,
    params: {
      action: "map_preview",
      payload_text: sampleApplied ?? "",
      rows_path: rowsPath,
    },
    enabled: step === 3 && sampleApplied != null,
    autoRefreshMs: false,
  });
  const fieldsPayload = useMemo(
    () => payloadOf<MapPayload>(fieldsQ.data?.data),
    [fieldsQ.data],
  );

  useEffect(() => {
    if (step === 3 && fieldsPayload.status === "needs_mapping" && fieldsPayload.fields) {
      setDrafts(draftsFromFields(fieldsPayload.fields));
    }
  }, [step, fieldsPayload]);

  const mapping = useMemo(() => mappingFromDrafts(drafts), [drafts]);
  const previewQ = useFunction<MapPayload>({
    code,
    params: {
      action: "map_preview",
      payload_text: sampleApplied ?? "",
      rows_path: rowsPath,
      mapping: mapping.ok ? mapping.value : [],
    },
    enabled: step === 4 && sampleApplied != null && mapping.ok,
    autoRefreshMs: false,
  });
  const preview = payloadOf<MapPayload>(previewQ.data?.data);

  const [saveReq, setSaveReq] = useState<Record<string, unknown> | null>(null);
  const saveQ = useFunction<{
    status?: string;
    reason?: string | null;
    dataset?: DatasetMeta;
  }>({
    code,
    params: saveReq ? { action: "save_dataset", ...saveReq } : { action: "save_dataset" },
    enabled: saveReq != null,
    autoRefreshMs: false,
  });
  const saveResult = useMemo(
    () =>
      saveReq != null
        ? payloadOf<{ status?: string; reason?: string | null; dataset?: DatasetMeta }>(
            saveQ.data?.data,
          )
        : null,
    [saveReq, saveQ.data],
  );
  const datasetsQ = useFunction<{ datasets?: DatasetMeta[] }>({
    code,
    params: { action: "list_datasets" },
    enabled: tab === "mapping" && step === 5,
    autoRefreshMs: false,
  });
  const datasets =
    payloadOf<{ datasets?: DatasetMeta[] }>(datasetsQ.data?.data).datasets ?? [];
  const reloadDatasets = datasetsQ.refetch;
  useEffect(() => {
    if (saveResult?.status === "saved" && saveResult.dataset) {
      setSavedMeta(saveResult.dataset);
      // The list was read before this save; read it again so the new dataset is listed.
      reloadDatasets();
    }
  }, [saveResult, reloadDatasets]);

  const applySample = () => {
    if (!sample.trim()) return;
    setSampleApplied(sample);
    setRowsPath("");
    setDrafts([]);
    setSavedMeta(null);
    setSaveReq(null);
    setStep(2);
  };
  const goToFields = () => {
    setDrafts([]);
    setStep(3);
  };
  const toggleDraft = (path: string, patch: Partial<MappingDraft>) =>
    setDrafts((prev) => prev.map((d) => (d.path === path ? { ...d, ...patch } : d)));
  const saveDataset = () => {
    if (!mapping.ok) return;
    setSaveReq({
      payload_text: sampleApplied ?? "",
      rows_path: rowsPath,
      mapping: mapping.value,
      dataset_name: datasetName,
      source_kind: "pasted_sample",
    });
  };

  /* ---- sources (provider AdapterRegistry) ----------------------------- */
  // The registry lists each adapter with its own data mode. It is read on the catalogue cadence.
  const sourcesQ = useFunction<SourcesPayload>({
    code,
    params: { action: "sources" },
    enabled: tab === "sources",
    autoRefreshMs: 30_000,
  });
  const sourcesPayload = useMemo(
    () => payloadOf<SourcesPayload>(sourcesQ.data?.data),
    [sourcesQ.data],
  );
  const sourceRows = useMemo<SourceRow[]>(() => sourcesPayload.sources ?? [], [sourcesPayload.sources]);
  const sourceCols: DataGridColumn<SourceRow>[] = [
    {
      key: "name",
      header: "Source",
      render: (r) => <strong>{r.name}</strong>,
      sortValue: (r) => r.name,
    },
    {
      key: "mode",
      header: "Data mode",
      render: (r) => dataModeLabel(r.data_mode),
      sortValue: (r) => dataModeLabel(r.data_mode),
    },
    {
      key: "key",
      header: "Key",
      render: (r) => {
        const k = sourceKeyWord(r);
        return <Pill tone={k.tone}>{k.label}</Pill>;
      },
      sortValue: (r) => sourceKeyWord(r).label,
    },
    {
      key: "status",
      header: "Status",
      render: (r) => {
        const s = statusWord(r.status);
        return <Pill tone={s.tone}>{s.label}</Pill>;
      },
      sortValue: (r) => statusWord(r.status).label,
    },
    {
      key: "rate",
      header: "Rate limit",
      align: "right",
      numeric: true,
      render: (r) => r.rate_limit ?? "—",
      sortValue: (r) => r.rate_limit ?? "",
    },
    {
      key: "last",
      header: "Last success",
      render: (r) => (r.last_success_at ? new Date(r.last_success_at).toLocaleString() : "—"),
      sortValue: (r) => r.last_success_at ?? "",
    },
    {
      key: "on",
      header: "Enabled",
      render: (r) =>
        r.enabled === false ? (
          <Pill tone="muted">Switched off</Pill>
        ) : (
          <span className="u-text-mute">On</span>
        ),
      sortValue: (r) => (r.enabled === false ? 0 : 1),
    },
  ];

  /* ---- environment and hub --------------------------------------------- */
  const envQ = useFunction<EnvPayload>({
    code,
    params: { action: "python_env" },
    enabled: tab === "environment",
    autoRefreshMs: false,
  });
  const envPayload = payloadOf<EnvPayload>(envQ.data?.data).env;

  // No pane-level interval: useFunction clamps one to 10 s. The hub follows the live policy.
  const hubQ = useFunction<HubPayload>({
    code,
    params: { action: "stream_topics" },
    enabled: tab === "hub",
  });
  const hub = payloadOf<HubPayload>(hubQ.data?.data);
  const [hubFilter, setHubFilter] = useState("");
  const channels = useMemo(
    () => filterChannels(hub.channels ?? [], hubFilter),
    [hub.channels, hubFilter],
  );

  /* ---- columns ---------------------------------------------------------- */
  const catalogCols: DataGridColumn<ConnectorRow>[] = [
    {
      key: "name",
      header: "Connector",
      render: (r) =>
        r.origin === "declared" ? (
          <span title={r.doc ?? undefined}>
            <strong>{r.label ?? r.name}</strong>
            {r.driver ? (
              <span className="u-text-mute">
                {" "}
                · driver {r.driver}
                {r.driver_installed === false ? " (not installed)" : ""}
              </span>
            ) : null}
          </span>
        ) : (
          <strong>{r.name}</strong>
        ),
      sortValue: (r) => r.label ?? r.name,
    },
    {
      key: "category",
      header: "Category",
      render: (r) => categoryLabel(r.category),
      sortValue: (r) => categoryLabel(r.category),
    },
    {
      key: "key",
      header: "Key",
      render: (r) => keyLabel(r),
      sortValue: (r) => keyLabel(r),
    },
    {
      key: "status",
      header: "Status",
      render: (r) => {
        const s = rowStatusWord(r);
        return <Pill tone={s.tone}>{s.label}</Pill>;
      },
      sortValue: (r) => rowStatusWord(r).label,
    },
    {
      key: "enabled",
      header: "On",
      render: (r) => {
        const on = isSwitchedOn(r);
        return (
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={`${r.name} switched ${on ? "on" : "off"}`}
            className="btn"
            onClick={() => requestSwitch(r.id, !on)}
          >
            {on ? "On" : "Off"}
          </button>
        );
      },
      sortValue: (r) => (isSwitchedOn(r) ? 1 : 0),
    },
    {
      key: "rate",
      header: "Rate limit",
      align: "right",
      numeric: true,
      render: (r) => r.rate_limit ?? "—",
      sortValue: (r) => r.rate_limit ?? "",
    },
    {
      key: "last",
      header: "Last success",
      render: (r) =>
        r.last_success_at ? new Date(r.last_success_at).toLocaleString() : "—",
      sortValue: (r) => r.last_success_at ?? "",
    },
    {
      key: "test",
      header: "",
      render: (r) =>
        canTest(r) ? (
          <button
            type="button"
            className="btn"
            onClick={() => requestTest(r.id)}
            aria-label={`Test ${r.name}`}
            title={
              r.probe
                ? "Call the free probe for this connector"
                : "Check the variable and driver this connector needs; it calls the service only when it has an adapter"
            }
          >
            Test
          </button>
        ) : (
          <span
            className="u-text-mute"
            title="No free probe is defined for this connector yet."
          >
            No probe
          </span>
        ),
    },
    {
      key: "clone",
      header: "",
      render: (r) =>
        canClone(r) ? (
          <button
            type="button"
            className="btn"
            onClick={() => requestClone(r.id)}
            aria-label={`Clone ${r.name}`}
            title="Copy this connector's free probe under a new custom id"
          >
            Clone
          </button>
        ) : null,
    },
  ];

  const resultCols = useMemo<DataGridColumn<Record<string, unknown>>[]>(() => {
    const cols = runResult?.columns ?? [];
    const first = (runResult?.rows ?? []).find((r) => r) ?? {};
    return cols.map((c) => ({
      key: c,
      header: c,
      numeric: typeof first[c] === "number",
      align: typeof first[c] === "number" ? "right" : "left",
      render: (r) => fmtCell(r[c]),
      sortValue: (r) => r[c],
    }));
  }, [runResult]);

  const hubCols: DataGridColumn<HubChannel>[] = [
    { key: "topic", header: "Topic", render: (r) => r.topic, sortValue: (r) => r.topic },
    {
      key: "subscribers",
      header: "Subs",
      numeric: true,
      align: "right",
      render: (r) => fmtCell(r.subscribers),
      sortValue: (r) => r.subscribers ?? -1,
    },
    {
      key: "source",
      header: "Source",
      render: (r) => r.source ?? "—",
      sortValue: (r) => r.source ?? "",
    },
    {
      key: "status",
      header: "State",
      render: (r) => {
        const s = statusWord(r.status);
        return <Pill tone={s.tone}>{s.label}</Pill>;
      },
      sortValue: (r) => r.status ?? "",
    },
    {
      key: "age",
      header: "Last tick age",
      numeric: true,
      align: "right",
      render: (r) => formatAgeMs(r.last_tick_age_ms),
      sortValue: (r) => r.last_tick_age_ms ?? -1,
    },
    {
      key: "errors",
      header: "Errors",
      numeric: true,
      align: "right",
      render: (r) => fmtCell(r.errors),
      sortValue: (r) => r.errors ?? -1,
    },
    {
      key: "last_error",
      header: "Last error",
      render: (r) => r.last_error ?? "—",
      sortValue: (r) => r.last_error ?? "",
    },
  ];

  const envCols: DataGridColumn<{
    name: string;
    version: string | null;
    status: string;
  }>[] = [
    { key: "name", header: "Package", render: (r) => r.name, sortValue: (r) => r.name },
    {
      key: "version",
      header: "Version",
      numeric: true,
      align: "right",
      render: (r) => r.version ?? "—",
      sortValue: (r) => r.version ?? "",
    },
    {
      key: "status",
      header: "State",
      render: (r) => (
        <Pill tone={r.status === "installed" ? "positive" : "muted"}>
          {r.status === "installed" ? "Installed" : "Not installed"}
        </Pill>
      ),
      sortValue: (r) => r.status,
    },
  ];

  const counts = catalog.counts ?? {};
  const ready = counts.ready ?? 0;
  const total = counts.total ?? connectors.length;

  /* ---- render ----------------------------------------------------------- */
  let body: ReactNode;
  if (tab === "catalogue") {
    body =
      catalogQ.state === "loading" || catalogQ.state === "idle" ? (
        <Skeleton height={240} />
      ) : catalogQ.state === "error" ? (
        <Empty
          title="Catalogue unavailable"
          body={catalogQ.error?.message ?? "The connector catalogue did not load."}
          icon="!"
        />
      ) : (
        <div>
          <div style={rowStyle}>
            <StatCard label="Connectors" value={String(total)} />
            <StatCard label="Ready" value={String(ready)} />
            <StatCard label="Key missing" value={String(counts.no_key ?? 0)} />
            <StatCard label="Failed" value={String(counts.error ?? 0)} />
          </div>
          <div style={rowStyle}>
            <input
              aria-label="Search connectors"
              placeholder="Search name, category, data kind"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ minWidth: 240 }}
            />
            <label style={fieldStyle}>
              <span>Category</span>
              <select
                aria-label="Category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                <option value="all">All categories</option>
                {categoryOptions.map((c) => (
                  <option key={c} value={c}>
                    {categoryLabel(c)}
                  </option>
                ))}
              </select>
            </label>
            <SegmentedControl
              label="Status"
              value={statusFilter}
              options={STATUS_OPTIONS}
              onChange={(v) => setStatusFilter(v as StatusFilter)}
            />
          </div>
          {testResult && testId ? (
            <div
              role="status"
              style={{
                ...rowStyle,
                borderLeft: "2px solid var(--border-subtle)",
                paddingLeft: 8,
              }}
            >
              <Pill tone={statusWord(testResult.status).tone}>
                {statusWord(testResult.status).label}
              </Pill>
              <span>
                Test {testResult.name ?? testId}: {reasonLine(testResult) || "No detail."}
                {testResult.latency_ms != null ? ` · ${testResult.latency_ms} ms` : ""}
              </span>
            </div>
          ) : null}
          {switchMessage || cloneMessage ? (
            <div role="status" style={{ ...rowStyle, paddingLeft: 8 }}>
              {switchMessage ? <span>{switchMessage}</span> : null}
              {cloneMessage ? <span>{cloneMessage}</span> : null}
            </div>
          ) : null}
          <DataGrid
            ariaLabel="Data connectors"
            columns={catalogCols}
            rows={visible}
            rowKey={(r) => r.id}
            density="compact"
            defaultSortKey="name"
            empty={
              <Empty
                title="No connector matches"
                body="Clear the search or the filters."
                icon="∅"
              />
            }
          />
          <p className="u-text-mute" style={noteStyle}>
            A connector is Ready only after a call succeeded in this session. Keys are read
            from the environment or the Preferences vault and are never shown.
          </p>
          {(catalog.import_errors ?? []).length > 0 ? (
            <p role="note" className="u-text-warn" style={noteStyle}>
              {catalog.import_errors?.length} adapter module(s) did not load:{" "}
              {catalog.import_errors?.map((e) => e.module).join(", ")}
            </p>
          ) : null}
        </div>
      );
  } else if (tab === "sources") {
    body =
      sourcesQ.state === "loading" || sourcesQ.state === "idle" ? (
        <Skeleton height={240} />
      ) : sourcesQ.state === "error" ? (
        <Empty
          title="Sources unavailable"
          body={sourcesQ.error?.message ?? "The provider registry did not load."}
          icon="!"
        />
      ) : (
        <div>
          <div style={rowStyle}>
            <StatCard label="Sources" value={String(sourcesPayload.counts?.total ?? sourceRows.length)} />
            <StatCard label="Keyless" value={String(sourcesPayload.counts?.keyless ?? 0)} />
            <StatCard label="Keyed" value={String(sourcesPayload.counts?.keyed ?? 0)} />
            <StatCard label="Ready" value={String(sourcesPayload.counts?.ready ?? 0)} />
          </div>
          <DataGrid
            ariaLabel="Provider sources"
            columns={sourceCols}
            rows={sourceRows}
            rowKey={(r) => r.name}
            density="compact"
            defaultSortKey="name"
            empty={
              <Empty
                title="No provider registered"
                body="This build registers no provider adapters."
                icon="∅"
              />
            }
          />
          <p className="u-text-mute" style={noteStyle}>
            Each source reports its own data mode. A source is Ready only after a call succeeded in
            this session. A keyed source with no key is never called. To switch a connector off or
            clone one that has a free probe, use the Catalogue tab.
          </p>
        </div>
      );
  } else if (tab === "run") {
    body = (
      <div>
        <div style={rowStyle}>
          <label style={fieldStyle}>
            <span>Connector</span>
            <select
              aria-label="Connector"
              value={runConnector}
              onChange={(e) => chooseRunConnector(e.target.value)}
            >
              <option value="">Choose a connector</option>
              {probeConnectors.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({categoryLabel(c.category)})
                </option>
              ))}
            </select>
          </label>
          <label style={fieldStyle}>
            <span>Endpoint</span>
            <select
              aria-label="Endpoint"
              value={runEndpointDef?.id ?? ""}
              disabled={!runConn}
              onChange={(e) => {
                setRunEndpoint(e.target.value);
                const ep = runConn?.endpoints.find((x) => x.id === e.target.value);
                setParamsText(defaultParamsText(ep));
              }}
            >
              {(runConn?.endpoints ?? []).map((e) => (
                <option key={e.id} value={e.id}>
                  {e.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {runEndpointDef ? (
          <p className="u-text-mute" style={noteStyle}>
            {runEndpointDef.doc}
          </p>
        ) : null}
        <label style={fieldStyle}>
          <span>Parameters (JSON object)</span>
          <textarea
            aria-label="Parameters"
            value={paramsText}
            onChange={(e) => setParamsText(e.target.value)}
            rows={4}
            spellCheck={false}
            style={{ fontFamily: "var(--font-mono, monospace)", width: "100%" }}
          />
        </label>
        {paramsError ? (
          <p role="alert" className="u-text-warn" style={noteStyle}>
            {paramsError}
          </p>
        ) : null}
        <div style={rowStyle}>
          <button type="button" className="btn" onClick={submitRun} disabled={!runConn}>
            Run endpoint
          </button>
          <button
            type="button"
            className="btn"
            onClick={exportRun}
            disabled={!runResult?.rows?.length}
          >
            Export CSV
          </button>
          {runReq ? (
            <LoadStatePill state={runQ.state} status={runResult?.status ?? null} />
          ) : null}
        </div>
        {runReq == null ? (
          <Empty
            title="Choose an endpoint"
            body="Pick a connector and one of its documented endpoints, then run it."
            icon="◇"
          />
        ) : runQ.state === "loading" || runQ.state === "idle" ? (
          <Skeleton height={200} />
        ) : runResult && runResult.status === "ok" ? (
          <div>
            <p className="u-text-mute" style={noteStyle}>
              {runResult.count ?? 0} row(s) returned
              {runResult.rows_truncated
                ? `; showing the first ${runResult.rows?.length ?? 0}`
                : ""}
              {runResult.latency_ms != null ? ` · ${runResult.latency_ms} ms` : ""} ·{" "}
              {sourceLine(runResult.as_of, runResult.source)}
            </p>
            <DataGrid
              ariaLabel="Endpoint result"
              columns={resultCols}
              rows={runResult.rows ?? []}
              density="compact"
              empty={
                <Empty
                  title="No rows"
                  body="The endpoint answered with an empty list."
                  icon="∅"
                />
              }
            />
          </div>
        ) : runResult ? (
          <Empty
            title={statusWord(runResult.status).label}
            body={reasonLine(runResult) || "The endpoint did not return rows."}
            icon="!"
          />
        ) : (
          <Skeleton height={200} />
        )}
      </div>
    );
  } else if (tab === "mapping") {
    body = (
      <div>
        <ol
          style={{
            display: "flex",
            gap: 12,
            listStyle: "none",
            padding: 0,
            margin: "0 0 12px",
            fontSize: "var(--font-size-xs)",
          }}
          aria-label="Wizard steps"
        >
          {["Sample", "Rows", "Fields", "Preview", "Save"].map((label, i) => (
            <li
              key={label}
              aria-current={step === i + 1 ? "step" : undefined}
              style={{ color: step === i + 1 ? "var(--accent)" : "var(--text-mute)" }}
            >
              {i + 1}. {label}
            </li>
          ))}
        </ol>
        {step === 1 ? (
          <div>
            <label style={fieldStyle}>
              <span>Paste a JSON response or a CSV with a header row</span>
              <textarea
                aria-label="Sample"
                value={sample}
                onChange={(e) => setSample(e.target.value)}
                rows={8}
                spellCheck={false}
                style={{ width: "100%", fontFamily: "var(--font-mono, monospace)" }}
              />
            </label>
            <button
              type="button"
              className="btn"
              onClick={applySample}
              disabled={!sample.trim()}
            >
              Read sample
            </button>
            <div style={{ ...rowStyle, marginTop: 12 }}>
              <label style={{ ...fieldStyle, flex: 1, minWidth: 240 }}>
                <span>Or load a feed: an https URL, or a .csv, .json or .txt file path</span>
                <input
                  aria-label="Feed URL or file path"
                  value={feedSource}
                  onChange={(e) => setFeedSource(e.target.value)}
                  spellCheck={false}
                />
              </label>
              <button
                type="button"
                className="btn"
                onClick={loadFeed}
                disabled={!feedSource.trim() || feedQ.state === "loading"}
              >
                Load feed
              </button>
            </div>
            {feedResult && feedReq ? (
              <div role="status" style={rowStyle}>
                {feedResult.status === "ok" ? (
                  <>
                    <Pill tone={feedResult.data_mode === "live" ? "positive" : "muted"}>
                      {feedResult.data_mode === "live" ? "Live" : "Reference file"}
                    </Pill>
                    <span>
                      {feedResult.row_count ?? 0} rows from {feedResult.source}.{" "}
                      {sourceLine(feedResult.as_of ?? null, null)}
                    </span>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setSample(feedResult.payload_text ?? "")}
                    >
                      Use these rows as the sample
                    </button>
                  </>
                ) : (
                  <span>{feedResult.reason ?? statusWord(feedResult.status).label}</span>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
        {step === 2 ? (
          inspectQ.state === "loading" || inspectQ.state === "idle" ? (
            <Skeleton height={120} />
          ) : inspect.status === "input_error" ? (
            <Empty
              title="Sample not readable"
              body={inspect.reason ?? "Check the JSON or CSV."}
              icon="!"
            />
          ) : (
            <div>
              <p className="u-text-mute" style={noteStyle}>
                Choose the list of rows in the sample.
              </p>
              {(inspect.candidates ?? []).length === 0 ? (
                <Empty
                  title="No row list found"
                  body="Type a rows path or paste a different sample."
                  icon="∅"
                />
              ) : (
                <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
                  {(inspect.candidates ?? []).map((c) => (
                    <li key={c.path || "(root)"} style={{ marginBottom: 6 }}>
                      <button
                        type="button"
                        className="btn"
                        aria-pressed={rowsPath === c.path}
                        onClick={() => setRowsPath(c.path)}
                      >
                        {c.path || "(root)"} · {c.count} rows ·{" "}
                        {c.keys.slice(0, 6).join(", ") || "no fields"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <label style={fieldStyle}>
                <span>Rows path</span>
                <input
                  aria-label="Rows path"
                  value={rowsPath}
                  onChange={(e) => setRowsPath(e.target.value)}
                />
              </label>
              <div style={rowStyle}>
                <button type="button" className="btn" onClick={() => setStep(1)}>
                  Back
                </button>
                <button type="button" className="btn" onClick={goToFields}>
                  Next: fields
                </button>
              </div>
            </div>
          )
        ) : null}
        {step === 3 ? (
          fieldsQ.state === "loading" || fieldsQ.state === "idle" ? (
            <Skeleton height={160} />
          ) : fieldsPayload.status !== "needs_mapping" ? (
            <Empty
              title="Rows not readable"
              body={fieldsPayload.reason ?? "Check the rows path."}
              icon="!"
            />
          ) : (
            <div>
              <p className="u-text-mute" style={noteStyle}>
                Tick the fields to keep, name each column and choose its type. Values that
                do not convert become gaps.
              </p>
              <table className="ds-table" aria-label="Field mapping">
                <thead>
                  <tr>
                    <th scope="col">Keep</th>
                    <th scope="col">Path</th>
                    <th scope="col">Column</th>
                    <th scope="col">Type</th>
                  </tr>
                </thead>
                <tbody>
                  {drafts.map((d) => (
                    <tr key={d.path}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Keep ${d.path}`}
                          checked={d.enabled}
                          onChange={(e) =>
                            toggleDraft(d.path, { enabled: e.target.checked })
                          }
                        />
                      </td>
                      <td>{d.path}</td>
                      <td>
                        <input
                          aria-label={`Column for ${d.path}`}
                          value={d.column}
                          onChange={(e) => toggleDraft(d.path, { column: e.target.value })}
                        />
                      </td>
                      <td>
                        <select
                          aria-label={`Type for ${d.path}`}
                          value={d.type}
                          onChange={(e) =>
                            toggleDraft(d.path, { type: e.target.value as MappingType })
                          }
                        >
                          {TYPE_OPTIONS.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!mapping.ok ? (
                <p role="alert" className="u-text-warn" style={noteStyle}>
                  {mapping.error}
                </p>
              ) : null}
              <div style={rowStyle}>
                <button type="button" className="btn" onClick={() => setStep(2)}>
                  Back
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setStep(4)}
                  disabled={!mapping.ok}
                >
                  Next: preview
                </button>
              </div>
            </div>
          )
        ) : null}
        {step === 4 ? (
          previewQ.state === "loading" || previewQ.state === "idle" ? (
            <Skeleton height={180} />
          ) : preview.status !== "ok" ? (
            <Empty
              title={statusWord(preview.status).label}
              body={preview.reason ?? "The mapping could not be applied."}
              icon="!"
            />
          ) : (
            <div>
              <p className="u-text-mute" style={noteStyle}>
                {preview.row_count ?? 0} row(s) mapped
                {preview.rows_truncated
                  ? `; showing the first ${preview.rows?.length ?? 0}`
                  : ""}
                . Gaps are blank cells, never zeros.
              </p>
              <DataGrid
                ariaLabel="Mapped preview"
                columns={(preview.columns ?? []).map((c) => ({
                  key: c,
                  header: c,
                  render: (r: Record<string, unknown>) => fmtCell(r[c]),
                  sortValue: (r: Record<string, unknown>) => r[c],
                }))}
                rows={preview.rows ?? []}
                density="compact"
              />
              <div style={rowStyle}>
                <button type="button" className="btn" onClick={() => setStep(3)}>
                  Back
                </button>
                <button type="button" className="btn" onClick={() => setStep(5)}>
                  Next: save
                </button>
              </div>
            </div>
          )
        ) : null}
        {step === 5 ? (
          <div>
            <label style={fieldStyle}>
              <span>Dataset name</span>
              <input
                aria-label="Dataset name"
                value={datasetName}
                onChange={(e) => setDatasetName(e.target.value)}
                maxLength={80}
              />
            </label>
            <div style={rowStyle}>
              <button type="button" className="btn" onClick={() => setStep(4)}>
                Back
              </button>
              <button
                type="button"
                className="btn"
                onClick={saveDataset}
                disabled={!datasetName.trim() || !mapping.ok}
              >
                Save dataset
              </button>
            </div>
            {saveResult && saveResult.status !== "saved" ? (
              <p role="alert" className="u-text-warn" style={noteStyle}>
                {saveResult.reason ?? "The dataset was not saved."}
              </p>
            ) : null}
            {savedMeta ? (
              <p role="status" style={noteStyle}>
                Saved “{savedMeta.name}” with {savedMeta.row_count} row(s). Id{" "}
                {savedMeta.id}. It is listed below.
                {savedMeta.truncated && savedMeta.source_row_count != null
                  ? ` Only the first ${savedMeta.row_count} of ${savedMeta.source_row_count} rows were kept.`
                  : ""}
              </p>
            ) : null}
            <h3 style={{ fontSize: "var(--font-size-sm)", margin: "12px 0 4px" }}>
              Saved datasets
            </h3>
            {datasets.length === 0 ? (
              <p className="u-text-mute" style={noteStyle}>
                No saved datasets yet.
              </p>
            ) : (
              <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
                {datasets.map((d) => (
                  <li
                    key={d.id}
                    style={{ fontSize: "var(--font-size-xs)", marginBottom: 4 }}
                  >
                    <strong>{d.name}</strong> · {d.row_count} rows · {d.columns.join(", ")}{" "}
                    · saved {new Date(d.saved_at).toLocaleString()}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </div>
    );
  } else if (tab === "environment") {
    body =
      envQ.state === "loading" || envQ.state === "idle" ? (
        <Skeleton height={200} />
      ) : !envPayload ? (
        <Empty
          title="Environment unavailable"
          body="The Python environment could not be read."
          icon="!"
        />
      ) : (
        <div>
          <p className="u-text-mute" style={noteStyle}>
            Read only: versions of installed packages. Nothing is installed or upgraded from
            this view.
          </p>
          <p style={noteStyle}>
            Python {envPayload.python} ({envPayload.implementation}) on{" "}
            {envPayload.platform}
          </p>
          <p className="u-text-mute" style={noteStyle}>
            Interpreter: {envPayload.executable}
          </p>
          <DataGrid
            ariaLabel="Python packages"
            columns={envCols}
            rows={envPayload.packages.map((p) => ({
              name: p.name,
              version: p.version,
              status: p.status,
            }))}
            density="compact"
          />
        </div>
      );
  } else {
    body =
      hubQ.state === "loading" || hubQ.state === "idle" ? (
        <Skeleton height={200} />
      ) : hub.status !== "ok" ? (
        <Empty
          title="Hub not running"
          body={hub.reason ?? "The stream hub has not started in this session."}
          icon="◇"
        />
      ) : (
        <div>
          <div style={rowStyle}>
            <input
              aria-label="Filter topics"
              placeholder="Filter topics"
              value={hubFilter}
              onChange={(e) => setHubFilter(e.target.value)}
            />
            <span className="u-text-mute">
              {hub.totals
                ? `${hub.totals.channel_count ?? channels.length} channel(s)`
                : ""}
            </span>
          </div>
          <DataGrid
            ariaLabel="Stream topics"
            columns={hubCols}
            rows={channels}
            rowKey={(r) => r.topic}
            density="compact"
            defaultSortKey="topic"
            empty={
              <Empty title="No topic" body="No stream topic matches the filter." icon="∅" />
            }
          />
        </div>
      );
  }

  const footerAsOf =
    tab === "catalogue"
      ? catalog.as_of
      : tab === "sources"
        ? sourcesPayload.as_of
      : tab === "environment"
        ? envPayload?.as_of
        : tab === "hub"
          ? hub.as_of
          : runResult?.as_of;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Data connectors"
          subtitle="Catalogue, tests, runs and mapping · no login required"
          trailing={
            <FunctionControlGroup>
              <LoadStatePill
                state={
                  tab === "catalogue"
                    ? catalogQ.state
                    : tab === "sources"
                      ? sourcesQ.state
                      : tab === "hub"
                        ? hubQ.state
                        : "ok"
                }
              />
            </FunctionControlGroup>
          }
        />
        <Tabs
          items={TABS}
          active={tab}
          onChange={(id) => setTab(id as TabId)}
          ariaLabel="Connector views"
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <span className="u-text-mute" style={{ fontSize: "var(--font-size-xs)" }}>
            {footerAsOf
              ? sourceLine(
                  footerAsOf,
                  tab === "hub"
                    ? "stream hub (this session)"
                    : tab === "environment"
                      ? "this interpreter"
                      : "adapter registry",
                )
              : "Source: connector registry"}
          </span>
        </PaneFooter>
      </Pane>
    </div>
  );
}

const rowStyle = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  flexWrap: "wrap",
  margin: "8px 0",
} as const;
const fieldStyle = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: "var(--font-size-xs)",
} as const;
const noteStyle = { fontSize: "var(--font-size-xs)", margin: "6px 0" } as const;
