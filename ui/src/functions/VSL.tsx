/**
 * VSL — Maritime.
 *
 * Live vessel positions from AISStream (free key in AISSTREAM_API_KEY), kept in a local store. Six
 * views share one pane: Fleet (map, KPIs, table), IMO / MMSI lookup, bounding-box Area search, a
 * per-vessel Track, port place search and destination Routes. Only one view is on screen at a time.
 *
 * Honesty: without a key the pane says which variable is missing and draws no vessel. Every
 * number carries its source and as-of; a null speed, heading or progress is an em dash, never zero.
 * Fleet refreshes through the shared live policy, so there is no manual refresh control.
 */
import { useEffect, useState, type FormEvent } from "react";
import "./VSL.css";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  StatCard,
  StatusSection,
} from "@/design-system";
import { WorldMap, type MapArea } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  VSL_VIEWS,
  VSL_VIEW_LABELS,
  bboxProblem,
  formatAge,
  formatAsOf,
  formatCount,
  formatKn,
  MAX_LOOKUP_IDS,
  hasPosition,
  splitIds,
  type VslPayload,
  type VslPort,
  type VslRoute,
  type VslTrackPoint,
  type VslView,
  type VslVessel,
  capNotice,
  sourceHealthLine,
  trailMarkers,
  vesselKey,
  vesselLabel,
  vesselMarkers,
} from "./vsl-model";
import {
  type CircleInput,
  circleToBbox,
  destinationPortLabel,
  drawnBbox,
  drawnCircleInput,
  exactCircleParam,
  firstVesselOfRoute,
  formatCacheAge,
  formatStoreWindow,
  joinBbox,
  portKey,
  routeMapMarkers,
  routeProgressLabel,
  searchShape,
  splitBbox,
} from "./vsl-area";

interface Submitted {
  imo: string;
  mmsi: string;
  bbox: string;
  /** Exact circle as lat,lon,radius_km; empty when the area is a box. */
  circle?: string;
  query: string;
}

const EMPTY_SUBMITTED: Submitted = { imo: "", mmsi: "", bbox: "", circle: "", query: "" };

/** Port search applies while typing once the text is this long and has paused for the delay. */
const PORT_QUERY_MIN = 3;
const PORT_DEBOUNCE_MS = 600;

/** Only the parameters a view reads are sent, so a change in another view never refetches this one. */
export function buildVslParams(view: VslView, s: Submitted): Record<string, unknown> {
  switch (view) {
    case "fleet":
      return s.bbox.trim() ? { view, bbox: s.bbox.trim() } : { view };
    case "lookup":
      return { view, imo: s.imo.trim(), mmsi: s.mmsi.trim() };
    case "area":
      return s.circle
        ? { view, bbox: s.bbox.trim(), circle: s.circle }
        : { view, bbox: s.bbox.trim() };
    case "track":
      return { view, mmsi: s.mmsi.trim() };
    case "ports":
      return { view, query: s.query.trim() };
    default:
      return { view };
  }
}

function statusNotice(
  payload: VslPayload | undefined,
  view: VslView,
): { tone: "warn" | "muted"; text: string } | null {
  if (!payload) return null;
  const sourceReason = payload.sources?.find((s) => s.reason)?.reason;
  switch (payload.status) {
    case "key_missing":
      return {
        tone: "warn",
        text: payload.reason ?? "Set AISSTREAM_API_KEY to load live vessels.",
      };
    case "provider_unavailable":
      return {
        tone: "warn",
        text: `Source unavailable: ${payload.reason ?? sourceReason ?? "no reason reported"}`,
      };
    case "needs_input":
      return { tone: "muted", text: payload.reason ?? "Enter a value to search." };
    case "input_error":
      return { tone: "warn", text: payload.reason ?? "The input was not accepted." };
    case "empty":
      return {
        tone: "muted",
        text:
          view === "fleet"
            ? "No vessel has reported in the last two hours yet. Positions appear while AIS coverage is in range."
            : "Nothing matched in the local store.",
      };
    default: {
      // Stored positions can still be on screen while the live feed is off: say so, never hide it.
      const snap = payload.snapshot;
      if (snap?.status === "key_missing") {
        return {
          tone: "warn",
          text: `Live feed off: ${snap.reason ?? "AISSTREAM_API_KEY is not set"}. Showing stored positions only.`,
        };
      }
      if (snap?.status === "partial" || snap?.status === "provider_unavailable") {
        return { tone: "warn", text: `Live feed: ${snap.reason ?? snap.status}` };
      }
      return null;
    }
  }
}

export function VSLPane({ code }: FunctionPaneProps) {
  const [view, setView] = usePersistentOption<VslView>(
    "showme.vsl.view",
    VSL_VIEWS,
    "fleet",
  );
  const [draft, setDraft] = useState<Submitted>(EMPTY_SUBMITTED);
  const [applied, setApplied] = useState<Submitted>(EMPTY_SUBMITTED);
  const [formError, setFormError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [selectedPort, setSelectedPort] = useState<string | null>(null);
  const [circle, setCircle] = useState<CircleInput>({ lat: "", lon: "", radiusKm: "" });
  const [circleProblem, setCircleProblem] = useState<string | null>(null);
  /** Area view: which shape a drag on the map draws (null = panning). Not stored: drawing is a mode. */
  const [drawing, setDrawing] = useState<"rect" | "circle" | null>(null);
  /** Routes view: the destination whose vessels the map shows; null shows every route. */
  const [routeFilter, setRouteFilter] = useState<string | null>(null);

  /* Ports: the query is applied after a short pause in typing (debounced), so the geocoder is
     not called on every keystroke. The Apply button still applies at once. */
  const portQuery = draft.query.trim();
  const appliedPortQuery = applied.query.trim();
  useEffect(() => {
    if (view !== "ports" || portQuery.length < PORT_QUERY_MIN || portQuery === appliedPortQuery) {
      return;
    }
    const timer = window.setTimeout(() => {
      setApplied((a) => ({ ...a, query: portQuery }));
      setSelected(null);
    }, PORT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [view, portQuery, appliedPortQuery]);

  // Selecting a fleet vessel loads its recorded track (locally stored fixes only, never sampled).
  // This call is declared first so the view's main request stays the last one issued per render.
  const trackMmsi = view === "fleet" && selected != null ? String(selected) : null;
  const trackCall = useFunction<VslPayload>({
    code,
    params: { view: "track", mmsi: trackMmsi ?? "" },
    enabled: trackMmsi != null,
  });
  // A track belongs to the vessel it names: while the newly selected vessel's track loads, the previous
  // vessel's payload must not be shown under the new selection.
  const trackOwned = trackCall.data?.data?.mmsi === selected ? trackCall.data?.data : undefined;
  const selectedTrack: VslTrackPoint[] = trackOwned?.points ?? [];

  const params = buildVslParams(view, applied);
  const { state, data, error } = useFunction<VslPayload>({ code, params });
  const payload = data?.data;
  const asOf = payload?.as_of ?? data?.fetched_at ?? null;
  const vessels = payload?.vessels ?? [];
  const routes: VslRoute[] = payload?.routes ?? [];
  const ports: VslPort[] = payload?.ports ?? [];
  const points: VslTrackPoint[] = payload?.points ?? [];
  const notice = statusNotice(payload, view);
  const capText = capNotice(payload);
  const selectedPortRow = ports.find((p) => portKey(p) === selectedPort) ?? null;
  const areaFields = splitBbox(draft.bbox);
  const routeScope =
    view === "routes" && routeFilter ? routes.filter((r) => r.destination === routeFilter) : routes;
  const routeScopeVessels =
    view === "routes" && routeFilter ? vessels.filter((v) => v.destination === routeFilter) : vessels;
  const markers =
    view === "ports"
      ? ports.map((p, i) => ({
          id: `port-${i}`,
          lat: p.lat,
          lon: p.lon,
          label: p.name ?? "Place",
          category: p.class ?? "place",
          detail: [
            p.display_name ?? "",
            p.locode ? `UN/LOCODE ${p.locode}` : "Geocoded by OpenStreetMap",
          ].filter(Boolean),
        }))
      : view === "routes"
        ? routeMapMarkers(routeScopeVessels, routeScope)
      : view === "track"
        ? points.map((p) => ({
            id: `pt-${p.ts}`,
            lat: p.lat,
            lon: p.lon,
            label: `Fix ${p.ts}`,
            category: p.speed_band,
            heading: p.heading,
            detail: [
              `Speed: ${formatKn(p.sog)}`,
              `Heading: ${p.heading == null ? "not reported" : `${Math.round(p.heading)}°`}`,
            ],
          }))
        : [
            ...vesselMarkers(vessels),
            // The tracked vessel's recorded fixes, drawn only when the track on screen belongs to it.
            ...(view === "fleet" && selected != null && trackOwned
              ? trailMarkers(selectedTrack, selected)
              : []),
          ];
  const selectedVessel = vessels.find((v) => v.mmsi === selected) ?? null;
  /** The positions drawn as a polyline: the whole recorded track, or the selected vessel's in the fleet view. */
  const trailPoints: VslTrackPoint[] | null =
    view === "track"
      ? points
      : view === "fleet" && selectedTrack.length > 0
        ? selectedTrack
        : null;

  /** A shape drawn on the map runs the area search at once, the same as the Apply button would. */
  const onAreaDrawn = (area: MapArea) => {
    setSelected(null);
    if (area.kind === "rect") {
      const next: Submitted = { ...draft, bbox: drawnBbox(area), circle: "" };
      setFormError(null);
      setCircleProblem(null);
      setDraft(next);
      setApplied(next);
      return;
    }
    const input = drawnCircleInput(area.lat, area.lon, area.radiusKm);
    setCircle(input);
    const exact = exactCircleParam(input);
    if (exact.circle === null) {
      setFormError(exact.problem);
      return;
    }
    const box = circleToBbox(input);
    setFormError(null);
    setCircleProblem(null);
    const next: Submitted = { ...draft, bbox: box.bbox ?? draft.bbox, circle: exact.circle };
    setDraft(next);
    setApplied(next);
  };

  const searchExactCircle = () => {
    const exact = exactCircleParam(circle);
    if (exact.circle === null) {
      setCircleProblem(exact.problem);
      return;
    }
    const box = circleToBbox(circle);
    setCircleProblem(null);
    const next: Submitted = { ...draft, bbox: box.bbox ?? draft.bbox, circle: exact.circle };
    setDraft(next);
    setApplied(next);
    setSelected(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem =
      view === "area" || view === "fleet"
        ? bboxProblem(draft.bbox)
        : view === "lookup"
          ? lookupProblem(draft)
          : null;
    if (view === "track" && !splitIds(draft.mmsi, 9).valid.length) {
      setFormError("Enter one 9-digit MMSI.");
      return;
    }
    setFormError(problem);
    if (problem) return;
    setApplied({ ...draft });
    setSelected(null);
  };

  const vesselColumns: DataGridColumn<VslVessel>[] = [
    {
      key: "name",
      header: "Vessel",
      width: "24%",
      sortable: true,
      sortValue: (v) => v.name ?? "",
      render: (v) => vesselLabel(v),
    },
    {
      key: "imo",
      header: "IMO",
      width: "10%",
      sortable: true,
      sortValue: (v) => v.imo ?? 0,
      render: (v) => formatCount(v.imo),
    },
    {
      key: "mmsi",
      header: "MMSI",
      width: "12%",
      sortable: true,
      sortValue: (v) => v.mmsi ?? 0,
      render: (v) => formatCount(v.mmsi),
    },
    {
      key: "lat",
      header: "Lat",
      width: "8%",
      align: "right",
      sortable: true,
      sortValue: (v) => v.lat ?? 0,
      render: (v) => (hasPosition(v) ? v.lat.toFixed(3) : "—"),
    },
    {
      key: "lon",
      header: "Lon",
      width: "8%",
      align: "right",
      sortable: true,
      sortValue: (v) => v.lon ?? 0,
      render: (v) => (hasPosition(v) ? v.lon.toFixed(3) : "—"),
    },
    {
      key: "sog",
      header: "Speed",
      width: "9%",
      align: "right",
      sortable: true,
      sortValue: (v) => v.sog ?? -1,
      render: (v) => formatKn(v.sog),
    },
    {
      key: "destination",
      header: "Destination",
      width: "17%",
      sortable: true,
      sortValue: (v) => v.destination ?? "",
      render: (v) => v.destination ?? "—",
    },
    {
      key: "age",
      header: "Last AIS",
      width: "12%",
      sortable: true,
      sortValue: (v) => v.age_min ?? Infinity,
      render: (v) => formatAge(v.age_min),
    },
  ];
  const routeColumns: DataGridColumn<VslRoute>[] = [
    {
      key: "destination",
      header: "Destination (self-reported)",
      width: "26%",
      sortable: true,
      sortValue: (r) => r.destination,
      render: (r) => r.destination,
    },
    {
      key: "vessels",
      header: "Vessels",
      width: "9%",
      align: "right",
      sortable: true,
      sortValue: (r) => r.vessels,
      render: (r) => formatCount(r.vessels),
    },
    {
      key: "moving",
      header: "Moving",
      width: "9%",
      align: "right",
      sortable: true,
      sortValue: (r) => r.moving,
      render: (r) => formatCount(r.moving),
    },
    {
      key: "avg",
      header: "Avg speed",
      width: "12%",
      align: "right",
      sortable: true,
      sortValue: (r) => r.avg_speed_kn ?? -1,
      render: (r) => formatKn(r.avg_speed_kn),
    },
    {
      key: "port",
      header: "Destination port",
      width: "20%",
      sortable: true,
      sortValue: (r) => r.destination_port?.name ?? "",
      render: (r) => destinationPortLabel(r),
    },
    {
      key: "progress",
      header: "Progress",
      width: "12%",
      align: "right",
      render: (r) => routeProgressLabel(r),
    },
    {
      key: "show",
      header: "Map",
      width: "12%",
      align: "right",
      render: (r) => {
        const v = firstVesselOfRoute(vessels, r);
        return v ? (
          <button
            type="button"
            className="btn vsl-row-action"
            aria-label={`Select a vessel bound for ${r.destination}`}
            onClick={(e) => {
              e.stopPropagation();
              setSelected(v.mmsi);
            }}
          >
            Select vessel
          </button>
        ) : (
          "—"
        );
      },
    },
  ];
  const portColumns: DataGridColumn<VslPort>[] = [
    {
      key: "name",
      header: "Place",
      width: "35%",
      sortable: true,
      sortValue: (p) => p.name ?? "",
      render: (p) => p.name ?? "—",
    },
    { key: "class", header: "Class", width: "15%", render: (p) => p.class ?? "—" },
    { key: "type", header: "Type", width: "15%", render: (p) => p.type ?? "—" },
    {
      key: "lat",
      header: "Lat",
      width: "17%",
      align: "right",
      render: (p) => p.lat.toFixed(3),
    },
    {
      key: "lon",
      header: "Lon",
      width: "18%",
      align: "right",
      render: (p) => p.lon.toFixed(3),
    },
  ];
  const trackColumns: DataGridColumn<VslTrackPoint>[] = [
    {
      key: "ts",
      header: "Fix (UTC)",
      width: "40%",
      sortable: true,
      sortValue: (p) => p.ts,
      render: (p) => formatAsOf(p.ts),
    },
    {
      key: "lat",
      header: "Lat",
      width: "15%",
      align: "right",
      render: (p) => p.lat.toFixed(3),
    },
    {
      key: "lon",
      header: "Lon",
      width: "15%",
      align: "right",
      render: (p) => p.lon.toFixed(3),
    },
    {
      key: "sog",
      header: "Speed",
      width: "15%",
      align: "right",
      render: (p) => formatKn(p.sog),
    },
    {
      key: "heading",
      header: "Heading",
      width: "15%",
      align: "right",
      render: (p) => (p.heading == null ? "—" : `${Math.round(p.heading)}°`),
    },
  ];

  const kpis = payload?.kpis;
  const sourceLine =
    (payload?.sources ?? []).map((s) => `${s.id}: ${s.status}`).join(" · ") ||
    "AISStream, local store";
  const mapTitle =
    view === "ports"
      ? "Places"
      : view === "track"
        ? "Recorded track"
        : view === "routes"
          ? "Vessels and destination ports"
          : "Vessel positions";
  const portFromCatalogue = ports.some((p) => p.locode);
  const areaExtra =
    view === "area"
      ? ` · store window ${formatStoreWindow(payload?.store_window)} · cache age ${formatCacheAge(payload?.cache?.age_min)}`
      : "";
  const showLoading = state === "loading" && !payload;
  const health = sourceHealthLine(payload);

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Maritime"
          subtitle={`${VSL_VIEW_LABELS[view]} · as of ${formatAsOf(asOf)}${areaExtra} · ${sourceLine}`}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={payload?.status ?? null} />
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="vsl-controls">
            <SegmentedControl
              label="VIEW"
              value={view}
              options={VSL_VIEWS.map((v) => ({ value: v, label: VSL_VIEW_LABELS[v] }))}
              onChange={(v) => {
                setView(v);
                setSelected(null);
                setFormError(null);
              }}
            />
          </div>

          <form
            className="vsl-filters"
            onSubmit={submit}
            aria-label={`${VSL_VIEW_LABELS[view]} search`}
          >
            {view === "lookup" && (
              <>
                <label className="vsl-field">
                  <span>IMO numbers</span>
                  <input
                    value={draft.imo}
                    onChange={(e) => setDraft({ ...draft, imo: e.target.value })}
                    placeholder="9321483, 9123456"
                    aria-label="IMO numbers"
                  />
                </label>
                <label className="vsl-field">
                  <span>MMSI numbers</span>
                  <input
                    value={draft.mmsi}
                    onChange={(e) => setDraft({ ...draft, mmsi: e.target.value })}
                    placeholder="211000001"
                    aria-label="MMSI numbers"
                  />
                </label>
              </>
            )}
            {view === "area" && (
              <div className="vsl-draw" role="group" aria-label="Draw an area on the map">
                <button
                  type="button"
                  className="btn"
                  aria-pressed={drawing === "rect"}
                  onClick={() => setDrawing(drawing === "rect" ? null : "rect")}
                >
                  Draw rectangle
                </button>
                <button
                  type="button"
                  className="btn"
                  aria-pressed={drawing === "circle"}
                  onClick={() => setDrawing(drawing === "circle" ? null : "circle")}
                >
                  Draw circle
                </button>
                <span className="vsl-note">
                  {drawing
                    ? "Drag on the map. Releasing the pointer searches the stored positions in that shape."
                    : "Choose a shape, then drag on the map. Typed numbers below work the same way."}
                </span>
              </div>
            )}
            {view === "area" && (
              <div className="vsl-bbox-corners" role="group" aria-label="Bounding box corners">
                {(["Lat min", "Lon min", "Lat max", "Lon max"] as const).map((label, i) => (
                  <label className="vsl-field" key={label}>
                    <span>{label}</span>
                    <input
                      type="number"
                      step="any"
                      inputMode="decimal"
                      value={areaFields[i]}
                      aria-label={label}
                      onChange={(e) => {
                        const next = [...areaFields];
                        next[i] = e.target.value;
                        setDraft({ ...draft, bbox: joinBbox(next), circle: "" });
                      }}
                    />
                  </label>
                ))}
              </div>
            )}
            {(view === "area" || view === "fleet") && (
              <label className="vsl-field vsl-field--wide">
                <span>
                  {view === "area" ? "Bounding box (required)" : "Region count (optional)"}
                </span>
                <input
                  value={draft.bbox}
                  onChange={(e) => setDraft({ ...draft, bbox: e.target.value, circle: "" })}
                  placeholder="lat_min,lon_min,lat_max,lon_max"
                  aria-label="Bounding box"
                />
              </label>
            )}
            {view === "area" && (
              <details className="vsl-circle">
                <summary>Use a circle instead</summary>
                <div className="vsl-circle__fields">
                  <label className="vsl-field">
                    <span>Centre lat</span>
                    <input
                      type="number"
                      step="any"
                      value={circle.lat}
                      aria-label="Circle centre latitude"
                      onChange={(e) => setCircle({ ...circle, lat: e.target.value })}
                    />
                  </label>
                  <label className="vsl-field">
                    <span>Centre lon</span>
                    <input
                      type="number"
                      step="any"
                      value={circle.lon}
                      aria-label="Circle centre longitude"
                      onChange={(e) => setCircle({ ...circle, lon: e.target.value })}
                    />
                  </label>
                  <label className="vsl-field">
                    <span>Radius (km)</span>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={circle.radiusKm}
                      aria-label="Circle radius in km"
                      onChange={(e) => setCircle({ ...circle, radiusKm: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      const result = circleToBbox(circle);
                      if (result.bbox === null) {
                        setCircleProblem(result.problem);
                        return;
                      }
                      setCircleProblem(null);
                      setDraft({ ...draft, bbox: result.bbox, circle: "" });
                    }}
                  >
                    Use circle as box
                  </button>
                  <button type="button" className="btn" onClick={searchExactCircle}>
                    Search exact circle
                  </button>
                </div>
                {circleProblem && (
                  <div className="vsl-notice vsl-notice--warn" role="alert">
                    {circleProblem}
                  </div>
                )}
                <p className="vsl-note">
                  The box that contains the circle is searched, so vessels just outside the circle can be
                  included.
                </p>
              </details>
            )}
            {view === "track" && (
              <label className="vsl-field">
                <span>MMSI</span>
                <input
                  value={draft.mmsi}
                  onChange={(e) => setDraft({ ...draft, mmsi: e.target.value })}
                  placeholder="211000001"
                  aria-label="Track MMSI"
                />
              </label>
            )}
            {view === "ports" && (
              <label className="vsl-field vsl-field--wide">
                <span>Port or place</span>
                <input
                  value={draft.query}
                  onChange={(e) => setDraft({ ...draft, query: e.target.value })}
                  placeholder="Rotterdam"
                  aria-label="Port or place"
                />
              </label>
            )}
            {view !== "routes" && view !== "fleet" && (
              <button type="submit" className="btn">
                Apply
              </button>
            )}
            {view === "fleet" && (
              <button type="submit" className="btn">
                Apply region
              </button>
            )}
          </form>
          {formError && (
            <div className="vsl-notice vsl-notice--warn" role="alert">
              {formError}
            </div>
          )}
          {error && (
            <div className="vsl-notice vsl-notice--warn" role="alert">
              Request failed: {error.message}
            </div>
          )}
          {notice && (
            <div className={`vsl-notice vsl-notice--${notice.tone}`} role="status">
              {notice.text}
            </div>
          )}
          {(view === "fleet" || view === "routes") && capText && (
            <div className="vsl-notice vsl-notice--warn" role="note" data-testid="vsl-cap-notice">
              {capText}
            </div>
          )}

          {view === "fleet" && kpis && (
            <div className="vsl-kpis" aria-label="Fleet summary">
              <StatCard label="Loaded" value={formatCount(kpis.loaded)} />
              <StatCard label="In region" value={formatCount(kpis.in_region)} />
              <StatCard
                label="Moving"
                value={kpis.moving_known ? `${kpis.moving} of ${kpis.moving_known}` : "—"}
              />
              <StatCard label="Avg speed" value={formatKn(kpis.avg_speed_kn)} />
            </div>
          )}

          {showLoading && (
            <Empty
              title="Loading vessels"
              body="Reading the local AIS store and the live feed."
            />
          )}

          {!showLoading && (
            <WorldMap
              title={mapTitle}
              subtitle="Pins are coloured by speed band. Arrows point along the reported heading; speed and heading are in the pin detail."
              drawMode={view === "area" ? drawing : null}
              onAreaDrawn={onAreaDrawn}
              areaShape={view === "area" ? searchShape(applied.bbox, applied.circle ?? "") : null}
              trail={trailPoints}
              markers={markers}
              onSelectMarker={(id) => {
                // A port pin selects its row; a vessel pin selects the vessel. Destination and track
                // pins are not selectable, so a click on them leaves the current selection alone.
                if (view === "ports") {
                  const index = id.startsWith("port-") ? Number(id.slice(5)) : Number.NaN;
                  const port = Number.isInteger(index) ? ports[index] : undefined;
                  if (port) setSelectedPort(portKey(port));
                  return;
                }
                const v = vessels.find((x) => vesselKey(x) === id);
                if (v) setSelected(v.mmsi);
              }}
              height={360}
              source={
                view === "ports"
                  ? portFromCatalogue
                    ? "UN/LOCODE catalogue (installed file)"
                    : "OpenStreetMap Nominatim"
                  : "AISStream (live) and local AIS store"
              }
              asOf={asOf}
              exportName="vsl-map"
              emptyText={
                view === "ports"
                  ? "Search a port to place it on the map."
                  : view === "routes"
                    ? "No vessel reports a destination yet."
                    : "No vessel position to plot."
              }
              testId="vsl-map"
            />
          )}

          {selectedVessel && (
            <div className="vsl-detail" role="status" aria-label="Selected vessel">
              <strong>{vesselLabel(selectedVessel)}</strong>
              <span>
                IMO {formatCount(selectedVessel.imo)} · MMSI{" "}
                {formatCount(selectedVessel.mmsi)} · {formatKn(selectedVessel.sog)} ·{" "}
                Heading{" "}
                {selectedVessel.heading == null
                  ? "—"
                  : `${Math.round(selectedVessel.heading)}°`}{" "}
                · last AIS {formatAge(selectedVessel.age_min)}
              </span>
              <span className="u-text-mute">
                Reported destination {selectedVessel.destination?.trim() || "—"}. AIS type 5 carries no
                departure port, so none is shown.
              </span>
              <span className="u-text-mute">
                Static data cached {formatAge(selectedVessel.static_age_min)}
              </span>
            </div>
          )}

          {selectedVessel && trackMmsi != null && (
            <div className="vsl-track" data-testid="vsl-selected-track">
              {selectedTrack.length > 0 ? (
                <>
                  <div className="vsl-notice vsl-notice--muted" role="note">
                    Recorded fixes for this vessel, latest last. History starts{" "}
                    {formatAsOf(trackOwned?.history_starts ?? null)}; archived AIS history
                    is not free, so older positions are not shown.
                  </div>
                  <DataGrid
                    columns={trackColumns}
                    rows={selectedTrack.slice(-50)}
                    rowKey={(p) => p.ts}
                    density="compact"
                    ariaLabel="Selected vessel track"
                  />
                </>
              ) : (
                <div className="vsl-notice vsl-notice--muted" role="note">
                  {!trackOwned && trackCall.state !== "error"
                    ? "Loading the recorded track for this vessel."
                    : !trackOwned
                      ? "The recorded track could not be loaded for this vessel."
                      : "No fixes recorded for this vessel yet. The track fills as AIS positions arrive."}
                </div>
              )}
            </div>
          )}

          {(view === "fleet" || view === "lookup" || view === "area") &&
            (vessels.length > 0 ? (
              <DataGrid
                columns={vesselColumns}
                rows={vessels}
                rowKey={(v) => String(v.mmsi ?? v.imo ?? v.lat)}
                density="compact"
                ariaLabel="Vessels"
                defaultSortKey="name"
                onRowClick={(v) => setSelected(v.mmsi)}
              />
            ) : null)}
          {view === "lookup" && (payload?.not_found?.length ?? 0) > 0 && (
            <div className="vsl-notice vsl-notice--muted" role="status">
              Not found in the local store: {payload?.not_found?.join(", ")}
            </div>
          )}
          {view === "lookup" && (payload?.not_looked_up?.length ?? 0) > 0 && (
            <div className="vsl-notice vsl-notice--muted" role="status">
              Not looked up (over the {MAX_LOOKUP_IDS}-per-kind limit): {payload?.not_looked_up?.join(", ")}
            </div>
          )}
          {view === "routes" &&
            (routes.length > 0 ? (
              <>
              {routeFilter && (
                <div className="vsl-notice vsl-notice--muted" role="status">
                  The map shows the {routeScopeVessels.length} vessel(s) self-reported as bound for{" "}
                  {routeFilter}.{" "}
                  <button type="button" className="btn" onClick={() => setRouteFilter(null)}>
                    Show all routes
                  </button>
                </div>
              )}
              <DataGrid
                columns={routeColumns}
                rows={routes}
                rowKey={(r) => r.destination}
                density="compact"
                ariaLabel="Routes by destination"
                defaultSortKey="vessels"
                defaultSortDir="descending"
                onRowClick={(r) => setRouteFilter((cur) => (cur === r.destination ? null : r.destination))}
              />
              </>
            ) : (
              <Empty
                title="No routes yet"
                body={payload?.notes?.[0] ?? "No vessel reports a destination yet."}
              />
            ))}
          {view === "ports" && selectedPortRow && (
            <div className="vsl-detail" role="status" aria-label="Selected port">
              <strong>{selectedPortRow.name ?? "Place"}</strong>
              <span>
                {selectedPortRow.locode ? `UN/LOCODE ${selectedPortRow.locode} · ` : ""}
                {selectedPortRow.lat.toFixed(3)}, {selectedPortRow.lon.toFixed(3)}
                {selectedPortRow.country ? ` · ${selectedPortRow.country}` : ""}
              </span>
            </div>
          )}
          {view === "ports" && ports.length > 0 && (
            <DataGrid
              columns={portColumns}
              rows={ports}
              rowKey={(p) => portKey(p)}
              density="compact"
              ariaLabel="Port results"
              onRowClick={(p) => setSelectedPort(portKey(p))}
            />
          )}
          {view === "track" && points.length > 0 && (
            <>
              <div className="vsl-notice vsl-notice--muted" role="note">
                History starts {formatAsOf(payload?.history_starts ?? null)}: archived AIS
                history is not free, so only fixes recorded here are shown.
              </div>
              <DataGrid
                columns={trackColumns}
                rows={points}
                rowKey={(p) => p.ts}
                density="compact"
                ariaLabel="Track points"
              />
            </>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="as of" value={formatAsOf(asOf)} />
          {view === "fleet" && (
            <>
              <StatusSection label="source" value={health.feed} />
              <StatusSection label="last position" value={health.lastPosition} />
              <StatusSection label="records" value={health.records} />
              <StatusSection label="credits" value={health.credits} />
            </>
          )}
          {view === "area" && (
            <>
              <StatusSection label="store window" value={formatStoreWindow(payload?.store_window)} />
              <StatusSection label="cache age" value={formatCacheAge(payload?.cache?.age_min)} />
            </>
          )}
          {(payload?.notes ?? []).slice(0, 1).map((note) => (
            <StatusSection
              key={note}
              label="note"
              value={note.length > 90 ? `${note.slice(0, 89)}…` : note}
              title={note}
            />
          ))}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function lookupProblem(s: Submitted): string | null {
  const imo = splitIds(s.imo, 7);
  const mmsi = splitIds(s.mmsi, 9);
  if (!imo.valid.length && !mmsi.valid.length)
    return "Enter at least one 7-digit IMO or 9-digit MMSI.";
  if (imo.valid.length > MAX_LOOKUP_IDS)
    return `Up to ${MAX_LOOKUP_IDS} IMO numbers per lookup; you entered ${imo.valid.length}.`;
  if (mmsi.valid.length > MAX_LOOKUP_IDS)
    return `Up to ${MAX_LOOKUP_IDS} MMSI numbers per lookup; you entered ${mmsi.valid.length}.`;
  const bad = [...imo.rejected, ...mmsi.rejected];
  return bad.length ? `Not a valid IMO or MMSI: ${bad.join(", ")}` : null;
}

export default VSLPane;
