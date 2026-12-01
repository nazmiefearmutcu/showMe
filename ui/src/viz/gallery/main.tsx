/**
 * DEV-ONLY viz kit gallery (served by `vite` at /viz-gallery.html; not part of
 * the production build, which only bundles index.html). Every number here is
 * deterministic DEMO data for eyeballing the components — the app itself never
 * renders demo data.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "@/styles/index.css";
import {
  BarChart,
  ChordDiagram,
  DepthChart,
  Donut,
  Heatmap,
  Histogram,
  NetworkGraph,
  SurfaceView,
  TimeSeriesChart,
  TradeTape,
  Treemap,
  WorldMap,
  monthlyReturnsMatrix,
} from "@/viz";

/* deterministic pseudo-random walk */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const DAY = 86_400_000;
const T0 = Date.UTC(2021, 0, 1);
const r1 = rng(7);
const nav: { t: number; v: number }[] = [];
const bench: { t: number; v: number }[] = [];
let a = 100;
let b = 100;
for (let i = 0; i < 1200; i++) {
  a *= 1 + (r1() - 0.48) * 0.02;
  b *= 1 + (r1() - 0.485) * 0.015;
  nav.push({ t: T0 + i * DAY, v: a });
  bench.push({ t: T0 + i * DAY, v: b });
}
let peak = -Infinity;
const dd = nav.map((p) => {
  peak = Math.max(peak, p.v);
  return { t: p.t, v: p.v / peak - 1 };
});
const returns = nav.slice(1).map((p, i) => p.v / nav[i].v - 1);
const monthly = monthlyReturnsMatrix(nav, "equity");

const strikes = Array.from({ length: 21 }, (_, i) => 90 + i);
const callOi = strikes.map((k) => Math.round(4000 * Math.exp(-((k - 104) ** 2) / 30)));
const putOi = strikes.map((k) => Math.round(4500 * Math.exp(-((k - 96) ** 2) / 30)));

const mid = 64_250;
const bids = Array.from({ length: 60 }, (_, i) => [mid - 1 - i * 3, 0.2 + ((i * 37) % 11) / 4] as [number, number]);
const asks = Array.from({ length: 60 }, (_, i) => [mid + 1 + i * 3, 0.2 + ((i * 53) % 13) / 4] as [number, number]);
const r2 = rng(3);
const trades = Array.from({ length: 80 }, (_, i) => ({
  t: Date.UTC(2026, 10, 28, 12, 0, 0) - i * 900,
  price: mid + Math.round((r2() - 0.5) * 20),
  size: Math.round(r2() * 200) / 100 + (i % 17 === 0 ? 8 : 0),
  side: (r2() > 0.5 ? "buy" : "sell") as "buy" | "sell",
}));

const tenors = [0.25, 0.5, 1, 2, 3, 5, 7, 10, 20, 30];
const dates = Array.from({ length: 24 }, (_, i) => i);
const surface = {
  x: tenors,
  y: dates,
  z: dates.map((d) => tenors.map((t) => 3.5 + 0.8 * Math.log1p(t) / 3 - d * 0.03 + Math.sin(d / 4) * 0.2)),
  xLabel: "Tenor (y)",
  yLabel: "Months ago",
  zLabel: "Yield",
  xTickLabels: tenors.map((t) => (t < 1 ? `${t * 12}M` : `${t}Y`)),
  yTickLabels: dates.map((d) => `-${d}m`),
  zFormat: { suffix: "%", decimals: 2 },
};

const sectors = ["Tech", "Health", "Energy", "Finance", "Consumer"];
const treeNodes = Array.from({ length: 28 }, (_, i) => ({
  id: `T${i}`,
  label: `TKR${i}`,
  value: 1 + ((i * 97) % 40),
  change: ((i * 31) % 13) / 100 - 0.06,
  group: sectors[i % sectors.length],
}));

const graphNodes = [
  { id: "AAPL", label: "Apple", type: "company", weight: 5 },
  { id: "VG", label: "Vanguard", type: "holder", weight: 3 },
  { id: "BLK", label: "BlackRock", type: "holder", weight: 3 },
  { id: "TC", label: "T. Cook", type: "officer", weight: 1 },
  { id: "MSFT", label: "Microsoft", type: "peer", weight: 4 },
  { id: "TSM", label: "TSMC", type: "supplier", weight: 3 },
  { id: "FXN", label: "Foxconn", type: "supplier", weight: 2 },
];
const graphEdges = [
  { source: "VG", target: "AAPL", weight: 3 },
  { source: "BLK", target: "AAPL", weight: 2 },
  { source: "TC", target: "AAPL", weight: 1 },
  { source: "MSFT", target: "AAPL", weight: 1 },
  { source: "TSM", target: "AAPL", weight: 2 },
  { source: "FXN", target: "AAPL", weight: 2 },
  { source: "VG", target: "MSFT", weight: 2 },
];

function Gallery() {
  const [preset, setPreset] = useState(() => document.documentElement.dataset.preset ?? "papyrus");
  const flip = () => {
    const next = preset === "papyrus" ? "midnight" : "papyrus";
    document.documentElement.dataset.preset = next;
    setPreset(next);
  };
  return (
    <div style={{ padding: 24, display: "grid", gap: 28, maxWidth: 1180, margin: "0 auto" }}>
      <header style={{ display: "flex", justifyContent: "space-between" }}>
        <h1 style={{ fontSize: 16 }}>showMe viz kit — DEV gallery (demo data)</h1>
        <button type="button" className="viz-btn" onClick={flip}>
          Preset: {preset}
        </button>
      </header>
      <TimeSeriesChart
        title="Portfolio vs benchmark"
        series={[
          { id: "nav", label: "Portfolio", points: nav, kind: "area" },
          { id: "spy", label: "Benchmark", points: bench, dashed: true },
        ]}
        normalize="index100"
        bands={[{ from: T0 + 400 * DAY, to: T0 + 520 * DAY, label: "Recession" }]}
        markers={[{ t: T0 + 800 * DAY, label: "Rebalance" }]}
        lowerPane={{ title: "Drawdown", series: [{ id: "dd", label: "Drawdown", points: dd, kind: "area" }], valueFormat: { multiplier: 100, suffix: "%", decimals: 1 } }}
        allowTypeSwitch
        height={300}
        source="demo"
        asOf="2026-11-28"
        exportName="gallery-ts"
      />
      <BarChart
        title="Open interest by strike"
        categories={strikes.map(String)}
        series={[
          { id: "c", label: "Call OI", values: callOi },
          { id: "p", label: "Put OI", values: putOi },
        ]}
        mode="mirror"
        orientation="horizontal"
        markers={[
          { at: 100.6, label: "Spot 100.6" },
          { at: "100", label: "Max pain 100" },
        ]}
        height={420}
        exportName="gallery-oi"
      />
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
        <Heatmap title="Monthly returns" rows={monthly.rows} cols={monthly.cols} values={monthly.values} scale="diverging" valueFormat={{ multiplier: 100, suffix: "%", decimals: 1 }} emphasizeCols={["Year"]} colorLegend height={220} />
        <Histogram title="Daily returns" values={returns} normalOverlay valueFormat={{ multiplier: 100, suffix: "%", decimals: 2 }} refLines={[{ value: -0.016, label: "VaR 95%" }]} height={220} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "3fr 2fr", gap: 20 }}>
        <DepthChart title="BTCUSDT depth" bids={bids} asks={asks} height={300} source="demo" />
        <TradeTape title="Time & sales" trades={trades} maxRows={18} showNotional />
      </div>
      <SurfaceView title="Yield curve surface" data={surface} height={380} exportName="gallery-surface" />
      <div style={{ display: "grid", gridTemplateColumns: "3fr 2fr", gap: 20 }}>
        <Treemap title="Holdings" nodes={treeNodes} groupHeaders height={320} />
        <Donut title="Sector allocation" slices={sectors.map((s, i) => ({ id: s, label: s, value: 10 + i * 7 }))} centerLabel="Holdings" centerValue="28" height={320} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
        <NetworkGraph title="Relationship map" nodes={graphNodes} edges={graphEdges} centerId="AAPL" height={340} />
        <ChordDiagram
          title="Trade flows"
          labels={["Türkiye", "Germany", "Iraq", "UK", "USA", "Italy"]}
          matrix={[
            [0, 21, 13, 12, 14, 11],
            [24, 0, 2, 70, 150, 75],
            [11, 3, 0, 1, 9, 6],
            [10, 60, 1, 0, 70, 25],
            [16, 90, 2, 80, 0, 40],
            [12, 80, 3, 30, 60, 0],
          ]}
          focus={0}
          height={340}
        />
      </div>
      <WorldMap
        title="Events by country"
        values={{ USA: 12, TUR: 30, UKR: 80, RUS: 55, BRA: 8, IND: 22, CHN: 15, DEU: 6 }}
        markers={[
          { id: "1", lat: 41.0, lon: 28.97, label: "Istanbul", category: "Protest" },
          { id: "2", lat: 50.45, lon: 30.52, label: "Kyiv", category: "Battle", value: 12 },
          { id: "3", lat: 38.9, lon: -77.03, label: "Washington", category: "Policy" },
        ]}
        height={380}
        exportName="gallery-map"
      />
    </div>
  );
}

const el = document.getElementById("root");
if (el) {
  createRoot(el).render(
    <StrictMode>
      <Gallery />
    </StrictMode>,
  );
}
