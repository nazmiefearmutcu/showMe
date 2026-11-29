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
import { useState, type FormEvent } from "react";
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
import { WorldMap } from "@/viz";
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
  hasPosition,
  splitIds,
  type VslPayload,
  type VslPort,
  type VslRoute,
  type VslTrackPoint,
  type VslView,
  type VslVessel,
  vesselKey,
  vesselLabel,
  vesselMarkers,
} from "./vsl-model";

interface Submitted {
  imo: string;
  mmsi: string;
  bbox: string;
  query: string;
}

const EMPTY_SUBMITTED: Submitted = { imo: "", mmsi: "", bbox: "", query: "" };

/** Only the parameters a view reads are sent, so a change in another view never refetches this one. */
export function buildVslParams(view: VslView, s: Submitted): Record<string, unknown> {
  switch (view) {
    case "fleet":
      return s.bbox.trim() ? { view, bbox: s.bbox.trim() } : { view };
    case "lookup":
      return { view, imo: s.imo.trim(), mmsi: s.mmsi.trim() };
    case "area":
      return { view, bbox: s.bbox.trim() };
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

  // Selecting a fleet vessel loads its recorded track (locally stored fixes only, never sampled).
  // This call is declared first so the view's main request stays the last one issued per render.
  const trackMmsi = view === "fleet" && selected != null ? String(selected) : null;
  const trackCall = useFunction<VslPayload>({
    code,
    params: { view: "track", mmsi: trackMmsi ?? "" },
    enabled: trackMmsi != null,
  });
  const selectedTrack: VslTrackPoint[] = trackCall.data?.data?.points ?? [];

  const params = buildVslParams(view, applied);
  const { state, data, error } = useFunction<VslPayload>({ code, params });
  const payload = data?.data;
  const asOf = payload?.as_of ?? data?.fetched_at ?? null;
  const vessels = payload?.vessels ?? [];
  const routes: VslRoute[] = payload?.routes ?? [];
  const ports: VslPort[] = payload?.ports ?? [];
  const points: VslTrackPoint[] = payload?.points ?? [];
  const notice = statusNotice(payload, view);
  const markers =
    view === "ports"
      ? ports.map((p, i) => ({
          id: `port-${i}`,
          lat: p.lat,
          lon: p.lon,
          label: p.name ?? "Place",
          category: p.class ?? "place",
          detail: [p.display_name ?? "", "Geocoded by OpenStreetMap"].filter(Boolean),
        }))
      : view === "track"
        ? points.map((p) => ({
            id: `pt-${p.ts}`,
            lat: p.lat,
            lon: p.lon,
            label: `Fix ${p.ts}`,
            category: p.speed_band,
            detail: [
              `Speed: ${formatKn(p.sog)}`,
              `Heading: ${p.heading == null ? "not reported" : `${Math.round(p.heading)}°`}`,
            ],
          }))
        : vesselMarkers(vessels);
  const selectedVessel = vessels.find((v) => v.mmsi === selected) ?? null;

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
      width: "40%",
      sortable: true,
      sortValue: (r) => r.destination,
      render: (r) => r.destination,
    },
    {
      key: "vessels",
      header: "Vessels",
      width: "15%",
      align: "right",
      sortable: true,
      sortValue: (r) => r.vessels,
      render: (r) => formatCount(r.vessels),
    },
    {
      key: "moving",
      header: "Moving",
      width: "15%",
      align: "right",
      sortable: true,
      sortValue: (r) => r.moving,
      render: (r) => formatCount(r.moving),
    },
    {
      key: "avg",
      header: "Avg speed",
      width: "15%",
      align: "right",
      sortable: true,
      sortValue: (r) => r.avg_speed_kn ?? -1,
      render: (r) => formatKn(r.avg_speed_kn),
    },
    {
      key: "progress",
      header: "Progress",
      width: "15%",
      align: "right",
      render: () => "—",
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
  const showMap = view !== "routes";
  const mapTitle =
    view === "ports" ? "Places" : view === "track" ? "Recorded track" : "Vessel positions";
  const showLoading = state === "loading" && !payload;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Maritime"
          subtitle={`${VSL_VIEW_LABELS[view]} · as of ${formatAsOf(asOf)} · ${sourceLine}`}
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
            {(view === "area" || view === "fleet") && (
              <label className="vsl-field vsl-field--wide">
                <span>
                  {view === "area" ? "Bounding box (required)" : "Region count (optional)"}
                </span>
                <input
                  value={draft.bbox}
                  onChange={(e) => setDraft({ ...draft, bbox: e.target.value })}
                  placeholder="lat_min,lon_min,lat_max,lon_max"
                  aria-label="Bounding box"
                />
              </label>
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

          {showMap && !showLoading && (
            <WorldMap
              title={mapTitle}
              subtitle="Pins are coloured by speed band. Heading and speed are in the pin detail."
              markers={markers}
              onSelectMarker={(id) => {
                const v = vessels.find((x) => vesselKey(x) === id);
                setSelected(v?.mmsi ?? null);
              }}
              height={360}
              source={
                view === "ports"
                  ? "OpenStreetMap Nominatim"
                  : "AISStream (live) and local AIS store"
              }
              asOf={asOf}
              exportName="vsl-map"
              emptyText={
                view === "ports"
                  ? "Search a port to place it on the map."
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
            </div>
          )}

          {selectedVessel && trackMmsi != null && (
            <div className="vsl-track" data-testid="vsl-selected-track">
              {selectedTrack.length > 0 ? (
                <>
                  <div className="vsl-notice vsl-notice--muted" role="note">
                    Recorded fixes for this vessel, latest last. History starts{" "}
                    {formatAsOf(trackCall.data?.data?.history_starts ?? null)}; archived AIS history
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
                  {trackCall.state === "loading" || trackCall.state === "idle"
                    ? "Loading the recorded track for this vessel."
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
          {view === "routes" &&
            (routes.length > 0 ? (
              <DataGrid
                columns={routeColumns}
                rows={routes}
                rowKey={(r) => r.destination}
                density="compact"
                ariaLabel="Routes by destination"
                defaultSortKey="vessels"
                defaultSortDir="descending"
              />
            ) : (
              <Empty
                title="No routes yet"
                body={payload?.notes?.[0] ?? "No vessel reports a destination yet."}
              />
            ))}
          {view === "ports" && ports.length > 0 && (
            <DataGrid
              columns={portColumns}
              rows={ports}
              rowKey={(p) => `${p.lat},${p.lon},${p.name}`}
              density="compact"
              ariaLabel="Port results"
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
  const bad = [...imo.rejected, ...mmsi.rejected];
  return bad.length ? `Not a valid IMO or MMSI: ${bad.join(", ")}` : null;
}

export default VSLPane;
