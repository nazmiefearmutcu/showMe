/**
 * SURF — Surface Catalogue.
 *
 * One pane that lists every surface showMe can draw, grouped by category
 * (Volatility, Rates, Credit, Commodities, FX, Risk, Custom). Each entry shows
 * its data tier (LIVE, COMPUTED, REFERENCE, USER CSV or NO FEED), its source and
 * the views it supports. Surfaces that SURF computes render here through the
 * shared viz kit (SurfaceView, BarChart). Surfaces owned by another pane open
 * that pane. A surface with no keyless feed stays listed with the feed it needs.
 *
 * Data honesty: gaps are null cells, never zeros; every panel names its source
 * and as-of date; a provider failure shows the backend's reason. The Inspector
 * shows the exact payload, the rows the chart drew, and the fetch log. Imported
 * CSV surfaces are badged USER CSV, never live.
 */
import { useMemo, useState, type ChangeEvent, type CSSProperties } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import {
  BarChart,
  downloadCsv,
  fileSlug,
  SurfaceView,
  TimeSeriesChart,
  type SurfaceViewId,
} from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { openFunctionTarget } from "@/lib/palette-actions";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { SurfaceInspector } from "./surface/SurfaceInspector";
import { CsvImportedSurface } from "./surface/CsvImportedSurface";
import { SurfaceMetricsStrip } from "./surface/SurfaceMetricsStrip";
import { isCsvSchemaId, type CsvSchemaId } from "./surf-csv-schemas";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  cbpolOverlayNote,
  cbpolPoints,
  contractPathPoints,
  type CbpolOverlay,
} from "./surf-cbpol-overlay";
import {
  gridCounts,
  groupSurfaces,
  resolveView,
  sortedPnlBars,
  SURF_AXES,
  SURF_COMPUTED_IDS,
  SURF_CSV_MAX_BYTES,
  SURF_CSV_ONLY_IDS,
  SURF_METHODS,
  SURF_ROOTS,
  SURF_SPREADS,
  SURF_TIER_LABEL,
  SURF_VIEW_LABEL,
  fxRateSourceLines,
  FX_GRID_IDS,
  type FxGrid,
  supportedViews,
  surfaceParams,
  toSurfaceData,
  XCCY_PAIR_OPTIONS,
  type SurfCatalogueEntry,
  type SurfGrid,
} from "./surf-catalogue";

interface FetchLogRow {
  source?: string;
  target?: string;
  ok?: boolean;
  rows?: number;
  ms?: number;
  error?: string | null;
}

interface SurfPayload {
  status?: string;
  reason?: string;
  surface?: string;
  title?: string;
  unit?: string;
  grid?: string;
  leg_rates?: Record<string, Record<string, { series: string | null }>>;
  gaps?: string[];
  categories?: string[];
  surfaces?: SurfCatalogueEntry[];
  groups?: Array<{ category: string; surfaces: SurfCatalogueEntry[] }>;
  counts?: Record<string, number>;
  surface_grid?: SurfGrid | null;
  missing?: string[];
  missing_contracts?: string[];
  lineage?: {
    sources?: string[];
    source_label?: string;
    as_of?: string | null;
    rows?: number;
    cells?: number;
    fetch_log?: FetchLogRow[];
  };
  summary?: { source_mode?: string; as_of?: string | null; points?: number };
  structure?: string | null;
  front_spread?: number | null;
  latest?: Record<string, number | null>;
  latest_implied?: Record<string, number | null>;
  implied_move_base?: string | null;
  cbpol_overlay?: CbpolOverlay;
  totals?: Record<string, number | null>;
  betas?: Record<string, number | null>;
  explained?: number[];
  cumulative?: number[];
  components?: string[];
  errors?: Array<{ line: number; message: string }>;
  preview?: CsvPreviewRow[];
  rows_parsed?: number;
  /** Every rejected line, not only the first MAX_ERRORS kept in errors. */
  error_count?: number;
  methodology?: string;
  next_actions?: string[];
}

const ALL = "All";
const FALLBACK_AXES = { xLabel: "x", yLabel: "y", zLabel: "z" };
const CATEGORY_OPTIONS = [
  ALL,
  "Volatility",
  "Rates",
  "Credit",
  "Commodities",
  "FX",
  "Risk",
  "Custom",
] as const;
const COMPUTED_IDS: readonly string[] = SURF_COMPUTED_IDS;
const ROOT_OPTIONS = SURF_ROOTS.map((r) => ({ value: r, label: r }));
const SPREAD_OPTIONS = [
  { value: "crack321" as const, label: "3-2-1 crack" },
  { value: "crush" as const, label: "Soy crush" },
];
const FX_GRID_OPTIONS = [
  { value: "tenor" as const, label: "Pair x tenor" },
  { value: "date" as const, label: "Pair x date (3M)" },
];
const METHOD_OPTIONS = [
  { value: "historical" as const, label: "Historical" },
  { value: "parametric" as const, label: "Parametric" },
];

export function SURFPane({ code }: FunctionPaneProps) {
  const [surface, setSurface] = usePersistentOption<string>(
    "showme.surf.surface",
    ["catalogue", ...COMPUTED_IDS, ...SURF_CSV_ONLY_IDS],
    "catalogue",
  );
  const [category, setCategory] = usePersistentOption<string>(
    "showme.surf.category",
    CATEGORY_OPTIONS,
    ALL,
  );
  const [root, setRoot] = usePersistentOption<string>("showme.surf.root", SURF_ROOTS, "CL");
  const [spread, setSpread] = usePersistentOption<"crack321" | "crush">(
    "showme.surf.spread",
    SURF_SPREADS,
    "crack321",
  );
  const [fxGrid, setFxGrid] = usePersistentOption<FxGrid>("showme.surf.fx-grid", FX_GRID_IDS, "tenor");
  const [method, setMethod] = usePersistentOption<"historical" | "parametric">(
    "showme.surf.method",
    SURF_METHODS,
    "historical",
  );
  const [view, setView] = usePersistentOption<SurfaceViewId>(
    "showme.surf.view",
    ["3d", "heat", "lines", "table"],
    "heat",
  );
  const [symbolsDraft, setSymbolsDraft] = useState("SPY,TLT,GLD");
  const [symbols, setSymbols] = useState("SPY,TLT,GLD");
  const [positionsDraft, setPositionsDraft] = useState("");
  const [positions, setPositions] = useState("");
  const [csvText, setCsvText] = useState("");
  const [csvName, setCsvName] = useState<string | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
  const [pairDraft, setPairDraft] = useState("EURUSD");
  const [pair, setPair] = useState("EURUSD");
  const [forwardDraft, setForwardDraft] = useState("");
  const [forward, setForward] = useState("");
  const [inspect, setInspect] = useState(false);

  const isComputed =
    surface !== "catalogue" && (COMPUTED_IDS as readonly string[]).includes(surface);
  const csvOnly = (SURF_CSV_ONLY_IDS as readonly string[]).includes(surface);
  const catalogue = useFunction<SurfPayload>({
    code,
    params: { surface: "catalogue" },
  });
  const surfaceQuery = useFunction<SurfPayload>({
    code,
    params: surfaceParams(surface, {
      root,
      spread,
      method,
      symbols,
      positions,
      csvText,
      pair,
      forward,
      fxGrid,
    }),
    enabled: isComputed && (surface !== "custom_csv" || csvText.trim().length > 0),
  });

  const catPayload = catalogue.data?.data;
  const entries: SurfCatalogueEntry[] = useMemo(
    () => catPayload?.surfaces ?? [],
    [catPayload],
  );
  const groups = useMemo(() => groupSurfaces(entries), [entries]);
  const selected = entries.find((e) => e.id === surface) ?? null;
  const payload = surfaceQuery.data?.data;
  const views = selected ? supportedViews(selected) : [];
  const activeView = resolveView(view, views);
  const grid = payload?.surface_grid ?? null;
  const counts = gridCounts(grid);
  const axesKey = surface === "fx_forward_points" && fxGrid === "tenor" ? "fx_forward_points_tenor" : surface;
  const axes = SURF_AXES[axesKey] ?? FALLBACK_AXES;
  const surfaceData = useMemo(
    () => toSurfaceData(grid, { ...axes, unit: payload?.unit }),
    [grid, axes, payload?.unit],
  );
  const lineage = payload?.lineage;
  const asOf = lineage?.as_of ?? payload?.summary?.as_of ?? null;
  const sourceLabel = lineage?.source_label ?? lineage?.sources?.join(", ") ?? "—";
  const userCsv = surface === "custom_csv";
  const unavailable =
    payload?.status === "provider_unavailable" || payload?.status === "input_error";
  const exportName = fileSlug("surf", surface);

  const visibleGroups =
    category === ALL ? groups : groups.filter((g) => g.category === category);
  const selectedFunction = selected?.function ?? "";

  const onPickFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setCsvError(null);
    if (file.size > SURF_CSV_MAX_BYTES) {
      setCsvError(
        `The file is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is 2 MB.`,
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setCsvName(file.name);
      setCsvText(String(reader.result ?? ""));
    };
    reader.onerror = () => setCsvError("The file could not be read.");
    reader.readAsText(file);
  };

  const exportCsv = () => {
    if (!surfaceData || !grid) return;
    const header = ["y", "x", "z"];
    const rows: unknown[][] = [];
    grid.z.forEach((row, iy) =>
      row.forEach((v, ix) => {
        if (typeof v === "number" && Number.isFinite(v)) {
          rows.push([grid.y_labels[iy], grid.x_labels[ix], v]);
        }
      }),
    );
    downloadCsv(exportName, header, rows, {
      source: sourceLabel,
      asOf,
      note: `${payload?.title ?? surface}. Gaps are not rows.`,
    });
  };

  const openSelectedPane = (fn: string) => openFunctionTarget(fn);

  const catalogueBody =
    catalogue.state === "loading" || catalogue.state === "idle" ? (
      <div className="u-grid-gap-8">
        <Skeleton height={32} />
        <Skeleton height={96} />
        <Skeleton height={96} />
      </div>
    ) : catalogue.state === "error" ? (
      <Empty
        title="Catalogue unavailable"
        body={catalogue.error?.message ?? "—"}
        icon="!"
      />
    ) : (
      <div className="u-grid-gap-14" data-testid="surf-catalogue">
        <Tabs
          variant="segmented"
          ariaLabel="Surface categories"
          active={category}
          onChange={(id) => setCategory(id)}
          items={CATEGORY_OPTIONS.map((c) => ({
            id: c,
            label:
              c === ALL
                ? `All (${entries.length})`
                : `${c} (${groups.find((g) => g.category === c)?.surfaces.length ?? 0})`,
          }))}
        />
        {visibleGroups.map((group) =>
          group.surfaces.length ? (
            <section
              key={group.category}
              aria-label={`${group.category} surfaces`}
              style={gridStyle}
            >
              {category === ALL ? <h3 style={groupTitleStyle}>{group.category}</h3> : null}
              {group.surfaces.map((entry) => (
                <SurfaceCard
                  key={entry.id}
                  entry={entry}
                  onSelect={() => {
                    if (
                      entry.function === "SURF" &&
                      (COMPUTED_IDS as readonly string[]).includes(entry.id)
                    ) {
                      setSurface(entry.id);
                    } else if ((SURF_CSV_ONLY_IDS as readonly string[]).includes(entry.id)) {
                      setSurface(entry.id);
                    } else if (entry.function && entry.function !== "SURF") {
                      openSelectedPane(entry.function);
                    }
                  }}
                />
              ))}
            </section>
          ) : null,
        )}
        {entries.length === 0 ? (
          <Empty
            title="No surfaces listed"
            body="The backend returned an empty catalogue."
            icon="∅"
          />
        ) : null}
      </div>
    );

  const surfaceBody = (() => {
    if (!selected) {
      return (
        <Empty
          title="Surface not in the catalogue"
          body="Choose another surface from the catalogue."
          icon="∅"
          action={
            <button type="button" className="btn" onClick={() => setSurface("catalogue")}>
              All surfaces
            </button>
          }
        />
      );
    }
    if (userCsv && !csvText.trim()) {
      return (
        <Empty
          title="No CSV imported"
          body="Choose a CSV with x, y and z columns. Header names like strike, tenor, dte, value or iv are accepted."
          icon="∅"
        />
      );
    }
    if (surfaceQuery.state === "loading" || surfaceQuery.state === "idle") {
      return (
        <div className="u-grid-gap-8">
          <Skeleton height={20} />
          <Skeleton height={240} />
        </div>
      );
    }
    if (surfaceQuery.state === "error") {
      return (
        <Empty title="Function error" body={surfaceQuery.error?.message ?? "—"} icon="!" />
      );
    }
    if (unavailable) {
      return (
        <Empty
          title={`${selected.title} unavailable`}
          body={payload?.reason ?? "The backend returned no surface for this selection."}
          icon="!"
          action={
            payload?.errors?.length ? undefined : (
              <button type="button" className="btn" onClick={() => setSurface("catalogue")}>
                Back to catalogue
              </button>
            )
          }
        />
      );
    }
    if (!surfaceData) {
      return (
        <Empty
          title="No values returned"
          body="Every cell is a gap for this selection. Retry later or widen the look-back."
          icon="∅"
        />
      );
    }
    return (
      <div className="u-grid-gap-14">
        {surface === "fx_forward_points" && payload?.leg_rates ? (
          <div className="u-text-mute" style={{ fontSize: "var(--font-size-2xs)", display: "grid", gap: 2 }}>
            <span>CIP derived on FRED rates. Rate source per leg:</span>
            {fxRateSourceLines(payload.leg_rates).map((line) => (
              <span key={line}>{line}</span>
            ))}
          </div>
        ) : null}
        {surface === "pca" && payload?.explained?.length ? (
          <BarChart
            categories={payload.components ?? payload.explained.map((_, i) => `PC${i + 1}`)}
            series={[
              { id: "explained", label: "Explained", values: payload.explained },
              {
                id: "cumulative",
                label: "Cumulative",
                values: payload.cumulative ?? [],
                kind: "line",
              },
            ]}
            valueFormat={{ decimals: 3 }}
            title="Scree"
            subtitle="Share of variance by component, with cumulative line"
            height={200}
            source={sourceLabel}
            asOf={asOf}
            exportName={fileSlug("surf-scree")}
            testId="surf-scree"
          />
        ) : null}
        {surface === "stress_pnl" && payload?.totals ? (
          <BarChart
            categories={sortedPnlBars(payload.totals).categories}
            series={[
              {
                id: "pnl",
                label: "Scenario P&L",
                values: sortedPnlBars(payload.totals).values,
              },
            ]}
            colorBySign
            valueFormat={{ decimals: 0 }}
            title="Scenario P&L"
            subtitle="Linear: position x beta x benchmark move"
            height={220}
            source={sourceLabel}
            asOf={asOf}
            exportName={fileSlug("surf-scenario-pnl")}
            testId="surf-scenario-pnl"
          />
        ) : null}
        {activeView ? (
          <SurfaceView
            data={surfaceData}
            views={views}
            defaultView={activeView}
            title={payload?.title ?? selected.title}
            height={320}
            source={sourceLabel}
            asOf={asOf}
            note={payload?.methodology}
            exportName={exportName}
            emptyText="No finite cells in this surface."
            testId="surf-view"
          />
        ) : null}
        {surface === "policy_path" && grid ? (
          <TimeSeriesChart
            series={[
              {
                id: "front",
                label: `${payload?.implied_move_base ?? "Front contract"} implied`,
                points: contractPathPoints(grid, payload?.implied_move_base ?? null),
                kind: "line",
              },
              {
                id: "cbpol",
                label: payload?.cbpol_overlay?.label ?? "BIS CBPOL US policy rate (%)",
                points: cbpolPoints(payload?.cbpol_overlay),
                kind: "step",
                dashed: true,
              },
            ]}
            valueFormat={{ suffix: "%", decimals: 2 }}
            height={220}
            title="Implied path vs BIS policy rate"
            subtitle={
              payload?.implied_move_base && payload.latest_implied
                ? `Latest ${payload.implied_move_base}: ${fmtPct(payload.latest_implied[payload.implied_move_base])}`
                : undefined
            }
            source={sourceLabel}
            asOf={asOf}
            note={[
              "Implied = 100 minus the settlement price of the front contract. A risk-neutral read, not a forecast.",
              cbpolOverlayNote(payload?.cbpol_overlay),
            ].filter(Boolean).join(" ")}
            exportName={fileSlug("surf-policy-path")}
            testId="surf-policy-overlay"
          />
        ) : null}
        {surfaceData ? (
          <SurfaceMetricsStrip z={surfaceData.z} unit={axes.unit ?? ""} />
        ) : null}
        {payload?.missing?.length || payload?.missing_contracts?.length ? (
          <p style={noteStyle} role="note">
            Gaps, not zeros:{" "}
            {[...(payload?.missing_contracts ?? []), ...(payload?.missing ?? [])].join(
              ", ",
            )}
            .
          </p>
        ) : null}
        {payload?.structure ? (
          <p style={noteStyle} role="note">
            Front spread{" "}
            {payload.front_spread != null ? payload.front_spread.toFixed(2) : "—"} (
            {payload.structure}).
          </p>
        ) : null}
        {counts.total ? (
          <p style={noteStyle}>
            {counts.finite} of {counts.total} cells observed.
          </p>
        ) : null}
        <div>
          <button type="button" className="btn" onClick={exportCsv} disabled={!surfaceData}>
            Export CSV
          </button>
        </div>
      </div>
    );
  })();

  const inspector = (
    <SurfaceInspector
      payload={payload}
      grid={grid}
      lineage={lineage}
      exportName={exportName}
      testId="surf"
      summary={[
        { label: "Surface", value: selected?.title ?? surface },
        {
          label: "Tier",
          value: selected
            ? (SURF_TIER_LABEL[selected.tier as keyof typeof SURF_TIER_LABEL] ?? selected.tier)
            : "—",
        },
        { label: "Source", value: sourceLabel },
        { label: "As of", value: asOf ?? "—" },
        { label: "Cells", value: counts.total ? `${counts.finite} of ${counts.total}` : "—" },
        { label: "Method", value: payload?.methodology ?? "—" },
      ]}
    />
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={selected ? selected.title : "Surface Catalogue"}
          subtitle={
            selected
              ? `${selected.category} · ${SURF_TIER_LABEL[selected.tier as keyof typeof SURF_TIER_LABEL] ?? selected.tier}${asOf ? ` · as of ${asOf}` : ""}`
              : `${entries.length} surfaces in ${groups.filter((g) => g.surfaces.length).length} categories`
          }
          trailing={
            <FunctionControlGroup>
              {selected ? (
                <Pill
                  tone={selected.tier === "unavailable" ? "warn" : "muted"}
                  variant="soft"
                  withDot={false}
                >
                  {SURF_TIER_LABEL[selected.tier as keyof typeof SURF_TIER_LABEL] ??
                    selected.tier}
                </Pill>
              ) : null}
              {selected && (isComputed || csvOnly) ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setSurface("catalogue")}
                >
                  All surfaces
                </button>
              ) : null}
              {selected && isComputed && views.length > 1 ? (
                <SegmentedControl
                  label="VIEW"
                  value={(activeView ?? "heat") as SurfaceViewId}
                  options={views.map((v) => ({ value: v, label: SURF_VIEW_LABEL[v] }))}
                  onChange={(v) => setView(v as SurfaceViewId)}
                />
              ) : null}
              {selected && isComputed && surface === "forward_curve" ? (
                <SegmentedControl
                  label="ROOT"
                  value={root}
                  options={ROOT_OPTIONS}
                  onChange={setRoot}
                />
              ) : null}
              {selected && isComputed && surface === "realised_vol" ? (
                <SegmentedControl
                  label="ROOT"
                  value={root}
                  options={ROOT_OPTIONS}
                  onChange={setRoot}
                />
              ) : null}
              {selected && isComputed && surface === "crack_crush" ? (
                <SegmentedControl
                  label="SPREAD"
                  value={spread}
                  options={SPREAD_OPTIONS}
                  onChange={setSpread}
                />
              ) : null}
              {selected && isComputed && surface === "fx_forward_points" ? (
                <SegmentedControl
                  label="GRID"
                  value={fxGrid}
                  options={FX_GRID_OPTIONS}
                  onChange={setFxGrid}
                />
              ) : null}
              {selected && isComputed && surface === "basket_var" ? (
                <SegmentedControl
                  label="METHOD"
                  value={method}
                  options={METHOD_OPTIONS}
                  onChange={setMethod}
                />
              ) : null}
              {isComputed ? (
                <LoadStatePill
                  state={surfaceQuery.state}
                  status={payload?.summary?.source_mode ?? payload?.status ?? null}
                />
              ) : (
                <LoadStatePill
                  state={catalogue.state}
                  status={catPayload?.status ?? null}
                />
              )}
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {selected && isComputed ? (
            <div className="u-grid-gap-14">
              <SurfaceControls
                surface={surface}
                symbolsDraft={symbolsDraft}
                setSymbolsDraft={setSymbolsDraft}
                onApplySymbols={() => setSymbols(symbolsDraft.trim())}
                positionsDraft={positionsDraft}
                setPositionsDraft={setPositionsDraft}
                onApplyPositions={() => setPositions(positionsDraft.trim())}
                pairDraft={pairDraft}
                setPairDraft={setPairDraft}
                forwardDraft={forwardDraft}
                setForwardDraft={setForwardDraft}
                onApplyXccy={() => {
                  setPair(pairDraft);
                  setForward(forwardDraft.trim());
                }}
                onPickFile={onPickFile}
                csvName={csvName}
                csvError={csvError}
              />
              {userCsv && payload?.errors?.length ? (
                <CsvErrorList errors={payload.errors} total={payload.error_count ?? payload.errors.length} />
              ) : null}
              {userCsv && payload?.preview?.length ? (
                <CsvPreview preview={payload.preview} parsed={payload.rows_parsed ?? null} />
              ) : null}
              {surfaceBody}
              {isCsvSchemaId(surface) ? (
                <details className="surf-csv-import" data-testid="surf-csv-import">
                  <summary>Your CSV for this surface</summary>
                  <CsvImportedSurface
                    schema={surface}
                    axes={axes}
                    title={`${selected.title} (your CSV)`}
                    testId="surf-csv"
                  />
                </details>
              ) : null}
              <div>
                <button
                  type="button"
                  className="btn"
                  aria-expanded={inspect}
                  onClick={() => setInspect((v) => !v)}
                >
                  {inspect ? "Hide inspector" : "Inspector"}
                </button>
              </div>
              {inspect ? inspector : null}
            </div>
          ) : selected && csvOnly && isCsvSchemaId(surface) ? (
            <CsvOnlyPanel entry={selected} schema={surface} />
          ) : selected && !isComputed ? (
            <Empty
              title={`Owned by the ${selected.function ?? "other"} pane`}
              body={selected.description}
              icon="→"
              action={
                selected.function ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => openSelectedPane(selectedFunction)}
                  >
                    Open {selected.function}
                  </button>
                ) : undefined
              }
            />
          ) : (
            catalogueBody
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={isComputed ? sourceLabel : "catalogue"} />
          <StatusDivider />
          <StatusSection label="as of" value={asOf ?? "—"} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${surfaceQuery.data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection label="surfaces" value={String(entries.length)} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

function SurfaceCard({
  entry,
  onSelect,
}: {
  entry: SurfCatalogueEntry;
  onSelect: () => void;
}) {
  const tierLabel =
    SURF_TIER_LABEL[entry.tier as keyof typeof SURF_TIER_LABEL] ?? entry.tier;
  const computed = (COMPUTED_IDS as readonly string[]).includes(entry.id);
  const csvOnly = (SURF_CSV_ONLY_IDS as readonly string[]).includes(entry.id);
  const pane = entry.function && entry.function !== "SURF";
  const actionable = computed || !!pane || csvOnly;
  const viewText = entry.views.length
    ? entry.views.map((v) => SURF_VIEW_LABEL[v as SurfaceViewId] ?? v).join(" · ")
    : "No surface view";
  return (
    <article style={cardStyle} data-testid={`surf-card-${entry.id}`}>
      <header style={cardHeadStyle}>
        <strong style={{ fontSize: 13, minWidth: 0 }}>{entry.title}</strong>
        {/* The tier badge keeps its full width; the title wraps instead. */}
        <span style={{ flexShrink: 0 }}>
          <Pill
            tone={entry.tier === "unavailable" ? "warn" : "muted"}
            variant="soft"
            withDot={false}
          >
            {tierLabel}
          </Pill>
        </span>
      </header>
      <p style={{ margin: "4px 0", color: "var(--text-mute)", fontSize: 12 }}>
        {entry.description}
      </p>
      <p style={{ margin: "2px 0", fontSize: 11, color: "var(--text-mute)" }}>
        Views: {viewText}
        {entry.source ? ` · Source: ${entry.source}` : ""}
      </p>
      {entry.needs ? (
        <p style={{ margin: "2px 0", fontSize: 11, color: "var(--warn)" }}>
          Needs: {entry.needs}
        </p>
      ) : null}
      <div>
        {actionable ? (
          <button type="button" className="btn" onClick={onSelect}>
            {computed ? "Draw" : csvOnly ? "Import your CSV" : `Open ${entry.function}`}
          </button>
        ) : (
          <button type="button" className="btn" disabled aria-disabled="true">
            No feed
          </button>
        )}
      </div>
    </article>
  );
}

function fmtPct(v: number | null | undefined): string {
  return typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)}%` : "—";
}

function SurfaceControls({
  surface,
  symbolsDraft,
  setSymbolsDraft,
  onApplySymbols,
  positionsDraft,
  setPositionsDraft,
  onApplyPositions,
  pairDraft,
  setPairDraft,
  forwardDraft,
  setForwardDraft,
  onApplyXccy,
  onPickFile,
  csvName,
  csvError,
}: {
  surface: string;
  symbolsDraft: string;
  setSymbolsDraft: (v: string) => void;
  onApplySymbols: () => void;
  positionsDraft: string;
  setPositionsDraft: (v: string) => void;
  onApplyPositions: () => void;
  pairDraft: string;
  setPairDraft: (v: string) => void;
  forwardDraft: string;
  setForwardDraft: (v: string) => void;
  onApplyXccy: () => void;
  onPickFile: (e: ChangeEvent<HTMLInputElement>) => void;
  csvName: string | null;
  csvError: string | null;
}) {
  if (surface === "xccy_basis") {
    return (
      <form
        style={formStyle}
        onSubmit={(e) => {
          e.preventDefault();
          onApplyXccy();
        }}
      >
        <label style={{ fontSize: 12 }}>
          FX pair
          <select
            className="input"
            value={pairDraft}
            onChange={(e) => setPairDraft(e.target.value)}
            aria-label="FX pair"
            style={{ marginLeft: 8 }}
          >
            {XCCY_PAIR_OPTIONS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label style={{ fontSize: 12 }}>
          3M market forward
          <input
            className="input"
            type="number"
            step="any"
            min="0"
            value={forwardDraft}
            onChange={(e) => setForwardDraft(e.target.value)}
            placeholder="for example 1.0850"
            aria-label="3M market forward"
            style={{ marginLeft: 8, minWidth: 140 }}
          />
        </label>
        <button type="submit" className="btn">
          Apply
        </button>
      </form>
    );
  }
  const symbolSurfaces = ["basket_var", "rolling_beta", "rolling_drawdown", "pca"];
  if (symbolSurfaces.includes(surface)) {
    return (
      <form
        style={formStyle}
        onSubmit={(e) => {
          e.preventDefault();
          onApplySymbols();
        }}
      >
        <label style={{ fontSize: 12 }}>
          Basket symbols
          <input
            className="input"
            value={symbolsDraft}
            onChange={(e) => setSymbolsDraft(e.target.value)}
            aria-label="Basket symbols"
            style={{ marginLeft: 8, minWidth: 220 }}
          />
        </label>
        <button type="submit" className="btn">
          Apply
        </button>
      </form>
    );
  }
  if (surface === "stress_pnl") {
    return (
      <form
        style={formStyle}
        onSubmit={(e) => {
          e.preventDefault();
          onApplyPositions();
        }}
      >
        <label style={{ fontSize: 12 }}>
          Positions (SYMBOL:VALUE)
          <input
            className="input"
            value={positionsDraft}
            onChange={(e) => setPositionsDraft(e.target.value)}
            placeholder="SPY:50000,TLT:20000"
            aria-label="Positions"
            style={{ marginLeft: 8, minWidth: 260 }}
          />
        </label>
        <button type="submit" className="btn">
          Apply
        </button>
      </form>
    );
  }
  if (surface === "custom_csv") {
    return (
      <div style={formStyle}>
        <label className="btn" style={{ cursor: "pointer", position: "relative" }}>
          Choose CSV
          {/* Visually hidden but focusable, so keyboard users can open the picker. */}
          <input
            type="file"
            accept=".csv,.tsv,.txt"
            onChange={onPickFile}
            aria-label="Choose CSV"
            style={visuallyHiddenStyle}
          />
        </label>
        <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
          {csvName
            ? `${csvName} · USER CSV (not market data)`
            : "No file chosen. Accepts comma, semicolon or tab."}
        </span>
        {csvError ? (
          <span role="alert" style={{ fontSize: 12, color: "var(--negative)" }}>
            {csvError}
          </span>
        ) : null}
      </div>
    );
  }
  return null;
}

/**
 * The first 20 imported points, as the backend parsed them (after alias and delimiter
 * resolution), so the user can check the mapping before reading the surface.
 */
/** The first parsed rows of an imported file, each with the line it came from. */
interface CsvPreviewRow {
  line?: number;
  x: string;
  y: string;
  z: number;
}

const PREVIEW_ROWS = 20;

/**
 * A licensed-feed surface (NO FEED). No live feed is drawn; only the user's own CSV in this
 * surface's columns is shown, badged USER CSV by the import panel.
 */
function CsvOnlyPanel({ entry, schema }: { entry: SurfCatalogueEntry; schema: CsvSchemaId }) {
  return (
    <div className="u-grid-gap-14" data-testid="surf-csv-only-panel">
      <Empty
        title="No live feed for this surface"
        body={`${entry.needs ? `Needs: ${entry.needs}. ` : ""}Import a CSV in the columns shown to draw it. The chart is USER CSV, never market data.`}
        icon="∅"
      />
      <CsvImportedSurface
        schema={schema}
        axes={SURF_AXES[schema] ?? FALLBACK_AXES}
        title={`${entry.title} (your CSV)`}
        testId="surf-csv-only"
      />
    </div>
  );
}

function CsvPreview({ preview, parsed }: { preview: CsvPreviewRow[]; parsed: number | null }) {
  const shown = preview.slice(0, PREVIEW_ROWS);
  return (
    <section aria-label="Imported CSV preview" style={noteStyle}>
      <strong>
        First {shown.length} of {parsed ?? shown.length} parsed row{(parsed ?? shown.length) === 1 ? "" : "s"} · USER CSV (not market data)
      </strong>
      <table style={previewTableStyle}>
        <thead>
          <tr>
            <th scope="col" style={previewHeadStyle}>Line</th>
            <th scope="col" style={previewHeadStyle}>x</th>
            <th scope="col" style={previewHeadStyle}>y</th>
            <th scope="col" style={{ ...previewHeadStyle, textAlign: "right" }}>z</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((point, i) => (
            <tr key={`${point.x}-${point.y}-${i}`}>
              <td style={{ ...previewCellStyle, fontVariantNumeric: "tabular-nums" }}>{point.line ?? "—"}</td>
              <td style={previewCellStyle}>{point.x}</td>
              <td style={previewCellStyle}>{point.y}</td>
              <td style={{ ...previewCellStyle, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                {Number.isFinite(point.z) ? point.z : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const previewTableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  marginTop: 6,
  fontSize: 12,
};

const previewHeadStyle: CSSProperties = {
  textAlign: "left",
  fontWeight: 600,
  padding: "3px 6px",
  borderBottom: "1px solid var(--border-subtle)",
};

const previewCellStyle: CSSProperties = {
  padding: "2px 6px",
  borderBottom: "1px solid var(--border-subtle)",
};

function CsvErrorList({
  errors,
  total,
}: {
  errors: Array<{ line: number; message: string }>;
  total: number;
}) {
  return (
    <section role="note" aria-label="CSV lines not imported" style={noteStyle}>
      <strong>Lines not imported ({total})</strong>
      <ul style={errorListStyle}>
        {errors.slice(0, 10).map((e, i) => (
          <li key={`${e.line}-${i}`}>
            Line {e.line}: {e.message}
          </li>
        ))}
      </ul>
      {total > 10 ? <span>and {total - 10} more</span> : null}
    </section>
  );
}

/* ── styles (theme tokens only) ─────────────────────────────────────── */

const gridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
  gap: 10,
};

const groupTitleStyle: CSSProperties = {
  gridColumn: "1 / -1",
  margin: "6px 0 0",
  fontSize: 12,
  color: "var(--text-mute)",
  textTransform: "uppercase",
  letterSpacing: 0.5,
};

const cardStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 8,
  padding: 12,
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  display: "grid",
  gap: 4,
};

const cardHeadStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const formStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
};

const noteStyle: CSSProperties = {
  margin: 0,
  fontSize: 12,
  color: "var(--text-mute)",
};

const errorListStyle: CSSProperties = {
  margin: "4px 0 0",
  paddingLeft: 18,
  fontVariantNumeric: "tabular-nums",
};

const visuallyHiddenStyle: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  opacity: 0,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  pointerEvents: "none",
};

