/**
 * Where the loaded stories are: a world map of located stories, plus the keyboard list of the
 * same places.
 *
 * Each country bubble is sized by its story count (the kit's square-root scale) and coloured by
 * the mean tone of its scored stories (diverging kit ramp; a country with no scored story is
 * neutral, never tone zero). Coordinate-only stories appear as unlabelled dots and cannot be
 * filtered by place. The coverage line states how many stories were placed, so a thin map is
 * explained rather than hidden. Clicking a bubble or a place button filters the list through
 * the same entity filter the summary uses.
 */
import { useMemo } from "react";
import { WorldMap, divergingColor, useVizTheme, type MapMarker } from "@/viz";
import { coveragePct, geoSummary, type GeoCountry } from "./feed-geo";
import type { NewsRow } from "./news-types";

const POINT_PREFIX = "pt:";
const PLACE_LIST_LIMIT = 8;

export interface FeedGeoMapProps {
  rows: readonly NewsRow[];
  windowLabel: string;
  activeEntity: string | null;
  onCountry: (iso2: string, name: string) => void;
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
}

export function FeedGeoMap({
  rows,
  windowLabel,
  activeEntity,
  onCountry,
}: FeedGeoMapProps) {
  const theme = useVizTheme();
  const geo = useMemo(() => geoSummary(rows), [rows]);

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
        id: `${POINT_PREFIX}${p.id}`,
        lat: p.lat,
        lon: p.lon,
        label: "Located story",
        value: p.count,
        color: toneColor(p.meanTone),
        detail: [`${p.count} ${p.count === 1 ? "story" : "stories"} at coordinates`],
      });
    }
    return out;
  }, [geo, theme]);

  const activeCountry = geo.countries.find((c) => c.iso2 === activeEntity) ?? null;
  const places = geo.countries.slice(0, PLACE_LIST_LIMIT);
  const pointCount = geo.points.reduce((n, p) => n + p.count, 0);

  const select = (id: string) => {
    if (id.startsWith(POINT_PREFIX)) return;
    const hit = geo.countries.find((c) => c.iso2 === id);
    if (hit) onCountry(hit.iso2, hit.name);
  };

  return (
    <div className="aw-geo" data-testid="feed-geo">
      <p className="aw-mono aw-muted aw-geo__coverage">
        Located {geo.located} of {geo.total} stories ({coveragePct(geo)}) in {windowLabel}.
        {geo.total > geo.located
          ? " Stories without a country or coordinates are not placed."
          : null}
      </p>
      {markers.length === 0 ? (
        <p className="aw-drawer__empty">
          {geo.total === 0
            ? "No stories loaded, so there is nothing to place."
            : `None of the ${geo.total} stories names a country or carries coordinates.`}
        </p>
      ) : (
        <>
          <WorldMap
            markers={markers}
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
                ? `${pointCount} stories carry coordinates; they are shown as dots and cannot be filtered by place.`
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
                  onClick={() => onCountry(c.iso2, c.name)}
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
