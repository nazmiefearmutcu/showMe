/**
 * GEO — Geopolitical Events Map.
 *
 * A world map of geopolitical events built on the viz kit WorldMap. Countries
 * are shaded by their event count; geocoded places (GDELT event export) and conflict
 * events (ACLED, when a free key is configured) sit at their own coordinates;
 * country-level headlines sit at the country centroid and say so.
 *
 * Layout: filter bar (window, category, country and city with autocomplete,
 * keyword, Apply), KPI tiles, the map, then one Segmented group for Events /
 * Hotspots / Sources so nothing stacks. Map and table selection are linked.
 *
 * The text filters are a submitted snapshot: typing does not refetch, Apply
 * does. Auto-refresh is opt-in (5 minutes) and keeps the map view because the
 * same WorldMap instance stays mounted.
 *
 * Honesty: every panel names its source and as-of; a missing key or a failed
 * upstream is named in the Sources tab and in the notice line; nothing is sampled.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { BarChart, WorldMap, downloadCsv } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import "./GEO.css";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  DEFAULT_FILTERS,
  GEO_AUTO_REFRESH_MS,
  GEO_CATEGORIES,
  GEO_CATEGORY_LABELS,
  GEO_CSV_HEADER,
  GEO_WINDOWS,
  buildCentroids,
  buildMapMarkers,
  countryOptions,
  countryValues,
  eventsCsvRows,
  formatAsOf,
  formatShare,
  formatWhen,
  markerId,
  normalizeFilters,
  parseMarkerId,
  precisionLabel,
  rankHotspots,
  safeHttpUrl,
  sourceLabel,
  sourceNotice,
  type GeoCategory,
  type GeoEvent,
  type GeoFilters,
  type GeoHotspot,
  type GeoLocation,
  type GeoPayload,
  type GeoWindow,
} from "./geo-model";

type Tab = "events" | "places" | "hotspots" | "sources";
const TABS: readonly Tab[] = ["events", "places", "hotspots", "sources"] as const;
const TAB_LABEL: Record<Tab, string> = {
  events: "Events",
  places: "Places",
  hotspots: "Hotspots",
  sources: "Sources",
};

function signed(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(digits)}`;
}
const AUTO_OPTIONS = ["off", "on"] as const;

export function GEOPane({ code }: FunctionPaneProps) {
  const [windowValue, setWindowValue] = usePersistentOption<GeoWindow>(
    "showme.geo.window",
    GEO_WINDOWS,
    DEFAULT_FILTERS.window,
  );
  const [categoryValue, setCategoryValue] = usePersistentOption<GeoCategory>(
    "showme.geo.category",
    GEO_CATEGORIES,
    DEFAULT_FILTERS.category,
  );
  const [autoValue, setAutoValue] = usePersistentOption<(typeof AUTO_OPTIONS)[number]>(
    "showme.geo.autorefresh",
    AUTO_OPTIONS,
    "on",
  );
  const [pickedTab, setTab] = useState<Tab | null>(null);
  // Text filters: typed in `draft`, submitted to `applied` on Apply.
  const [draft, setDraft] = useState({ country: "", city: "", keyword: "" });
  const [applied, setApplied] = useState({ country: "", city: "", keyword: "" });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sparkCountry, setSparkCountry] = useState<string | null>(null);

  const filters: GeoFilters = normalizeFilters({
    window: windowValue,
    category: categoryValue,
    ...applied,
  });
  const autoOn = autoValue === "on";

  // The shared live policy has no timer for GEO, so the opt-in refresh is driven here. The
  // map stays mounted across refreshes, so the camera position is kept.
  const { state, data, error, refetch } = useFunction<GeoPayload>({
    code,
    params: { ...filters },
    autoRefreshMs: false,
  });
  // The timer reads refetch through a ref so a new callback identity never restarts it.
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  }, [refetch]);
  useEffect(() => {
    if (!autoOn) return undefined;
    const timer = window.setInterval(() => refetchRef.current(), GEO_AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [autoOn]);

  const payload = data?.data;
  const status = payload?.status ?? null;
  const events = useMemo<GeoEvent[]>(() => payload?.events ?? [], [payload]);
  const locations = useMemo<GeoLocation[]>(() => payload?.locations ?? [], [payload]);
  const hotspots = useMemo<GeoHotspot[]>(
    () => rankHotspots(payload?.hotspots ?? []),
    [payload],
  );
  const sources = useMemo(() => payload?.sources ?? [], [payload]);
  const kpis = payload?.kpis ?? null;

  const centroids = useMemo(() => buildCentroids(hotspots.map((h) => h.iso2)), [hotspots]);
  const values = useMemo(
    () => countryValues(hotspots, payload?.country_counts),
    [hotspots, payload],
  );
  const markers = useMemo(
    () => buildMapMarkers(events, locations, hotspots, centroids),
    [events, locations, hotspots, centroids],
  );
  const countryChoices = useMemo(() => countryOptions(), []);
  const cityChoices = useMemo(
    () =>
      [
        ...new Set(locations.map((l) => l.name).filter((n): n is string => Boolean(n))),
      ].slice(0, 200),
    [locations],
  );

  const selectedEvent = useMemo<GeoEvent | null>(() => {
    const parsed = selectedKey ? parseMarkerId(selectedKey) : null;
    if (!parsed || parsed.kind !== "evt") return null;
    return events.find((e) => e.id === parsed.key) ?? null;
  }, [events, selectedKey]);
  const selectedLocation = useMemo<GeoLocation | null>(() => {
    const parsed = selectedKey ? parseMarkerId(selectedKey) : null;
    if (!parsed || parsed.kind !== "loc") return null;
    return locations.find((l) => l.id === parsed.key) ?? null;
  }, [locations, selectedKey]);
  const selectedCountry = useMemo<GeoHotspot | null>(() => {
    const parsed = selectedKey ? parseMarkerId(selectedKey) : null;
    if (!parsed || parsed.kind !== "country") return null;
    return hotspots.find((h) => h.iso2.toUpperCase() === parsed.key.toUpperCase()) ?? null;
  }, [hotspots, selectedKey]);

  const sparkHotspot = useMemo<GeoHotspot | null>(() => {
    if (sparkCountry) {
      const hit = hotspots.find((h) => h.iso2 === sparkCountry);
      if (hit) return hit;
    }
    return hotspots[0] ?? null;
  }, [hotspots, sparkCountry]);

  const notices = useMemo(() => {
    const out: string[] = [...(data?.warnings ?? [])];
    if (payload?.reason && !out.includes(payload.reason)) out.push(payload.reason);
    for (const note of payload?.notes ?? []) if (!out.includes(note)) out.push(note);
    return out;
  }, [data, payload]);

  const asOf = payload?.as_of ?? data?.fetched_at ?? null;
  const sourceLine = sources.length
    ? sources.map((s) => sourceLabel(s.id)).join(" · ")
    : "GDELT DOC · GDELT events · ACLED (optional key)";

  const submitFilters = (e: FormEvent) => {
    e.preventDefault();
    setApplied({
      country: draft.country.trim(),
      city: draft.city.trim(),
      keyword: draft.keyword.trim(),
    });
    setSelectedKey(null);
  };

  const exportCsv = () => {
    downloadCsv(`geo-events-${filters.window}`, GEO_CSV_HEADER, eventsCsvRows(events), {
      source: "GDELT DOC (country tags), GDELT event export (places, last 2 h), ACLED (when configured)",
      asOf,
      note: `window ${filters.window}; category ${filters.category}; ${events.length} rows shown`,
    });
  };

  // Until the user picks a view, open on Places when there are no headline
  // rows but the event export has pins (e.g. GDELT DOC rate limited).
  const tab: Tab =
    pickedTab ?? (events.length === 0 && locations.length > 0 ? "places" : "events");

  const selectMarker = (id: string) => {
    setSelectedKey(id);
    const parsed = parseMarkerId(id);
    if (parsed?.kind === "country") setSparkCountry(parsed.key.toUpperCase());
  };

  const eventColumns: DataGridColumn<GeoEvent>[] = [
    {
      key: "title",
      header: "Headline",
      width: "38%",
      sortable: true,
      sortValue: (r) => r.title ?? "",
      render: (r) => (
        <span>
          {r.title || "—"}
          {r.summary ? <span className="u-muted"> — {r.summary.slice(0, 120)}</span> : null}
        </span>
      ),
    },
    {
      key: "category",
      header: "Category",
      sortable: true,
      sortValue: (r) => r.category ?? "",
      render: (r) => GEO_CATEGORY_LABELS[r.category ?? "other"] ?? r.category ?? "—",
    },
    {
      key: "country",
      header: "Country",
      sortable: true,
      sortValue: (r) => r.country_names?.[0] ?? r.countries?.[0] ?? "",
      render: (r) =>
        r.country_names?.length
          ? r.country_names.join(", ")
          : r.countries.join(", ") || "—",
    },
    {
      key: "when",
      header: "When (UTC)",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.when_utc ?? "",
      render: (r) => formatWhen(r.when_utc),
    },
    {
      key: "precision",
      header: "Precision",
      sortable: true,
      sortValue: (r) => r.precision ?? "",
      render: (r) => precisionLabel(r.precision),
    },
    {
      key: "source",
      header: "Source",
      sortable: true,
      sortValue: (r) => r.source ?? "",
      render: (r) => {
        const href = safeHttpUrl(r.url);
        return href ? (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {r.publisher || r.source || "link"}
          </a>
        ) : (
          r.publisher || r.source || "—"
        );
      },
    },
  ];

  const placeColumns: DataGridColumn<GeoLocation>[] = [
    {
      key: "name",
      header: "Place",
      width: "30%",
      sortable: true,
      sortValue: (r) => r.name ?? "",
      render: (r) => r.name || "Unnamed place",
    },
    {
      key: "event_type",
      header: "Main event type",
      sortable: true,
      sortValue: (r) => r.event_type ?? "",
      render: (r) =>
        r.event_type
          ? `${r.event_type} · ${GEO_CATEGORY_LABELS[(r.category ?? "other") as keyof typeof GEO_CATEGORY_LABELS] ?? r.category}`
          : "—",
    },
    {
      key: "count",
      header: "Events",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.count ?? -1,
      render: (r) => (r.count == null ? "—" : r.count.toLocaleString()),
    },
    {
      key: "mentions",
      header: "Mentions",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.mentions ?? -1,
      render: (r) => (r.mentions == null ? "—" : r.mentions.toLocaleString()),
    },
    {
      key: "goldstein",
      header: "Goldstein",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.goldstein ?? 0,
      render: (r) => signed(r.goldstein),
    },
    {
      key: "tone",
      header: "Tone",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.tone ?? 0,
      render: (r) => signed(r.tone),
    },
    {
      key: "when",
      header: "Newest (UTC)",
      numeric: true,
      sortable: true,
      sortValue: (r) => r.when_utc ?? "",
      render: (r) => formatWhen(r.when_utc),
    },
    {
      key: "source",
      header: "Top source",
      sortable: false,
      render: (r) => {
        const href = safeHttpUrl(r.url);
        if (!href) return "—";
        let host = "link";
        try {
          host = new URL(href).hostname.replace(/^www\./, "");
        } catch {
          /* keep "link" */
        }
        return (
          <a href={href} target="_blank" rel="noreferrer noopener">
            {host}
          </a>
        );
      },
    },
  ];

  const hotspotColumns: DataGridColumn<GeoHotspot>[] = [
    {
      key: "name",
      header: "Country",
      sortable: true,
      sortValue: (h) => h.name,
      render: (h) => h.name,
    },
    {
      key: "count",
      header: "Events",
      numeric: true,
      sortable: true,
      sortValue: (h) => h.count,
      render: (h) => h.count.toLocaleString(),
    },
    {
      key: "undated",
      header: "Undated",
      numeric: true,
      sortable: true,
      sortValue: (h) => h.undated,
      render: (h) => h.undated.toLocaleString(),
    },
  ];

  const hasData = events.length > 0 || locations.length > 0;
  const showEmpty =
    status === "provider_unavailable" ||
    status === "input_error" ||
    (status === "empty" && !hasData);

  const emptyTitle =
    status === "provider_unavailable"
      ? "No geopolitical feed answered"
      : status === "input_error"
        ? "Filter not accepted"
        : "No events match these filters";
  const emptyBody =
    status === "provider_unavailable"
      ? (payload?.next_actions ?? []).join(" ") ||
        "GDELT is unreachable or rate limited. Nothing is shown in its place."
      : status === "input_error"
        ? (payload?.reason ?? "Check the window and category.")
        : "Widen the window or clear the filters.";

  const selectedCard = selectedEvent ? (
    <article className="geo-detail" aria-label="Selected event">
      <strong>{selectedEvent.title || "Event"}</strong>
      <span className="u-muted">
        {GEO_CATEGORY_LABELS[selectedEvent.category ?? "other"] ?? "Other"} ·{" "}
        {formatWhen(selectedEvent.when_utc)} · {precisionLabel(selectedEvent.precision)}
      </span>
      {selectedEvent.summary ? <p>{selectedEvent.summary}</p> : null}
      {safeHttpUrl(selectedEvent.url) ? (
        <a href={safeHttpUrl(selectedEvent.url) ?? undefined} target="_blank" rel="noreferrer noopener">
          Open source
        </a>
      ) : null}
    </article>
  ) : selectedLocation ? (
    <article className="geo-detail" aria-label="Selected place">
      <strong>{selectedLocation.name || "Place"}</strong>
      <span className="u-muted">
        {selectedLocation.count == null
          ? "Event count not reported"
          : `${selectedLocation.count} event${selectedLocation.count === 1 ? "" : "s"}`}
        {selectedLocation.event_type ? ` · mostly ${selectedLocation.event_type.toLowerCase()}` : ""}
        {selectedLocation.mentions != null ? ` · ${selectedLocation.mentions} mentions` : ""}
        {selectedLocation.goldstein != null ? ` · Goldstein ${signed(selectedLocation.goldstein)}` : ""}
        {selectedLocation.tone != null ? ` · tone ${signed(selectedLocation.tone)}` : ""}
        {" "}· GDELT event export, last 2 h
      </span>
      {safeHttpUrl(selectedLocation.url) ? (
        <a href={safeHttpUrl(selectedLocation.url) ?? undefined} target="_blank" rel="noreferrer noopener">
          Open source
        </a>
      ) : null}
    </article>
  ) : selectedCountry ? (
    <article className="geo-detail" aria-label="Selected country">
      <strong>{selectedCountry.name}</strong>
      <span className="u-muted">
        {selectedCountry.count} country-level events · {selectedCountry.undated} undated ·
        placed at the country centroid
      </span>
    </article>
  ) : null;

  const eventsTab = (
    <>
      {selectedCard}
      <DataGrid
        columns={eventColumns}
        rows={events}
        rowKey={(r) => r.id}
        density="compact"
        ariaLabel="Geopolitical events"
        defaultSortKey="when"
        defaultSortDir="descending"
        rowClassName={(r) => (selectedEvent?.id === r.id ? "geo-row-selected" : undefined)}
        onRowClick={(r) => setSelectedKey(markerId("evt", r.id))}
      />
    </>
  );

  const placesTab = (
    <>
      {selectedCard}
      <DataGrid
        columns={placeColumns}
        rows={locations}
        rowKey={(r) => r.id}
        density="compact"
        ariaLabel="Event places"
        defaultSortKey="count"
        defaultSortDir="descending"
        empty="No geocoded places in the last two hours for this category."
        rowClassName={(r) => (selectedLocation?.id === r.id ? "geo-row-selected" : undefined)}
        onRowClick={(r) => setSelectedKey(markerId("loc", r.id))}
      />
    </>
  );

  const hotspotsTab = (
    <div className="geo-hotspots">
      {selectedCard}
      <DataGrid
        columns={hotspotColumns}
        rows={hotspots}
        rowKey={(h) => h.iso2}
        density="compact"
        ariaLabel="Country hotspots"
        defaultSortKey="count"
        defaultSortDir="descending"
        rowClassName={(h) =>
          sparkHotspot?.iso2 === h.iso2 ? "geo-row-selected" : undefined
        }
        onRowClick={(h) => {
          setSparkCountry(h.iso2);
          setSelectedKey(markerId("country", h.iso2));
        }}
      />
      {sparkHotspot ? (
        <BarChart
          title={`Daily events — ${sparkHotspot.name}`}
          subtitle={
            sparkHotspot.bucket === "hour" ? "Hourly buckets, UTC" : "Daily buckets, UTC"
          }
          categories={sparkHotspot.sparkline.map((p) => p.t)}
          series={[
            {
              id: "count",
              label: "Events",
              values: sparkHotspot.sparkline.map((p) => p.count),
            },
          ]}
          showValues="never"
          height={160}
          source="GDELT DOC (country tags)"
          asOf={asOf}
          emptyText="No dated events for this country in the window."
          exportName={`geo-hotspot-${sparkHotspot.iso2}`}
        />
      ) : null}
    </div>
  );

  const sourcesTab = (
    <div className="geo-sources">
      <ul>
        {sources.map((s) => (
          <li key={s.id}>{sourceNotice(s)}</li>
        ))}
      </ul>
      {payload?.acled?.status === "key_missing" ? (
        <p className="u-muted">{payload.acled.reason}</p>
      ) : null}
      {payload?.methodology ? <p className="u-muted">{payload.methodology}</p> : null}
    </div>
  );

  const tabBody =
    tab === "events"
      ? eventsTab
      : tab === "places"
        ? placesTab
        : tab === "hotspots"
          ? hotspotsTab
          : sourcesTab;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Geopolitical Events Map"
          subtitle={`${filters.window} window · ${GEO_CATEGORY_LABELS[filters.category]} · as of ${formatAsOf(asOf)} · ${sourceLine}`}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={status} />
              <button
                type="button"
                className="btn"
                onClick={exportCsv}
                disabled={events.length === 0}
                title="Download the event table as CSV"
              >
                CSV
              </button>
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <form className="geo-filters" onSubmit={submitFilters} aria-label="Event filters">
            <SegmentedControl
              label="WINDOW"
              value={windowValue}
              options={GEO_WINDOWS.map((w) => ({ value: w, label: w }))}
              onChange={(v) => {
                setWindowValue(v);
                setSelectedKey(null);
              }}
            />
            <label className="geo-field">
              <span>Category</span>
              <select
                value={categoryValue}
                onChange={(e) => {
                  setCategoryValue(e.target.value as GeoCategory);
                  setSelectedKey(null);
                }}
              >
                {GEO_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {GEO_CATEGORY_LABELS[c]}
                  </option>
                ))}
              </select>
            </label>
            <label className="geo-field">
              <span>Country</span>
              <input
                list="geo-country-list"
                value={draft.country}
                placeholder="e.g. TR or Turkey"
                onChange={(e) => setDraft((d) => ({ ...d, country: e.target.value }))}
              />
              <datalist id="geo-country-list">
                {countryChoices.map((c) => (
                  <option key={c.iso2} value={c.name}>
                    {c.iso2}
                  </option>
                ))}
              </datalist>
            </label>
            <label className="geo-field">
              <span>City</span>
              <input
                list="geo-city-list"
                value={draft.city}
                placeholder="place name"
                onChange={(e) => setDraft((d) => ({ ...d, city: e.target.value }))}
              />
              <datalist id="geo-city-list">
                {cityChoices.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </label>
            <label className="geo-field">
              <span>Keyword</span>
              <input
                value={draft.keyword}
                placeholder="optional"
                onChange={(e) => setDraft((d) => ({ ...d, keyword: e.target.value }))}
              />
            </label>
            <button type="submit" className="btn">
              Apply
            </button>
            <label className="geo-field geo-field--inline">
              <input
                type="checkbox"
                checked={autoOn}
                onChange={(e) => setAutoValue(e.target.checked ? "on" : "off")}
              />
              <span>Live · every 5 min</span>
            </label>
          </form>

          {notices.length > 0 ? (
            <div role="note" aria-label="GEO notices" className="geo-notices">
              {notices.map((n, i) => (
                <span key={i}>{n}</span>
              ))}
            </div>
          ) : null}

          {error && state === "error" ? (
            <div role="alert" className="geo-notices">
              {error.message}
            </div>
          ) : null}

          <section className="geo-kpis" aria-label="Event statistics">
            <StatCard
              label="Events"
              value={kpis ? kpis.events.toLocaleString() : "—"}
              caption={`window ${filters.window}`}
            />
            <StatCard
              label="Geocoded"
              value={formatShare(kpis?.geocoded_share)}
              caption={
                kpis
                  ? `${kpis.geocoded_events} of ${kpis.events} events · ${kpis.country_level_events} country-level`
                  : "no events yet"
              }
            />
            <StatCard
              label="Countries"
              value={kpis ? kpis.countries.toLocaleString() : "—"}
              caption="with a tagged event"
            />
            <StatCard
              label="Places"
              value={kpis ? kpis.locations.toLocaleString() : "—"}
              caption="GDELT events · last 2 h"
            />
          </section>

          {showEmpty ? (
            <Empty title={emptyTitle} body={emptyBody} />
          ) : (
            <>
              <WorldMap
                title="Events by country"
                subtitle="Shading: country event count. Pins: geocoded places and events; centroid pins are country-level."
                values={values}
                keyBy="iso2"
                markers={markers}
                onSelectMarker={selectMarker}
                onSelectCountry={(key) => {
                  const iso = key.toUpperCase();
                  if (values[iso] != null) selectMarker(markerId("country", iso));
                }}
                height={380}
                source="GDELT DOC, GDELT events, ACLED (when configured)"
                asOf={asOf}
                exportName="geo-map"
                emptyText="No country or point has events in this window."
                testId="geo-map"
              />

              <div className="geo-tabs" role="group" aria-label="GEO detail views">
                <SegmentedControl
                  label="VIEW"
                  value={tab}
                  options={TABS.map((t) => ({
                    value: t,
                    label:
                      t === "events"
                        ? `${TAB_LABEL.events} ${events.length}`
                        : t === "places"
                          ? `${TAB_LABEL.places} ${locations.length}`
                          : TAB_LABEL[t],
                  }))}
                  onChange={(t) => setTab(t)}
                />
              </div>
              {tabBody}
            </>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="window" value={filters.window} tone="accent" />
          <StatusDivider />
          <StatusSection label="events" value={events.length} />
          <StatusDivider />
          <StatusSection label="places" value={locations.length} />
          <StatusDivider />
          <StatusSection label="as of" value={formatAsOf(asOf)} />
          <StatusDivider />
          <StatusSection label="auto" value={autoOn ? "5 min" : "off"} />
          <StatusDivider />
          <Pill
            tone={sources.some((s) => s.status === "error") ? "warn" : "neutral"}
            variant="soft"
          >
            {sources.filter((s) => s.status === "ok").length} of {sources.length || 0}{" "}
            sources
          </Pill>
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default GEOPane;
