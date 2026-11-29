/**
 * PORT holdings panel: a holdings treemap (colour by day change, unrealized
 * return or none), a sector donut with concentration, and performer cards.
 * Built from the holdings payload PORT already has, so it makes no extra fetch.
 * Every chart comes from the viz kit; no ad-hoc SVG.
 */
import { useMemo, useState } from "react";
import { Treemap, Donut, Segmented, formatPct, hhi, topShare } from "@/viz";
import "./PORT.holdings.css";
import {
  buildHoldingsTreemap,
  buildPerformers,
  buildSectorSlices,
  type HoldingLike,
  type HoldingsColorMode,
  type Performer,
} from "./PORT.holdings";

type PanelView = "map" | "sectors";

const COLOR_OPTIONS: { id: HoldingsColorMode; label: string; title: string }[] = [
  {
    id: "weight",
    label: "Weight",
    title: "Tile size is the weight; tiles are not coloured",
  },
  {
    id: "day",
    label: "Day",
    title: "Colour by position move since the previous close (a short is flipped)",
  },
  { id: "pnl", label: "P&L", title: "Colour by unrealized return on cost basis" },
];

export interface HoldingsPanelProps {
  positions: readonly HoldingLike[];
  selectedSymbol: string | null;
  selectedSector: string | null;
  onSelectSymbol: (symbol: string) => void;
  onSelectSector: (sector: string) => void;
  asOf: string;
}

function ConcentrationBadges({
  hhi: h,
  effectiveN,
  top3,
}: {
  hhi: number | null;
  effectiveN: number | null;
  top3: number | null;
}) {
  const items: { label: string; value: string; title: string }[] = [
    {
      label: "HHI",
      value: h == null ? "n/a" : Math.round(h).toLocaleString("en-US"),
      title: "Herfindahl-Hirschman index of holding weights, 0 to 10,000 (100% in one holding = 10,000)",
    },
    {
      label: "Effective N",
      value: effectiveN == null ? "n/a" : effectiveN.toFixed(1),
      title: "10,000 divided by HHI: the number of equal-sized holdings with the same concentration",
    },
    {
      label: "Top-3",
      value: top3 == null ? "n/a" : formatPct(top3, 1, false),
      title: "Share of the valued book held in the three largest holdings",
    },
  ];
  return (
    <dl className="port-concentration-badges" aria-label="Concentration">
      {items.map((item) => (
        <div key={item.label} className="port-concentration-badges__item" title={item.title}>
          <dt className="port-label">{item.label}</dt>
          <dd className="terminal-grid-numeric">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PerformerCard({
  label,
  performer,
}: {
  label: string;
  performer: Performer | null;
}) {
  return (
    <div
      className="port-performer"
      data-testid={`port-performer-${label.replace(/\s+/g, "-").toLowerCase()}`}
    >
      <span className="port-label">{label}</span>
      {performer ? (
        <>
          <strong className="terminal-grid-numeric">{performer.symbol}</strong>
          <span className="terminal-grid-numeric">
            {formatPct(performer.value, 2, true)}
          </span>
        </>
      ) : (
        <span className="port-performer__missing" title="No valued row carries this figure">
          n/a
        </span>
      )}
    </div>
  );
}

export function HoldingsPanel({
  positions,
  selectedSymbol,
  selectedSector,
  onSelectSymbol,
  onSelectSector,
  asOf,
}: HoldingsPanelProps) {
  const [view, setView] = useState<PanelView>("map");
  const [colorMode, setColorMode] = useState<HoldingsColorMode>("day");

  const map = useMemo(
    () => buildHoldingsTreemap(positions, colorMode),
    [positions, colorMode],
  );
  const slices = useMemo(() => buildSectorSlices(positions), [positions]);
  const performers = useMemo(() => buildPerformers(positions), [positions]);
  // Concentration across the holdings (one tile per symbol, so a symbol held in
  // two accounts counts once). Null when nothing is valued.
  const concentration = useMemo(() => {
    const weights = map.tiles.map((t) => t.value);
    const h = hhi(weights);
    return {
      hhi: h,
      effectiveN: h != null && h > 0 ? 10000 / h : null,
      top3: topShare(weights, 3),
    };
  }, [map]);

  const colorLabel =
    colorMode === "day"
      ? "position move since previous close"
      : colorMode === "pnl"
        ? "unrealized return on cost"
        : "weight only";

  return (
    <section className="port-holdings" aria-label="Holdings map and sectors">
      <header className="port-section-head port-section-head--compact">
        <h3>{view === "map" ? "Holdings map" : "Sectors"}</h3>
        <Segmented<PanelView>
          ariaLabel="Holdings panel view"
          value={view}
          onChange={setView}
          options={[
            { id: "map", label: "Map" },
            { id: "sectors", label: "Sectors" },
          ]}
        />
      </header>

      {view === "map" ? (
        <>
          <div className="port-holdings__controls">
            <Segmented<HoldingsColorMode>
              ariaLabel="Colour tiles by"
              value={colorMode}
              onChange={setColorMode}
              options={COLOR_OPTIONS.map((o) => ({
                id: o.id,
                label: o.label,
                title: o.title,
              }))}
            />
          </div>
          <Treemap
            nodes={map.tiles.map((t) => ({
              id: t.id,
              label: t.label,
              value: t.value,
              change: t.change,
              sublabel: t.sublabel ?? undefined,
            }))}
            colorDomain={colorMode === "pnl" ? 0.2 : 0.03}
            onSelect={onSelectSymbol}
            height={220}
            source="PORT · local book, live marks"
            asOf={asOf}
            note={`Size = market value · colour = ${colorLabel}${map.excluded ? ` · ${map.excluded} unpriced left off` : ""}`}
            exportName="port-holdings-map"
            emptyText="No valued holdings to map"
            testId="port-holdings-treemap"
          />
          {selectedSymbol ? (
            <p className="port-holdings__selected" role="status">
              Selected {selectedSymbol} (highlighted in the positions table)
            </p>
          ) : null}
        </>
      ) : (
        <Donut
          slices={slices.map((s) => ({ id: s.id, label: s.label, value: s.value }))}
          // Every sector on the book is drawn: folding the tail into "Other" would
          // hide sectors the blotter filter can still select.
          maxSlices={Math.max(1, slices.length)}
          centerLabel="Valued book"
          onSelect={(id) => {
            // The kit's folded "Other" slice is not a sector on the book: ignore it
            // rather than filtering the table to a sector that does not exist.
            if (slices.some((s) => s.id === id)) onSelectSector(id);
          }}
          height={220}
          source="PORT · sector from instrument profile"
          asOf={asOf}
          note={
            selectedSector
              ? `Positions table filtered to ${selectedSector} · click the slice again to clear`
              : "Unclassified = no sector recorded on the instrument"
          }
          exportName="port-sector-donut"
          emptyText="No valued holdings to split by sector"
          testId="port-sector-donut"
        />
      )}

      <ConcentrationBadges
        hhi={concentration.hhi}
        effectiveN={concentration.effectiveN}
        top3={concentration.top3}
      />

      <div className="port-performers" aria-label="Performers">
        <PerformerCard label="Best day" performer={performers.bestDay} />
        <PerformerCard label="Worst day" performer={performers.worstDay} />
        <PerformerCard label="Best holding" performer={performers.bestHolding} />
        <PerformerCard label="Worst holding" performer={performers.worstHolding} />
      </div>
    </section>
  );
}
