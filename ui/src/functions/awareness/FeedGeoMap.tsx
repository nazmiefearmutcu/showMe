/**
 * Where the loaded stories are: a world map of located stories, plus the keyboard list of the
 * same places.
 *
 * Each country bubble is sized by its story count (the kit's square-root scale) and coloured by
 * the mean tone of its scored stories (diverging kit ramp; a country with no scored story is
 * neutral, never tone zero). Coordinate-only stories appear as dots; clicking a dot filters the
 * list to the stories at that coordinate cell, the same as a country button does for its
 * country. The coverage line states how many stories were placed, so a thin map is explained
 * rather than hidden.
 *
 * Nearby infrastructure is looked up for one story at a time: the reader picks a located story
 * from the list and its airports, military sites, power plants and ports (OpenStreetMap, NINF)
 * appear as extra markers. Nothing is fetched until a story is picked, and the backend caches each
 * geocode, so the map never runs a lookup per row.
 *
 * FeedGeoPanel is the disclosure the NI and TOP feeds place under the signals. It is collapsed
 * by default; its label already carries the located count, so the map is discoverable without
 * opening it.
 */
import { useId, useMemo, useState } from "react";
import { useFunction } from "@/lib/useFunction";
import { WorldMap, divergingColor, useVizTheme, type MapMarker } from "@/viz";
import {
  GEO_POINT_PREFIX,
  coveragePct,
  geoKeyLabel,
  geoSummary,
  type GeoCountry,
} from "./feed-geo";
import {
  NEARBY_RADIUS_KM,
  infraMarkers,
  ninfRequestFor,
  type NinfPayload,
} from "./NearbyInfra";
import type { NewsRow } from "./news-types";

const PLACE_LIST_LIMIT = 8;
/** Stories offered in the infrastructure picker; the list stays short so the choice is deliberate. */
const INFRA_STORY_LIMIT = 40;

export interface FeedGeoMapProps {
  rows: readonly NewsRow[];
  windowLabel: string;
  /** The active entity or geo filter key (ISO2 country or "pt:<lat>,<lon>"). */
  activeEntity: string | null;
  /** Filter the list to one place. `key` is an ISO2 code or a coordinate cell key. */
  onFilter: (key: string, name: string) => void;
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
}

/** One line under the picker: what the lookup found, or the named reason it found nothing. */
function infraStatusLine(
  state: string,
  title: string,
  payload: NinfPayload | null,
  mapped: number,
): string | null {
  if (state === "idle") return null;
  if (state === "loading" || state === "refreshing") return `Looking up infrastructure around “${title}”.`;
  if (state === "error") return "Nearby infrastructure could not be loaded.";
  if (!payload) return "Nearby infrastructure returned no data.";
  if (payload.status === "provider_unavailable") {
    return `The OpenStreetMap lookup failed, so infrastructure around “${title}” is unknown, not absent. ${payload.reason ?? ""}`.trim();
  }
  if (payload.status !== "ok" && payload.status !== "no_results") {
    // no_geocode and every invalid_* status: the backend's reason names what was wrong.
    return payload.reason ?? `Nearby infrastructure for “${title}” could not be looked up.`;
  }
  const items = payload.items ?? [];
  if (items.length === 0) {
    return `No infrastructure within ${NEARBY_RADIUS_KM} km of “${title}” in OpenStreetMap.`;
  }
  const asOf = payload.as_of ? ` · as of ${payload.as_of.slice(0, 16).replace("T", " ")} UTC` : "";
  const cached = payload.cached ? " · cached" : "";
  return `${items.length} within ${NEARBY_RADIUS_KM} km of “${title}”, ${mapped} plotted. ${
    payload.attribution ?? "Source: OpenStreetMap contributors (ODbL)"
  }${asOf}${cached}`;
}

export function FeedGeoMap({ rows, windowLabel, activeEntity, onFilter }: FeedGeoMapProps) {
  const theme = useVizTheme();
  const geo = useMemo(() => geoSummary(rows), [rows]);
  const pickerId = useId();
  const [infraId, setInfraId] = useState("");

  const infraStories = useMemo(
    () => rows.filter((r) => ninfRequestFor(r).enabled).slice(0, INFRA_STORY_LIMIT),
    [rows],
  );
  const infraRow = infraStories.find((r) => r.id === infraId) ?? null;
  const infraReq = infraRow ? ninfRequestFor(infraRow) : null;
  const infra = useFunction<NinfPayload>({
    code: "NINF",
    params: infraReq?.params ?? {},
    enabled: infraReq !== null && infraReq.enabled,
  });
  const infraPayload: NinfPayload | null =
    infra.state === "ok" || infra.state === "refreshing" ? (infra.data?.data ?? null) : null;
  const infraMapped = useMemo(
    () =>
      infraPayload?.status === "ok"
        ? infraMarkers(infraPayload.items ?? [], infraPayload.center ?? infraReq?.loc ?? null)
        : [],
    [infraPayload, infraReq],
  );
  const infraLine = infraRow
    ? infraStatusLine(infra.state, infraRow.title ?? "this story", infraPayload, Math.max(0, infraMapped.filter((m) => m.id !== "story").length))
    : null;

  const markers: MapMarker[] = useMemo(() => {
    const toneColor = (tone: number | null): string =>
      tone === null ? theme.textMute : divergingColor(tone, theme);
    const out: MapMarker[] = [];
    for (const c of geo.countries) {
      if (!c.centroid) continue;
      out.push({
        id: c.iso2,
        lat: c.centroid[1],
        lon: c.centroid[0],
        label: c.name,
        value: c.count,
        color: toneColor(c.meanTone),
        detail: [
          `${c.count} ${c.count === 1 ? "story" : "stories"}`,
          c.meanTone === null
            ? "Tone: no scored stories"
            : `Mean tone ${signed(c.meanTone)}`,
        ],
      });
    }
    for (const p of geo.points) {
      out.push({
        id: `${GEO_POINT_PREFIX}${p.id}`,
        lat: p.lat,
        lon: p.lon,
        label: "Located story",
        value: p.count,
        color: toneColor(p.meanTone),
        detail: [
          `${p.count} ${p.count === 1 ? "story" : "stories"} at coordinates`,
          p.meanTone === null
            ? "Tone: no scored stories"
            : `Mean tone ${signed(p.meanTone)}`,
        ],
      });
    }
    return out;
  }, [geo, theme]);

  const allMarkers: MapMarker[] = useMemo(() => [...markers, ...infraMapped], [markers, infraMapped]);

  const activeCountry = geo.countries.find((c) => c.iso2 === activeEntity) ?? null;
  const places = geo.countries.slice(0, PLACE_LIST_LIMIT);
  const pointCount = geo.points.reduce((n, p) => n + p.count, 0);

  const select = (id: string) => {
    if (id.startsWith(GEO_POINT_PREFIX)) {
      onFilter(id, geoKeyLabel(id));
      return;
    }
    const hit = geo.countries.find((c) => c.iso2 === id);
    if (hit) onFilter(hit.iso2, hit.name);
  };

  return (
    <div className="aw-geo" data-testid="feed-geo">
      <p className="aw-mono aw-muted aw-geo__coverage">
        Located {geo.located} of {geo.total} stories ({coveragePct(geo)}) in {windowLabel}.
        {geo.total > geo.located
          ? " Stories without a country or coordinates are not placed."
          : null}
      </p>
      {infraStories.length > 0 ? (
        <div className="aw-geo__infra">
          <label className="aw-mono aw-muted" htmlFor={pickerId}>
            Nearby infrastructure for
          </label>{" "}
          <select
            id={pickerId}
            className="aw-geo__infra-select"
            value={infraId}
            onChange={(e) => setInfraId(e.target.value)}
          >
            <option value="">None, no lookup</option>
            {infraStories.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
          </select>
          {infraLine ? (
            <p className="aw-drawer__empty aw-mono" role="status" data-testid="feed-geo-infra-status">
              {infraLine}
            </p>
          ) : null}
        </div>
      ) : null}
      {allMarkers.length === 0 ? (
        <p className="aw-drawer__empty">
          {geo.total === 0
            ? "No stories loaded, so there is nothing to place."
            : `None of the ${geo.total} stories names a country or carries coordinates.`}
        </p>
      ) : (
        <>
          <WorldMap
            markers={allMarkers}
            highlight={activeCountry?.iso3 ?? null}
            onSelectMarker={select}
            height={260}
            source="Awareness news, loaded stories"
            asOf={windowLabel}
            exportName="feed-geography"
            valueLabel="Stories"
            emptyText="No located stories to plot."
            testId="feed-geo-map"
            note={
              pointCount > 0
                ? `${pointCount} stories carry coordinates; their dots filter the list to that spot.`
                : null
            }
          />
          <ul className="aw-feed-summary__list" aria-label={`Places in ${windowLabel}`}>
            {places.map((c: GeoCountry) => (
              <li key={c.iso2}>
                <button
                  type="button"
                  className="aw-chip aw-chip--filter"
                  aria-pressed={activeEntity === c.iso2}
                  onClick={() => onFilter(c.iso2, c.name)}
                >
                  {c.name} <span className="aw-mono tabular-nums">{c.count}</span>
                  {c.meanTone === null ? null : (
                    <span
                      className="aw-mono tabular-nums"
                      title="Mean tone of the scored stories"
                    >
                      {" "}
                      {signed(c.meanTone)}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Collapsed disclosure for the feed: the label carries the located share before it opens. */
export function FeedGeoPanel(props: FeedGeoMapProps) {
  const [open, setOpen] = useState(false);
  const geo = useMemo(() => geoSummary(props.rows), [props.rows]);
  return (
    <section className="aw-feed-geo-panel" aria-label="News geography">
      <button
        type="button"
        className="aw-link aw-linkbtn aw-feed-summary__toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        Where the stories are {open ? "▴" : "▾"}
        <span className="aw-mono">
          {" "}
          {geo.located} of {geo.total} located ({coveragePct(geo)}), {props.windowLabel}
        </span>
      </button>
      {open ? <FeedGeoMap {...props} /> : null}
    </section>
  );
}
