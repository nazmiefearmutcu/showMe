import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { DataGrid, type DataGridColumn, Empty, Pane, PaneBody, PaneFooter, PaneHeader, Skeleton } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { tickFlashClass, useTickFlash } from "@/lib/tick-flash";
import { navigate } from "@/lib/router";
import { useWorkspace } from "@/lib/workspace";
import { formatPrice } from "@/lib/format";
import type { FunctionPaneProps } from "./registry-types";
import { MarketMapHistory } from "./MarketMapHistory";
import { useMarketMapLive } from "./useMarketMapLive";
import {
  availableWeights, basketsToMapPayload, boardRowsToMap, compact, groupHeaderHeight, heatStyle, layoutMap, marketName, medianChange, normalizeMapRows, pct, rowWeight,
  type MapGrouping, type MapMarket, type MapPayload, type MapView, type MapWeight, type MarketMapRow, type Positioned,
} from "./market-map-model";
import type { AsiaPayload } from "./asia-model";
import "./market-map.css";

const VIEWS: { id: MapView; label: string; description: string }[] = [
  { id: "world", label: "World", description: "Country ETF proxies and the crypto market" },
  { id: "equities", label: "Equities", description: "Country stocks grouped into sectors" },
  { id: "crypto", label: "Crypto", description: "Cryptocurrencies by market capitalization" },
  { id: "sectors", label: "Sectors", description: "US sector ETF performance" },
  { id: "indices", label: "Indices", description: "Major world equity indices" },
  { id: "baskets", label: "Baskets", description: "Regional equity baskets: India, China ADRs, Japan, Korea, Hong Kong, US megacaps, Dow 30 and a Nasdaq-100 subset" },
  { id: "cn_boards", label: "CN boards", description: "China industry or concept boards, from the ASIA board snapshot" },
];
const DEFAULT_MARKETS: MapMarket[] = [
  { code: "US", name: "United States", index: "SPX", has_equities: true },
  { code: "TR", name: "Türkiye", index: "BIST", has_equities: true },
  { code: "DE", name: "Germany", index: "DAX", has_equities: true },
  { code: "FR", name: "France", index: "CAC", has_equities: true },
  { code: "GB", name: "United Kingdom", index: "FTSE", has_equities: true },
];
const WEIGHT_NAMES: Record<MapWeight, string> = { market_cap: "Market cap", volume: "Traded value", equal: "Equal tiles", constituents: "Stocks in board" };
type DrillRow = { symbol?: string | null; name?: string | null; last?: number | null; change_pct?: number | null; turnover?: number | null };
const PERIODS = ["1D", "MTD", "QTD", "YTD"];

export function MarketHeatmapPane({ code }: FunctionPaneProps) {
  const [view, setView] = useState<MapView>(code.toUpperCase() === "SECT" ? "sectors" : "world");
  const [market, setMarket] = useState("US");
  const [index, setIndex] = useState("");
  const [period, setPeriod] = useState("1D");
  const [weight, setWeight] = useState<MapWeight>("market_cap");
  const [grouping, setGrouping] = useState<MapGrouping>("sector");
  const [sector, setSector] = useState("");
  const [query, setQuery] = useState("");
  const [presentation, setPresentation] = useState("map");
  const [boardKind, setBoardKind] = useState<"industry" | "concept">("industry");
  // A clicked China board opens its member list below the map; null keeps the map alone.
  const [boardDrill, setBoardDrill] = useState<{ code: string; name: string } | null>(null);
  const [scale, setScale] = useState(3);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<MarketMapRow | null>(null);
  const [historyRow, setHistoryRow] = useState<MarketMapRow | null>(null);
  const closeHistory = useCallback(() => setHistoryRow(null), []);
  // The constituent list sits below a tall map, so opening a board brings it into view.
  const drillRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (boardDrill) drillRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [boardDrill]);
  useEffect(() => {
    setView(code.toUpperCase() === "SECT" ? "sectors" : "world");
    setSector(""); setQuery(""); setHovered(null); setHistoryRow(null);
  }, [code]);
  const setFocusedTarget = useWorkspace(s => s.setFocusedTarget);
  const isBoards = view === "cn_boards";
  const isBaskets = view === "baskets";
  // Baskets come from the ASIA baskets view (all baskets quoted at once) and are adapted to the map's row shape.
  // China boards come from the ASIA board ranking; the MAP handler is asked for neither.
  // The MAP request stays the last hook call so its argument record keeps describing the map feed.
  const basketFn = useFunction<unknown>({
    code: "ASIA",
    enabled: isBaskets,
    params: { view: "baskets", basket: "all" },
  });
  const boardFetch = useFunction<AsiaPayload>({
    code: "ASIA",
    enabled: isBoards,
    params: { view: "boards", board_kind: boardKind, limit: 100, with_totals: true },
  });
  // Members of the clicked board. Only asked while a board is open.
  const drillFetch = useFunction<AsiaPayload>({
    code: "ASIA",
    enabled: isBoards && boardDrill !== null,
    params: { view: "boards", board: boardDrill?.code ?? "", limit: 100 },
  });
  const mapFetch = useFunction<MapPayload>({
    code: "MAP",
    enabled: !isBoards && !isBaskets,
    params: { view, market: view === "crypto" ? "CRYPTO" : view === "equities" ? market : undefined, index: view === "equities" ? index || undefined : undefined,
      period: view === "sectors" ? period : "1D", live: true, live_screen: true, quote_timeout: 4, screen_timeout: 10 },
  });
  const basketPayload = useMemo<MapPayload | undefined>(
    () => (isBaskets && basketFn.data ? basketsToMapPayload(basketFn.data.data) : undefined),
    [isBaskets, basketFn.data],
  );
  const state = isBoards ? boardFetch.state : isBaskets ? basketFn.state : mapFetch.state;
  const error = isBoards ? boardFetch.error : isBaskets ? basketFn.error : mapFetch.error;
  const mapData = mapFetch.data;
  const data = useMemo(
    () => (isBoards
      ? undefined
      : isBaskets
        ? basketFn.data && basketPayload ? { ...basketFn.data, data: basketPayload, warnings: basketFn.data.warnings } as typeof mapData : undefined
        : mapData),
    [isBoards, isBaskets, basketFn.data, basketPayload, mapData],
  );
  const boardPayload = isBoards ? boardFetch.data?.data : undefined;
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") setExpanded(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const payload = data?.data;
  const baseRows = useMemo(
    () => isBoards ? boardRowsToMap(boardPayload?.rows, boardPayload?.source, boardPayload?.as_of) : normalizeMapRows(payload?.rows),
    [isBoards, boardPayload, payload],
  );
  const { rows, feed } = useMarketMapLive(baseRows);
  const markets = payload?.markets?.length ? payload.markets.filter(m => m.code !== "CRYPTO") : DEFAULT_MARKETS;
  const indices = payload?.indices?.filter(i => i.market === market) ?? [];
  const sectors = useMemo(() => [...new Set(rows.map(r => r.sector))].filter(s => s !== "Other").sort(), [rows]);
  const filtered = useMemo(() => rows.filter(r => (!sector || r.sector === sector) &&
    `${r.symbol} ${r.name} ${r.country} ${r.sector}`.toLowerCase().includes(query.trim().toLowerCase())), [rows, sector, query]);
  const boardSized = isBoards && baseRows.some(r => r.constituents != null);
  const weights: MapWeight[] = isBoards ? (boardSized ? ["constituents", "equal"] : ["equal"])
    : view === "world" || view === "indices" || view === "sectors" ? ["equal"] : availableWeights(filtered);
  const effectiveWeight = weights.includes(weight) ? weight : weights[0];
  // Baskets are always grouped by basket, so a header or the basket filter shows one regional list at a time.
  const effectiveGrouping = view === "equities" ? grouping : view === "baskets" ? "sector" : "none";
  const excluded = filtered.filter(r => rowWeight(r, effectiveWeight) <= 0).length;
  const deliveredPeriod = payload?.change_pct_period || rows[0]?.change_pct_period || payload?.period || (view === "crypto" ? "24h" : "1D");
  const requestedPeriod = view === "sectors" ? period : "1D";
  const mismatch = view === "sectors" && deliveredPeriod !== requestedPeriod;
  const warnings = [...new Set([...(data?.warnings ?? []), ...(payload?.warnings ?? []), ...(boardPayload?.warnings ?? [])])];
  const model = payload?.status === "model" || (rows.length > 0 && rows.every(r => r.quote_type === "model"));
  const degraded = !model && (data?.metadata?.degraded === true || payload?.status === "provider_unavailable" || boardPayload?.status === "provider_unavailable");
  const footerSources = isBoards ? (boardPayload?.source ? [boardPayload.source] : [])
    : [...(data?.sources ?? []), ...(feed.lastTick ? ["binance"] : [])];
  const up = filtered.filter(r => r.change_pct != null && r.change_pct > 0).length;
  const down = filtered.filter(r => r.change_pct != null && r.change_pct < 0).length;
  const flat = filtered.filter(r => r.change_pct === 0).length;
  const missing = filtered.filter(r => r.change_pct == null).length;
  const ranked = useMemo(() => filtered.filter(r => r.change_pct != null).sort((a, b) => b.change_pct! - a.change_pct!), [filtered]);
  const selected = hovered && filtered.find(r => r.id === hovered.id) || null;
  const latest = rows.map(r => r.as_of).filter((s): s is string => !!s).sort().at(-1);

  const selectView = (next: MapView) => { setView(next); setSector(""); setQuery(""); setHovered(null); setBoardDrill(null); };
  const drillRows = useMemo(() => (drillFetch.data?.data?.rows ?? []) as DrillRow[], [drillFetch.data]);
  const drillColumns = useMemo<DataGridColumn<DrillRow>[]>(() => [
    { key: "symbol", header: "Symbol", width: 110, render: r => r.symbol || "—" },
    { key: "name", header: "Name", width: 220, render: r => r.name || "—" },
    { key: "last", header: "Last", numeric: true, width: 110, render: r => r.last == null ? "—" : formatPrice(r.last) },
    { key: "change_pct", header: "Change", numeric: true, width: 100, render: r => <b className={deltaClass(r.change_pct)}>{pct(r.change_pct ?? null)}</b> },
    { key: "turnover", header: "Turnover", numeric: true, width: 130, render: r => r.turnover == null ? "—" : compact(r.turnover, "CNY") },
  ], []);
  const openSecurity = useCallback((row: MarketMapRow) => {
    if (!row.symbol) return;
    if (row.country === "CRYPTO" && row.source === "coingecko") {
      setHistoryRow(row);
      return;
    }
    setFocusedTarget("GP", row.symbol);
    navigate(`/symbol/${encodeURIComponent(row.symbol)}/GP`);
  }, [setFocusedTarget]);
  const pick = useCallback((row: MarketMapRow) => {
    if (view === "cn_boards") {
      if (row.id) setBoardDrill({ code: row.id, name: row.name });
    } else if (view === "world") {
      const destination = row.drilldown || row.country;
      setSector(""); setQuery(""); setHovered(null);
      if (destination === "CRYPTO") setView("crypto");
      else { setMarket(destination); setIndex(""); setView("equities"); }
    } else openSecurity(row);
  }, [view, openSecurity]);

  const columns = useMemo<DataGridColumn<MarketMapRow>[]>(() => [
    { key: "symbol", header: "Symbol", width: 105, render: r => <button className="mm-table-link" onClick={() => pick(r)}>{r.symbol || (view === "cn_boards" ? r.name : r.country)}</button> },
    { key: "name", header: view === "world" ? "Country / market" : "Name", width: 230 },
    { key: "sector", header: "Sector", width: 170 },
    { key: "last", header: "Last", numeric: true, width: 110, render: r => r.last == null ? "—" : formatPrice(r.last) },
    { key: "change_pct", header: `${deliveredPeriod === "mixed" ? "Period" : deliveredPeriod} change`, numeric: true, width: 130,
      render: r => <span className={`mm-delta mm-delta--${r.change_pct == null || r.change_pct === 0 ? "flat" : r.change_pct > 0 ? "up" : "down"}`}>{pct(r.change_pct)} <small>{r.change_pct_period}</small></span> },
    { key: "market_cap", header: "Market cap", numeric: true, width: 140, render: r => compact(r.market_cap, r.market_cap_currency) },
    { key: "source", header: "Source", width: 100, render: row => row.quote_source ?? row.source },
  ], [view, deliveredPeriod, pick]);

  const sizeNote = isBoards ? (effectiveWeight === "constituents" ? "Tile area = stocks in the board (provider member count). Color = board change. Select a board to list its stocks." : "Equal tile areas. Color = board change. Select a board to list its stocks.")
    : view === "world" ? "Equal market areas. Country returns are ETF proxies; Crypto uses the labeled basket/proxy."
    : effectiveWeight === "market_cap" ? `Tile area = market capitalization (${filtered.find(r => r.market_cap_currency)?.market_cap_currency ?? "—"}). Color = percentage change.`
      : effectiveWeight === "volume" ? `Tile area = traded value (${filtered.find(r => r.currency)?.currency ?? "—"}). Color = percentage change.`
        : "Equal tile areas. Color = percentage change; market-cap weights are not applied.";
  const loading = !data && (state === "idle" || state === "loading");

  return (
    <div className={`u-pane-host mm-shell${expanded ? " mm-shell--expanded" : ""}`}>
      <Pane>
        <PaneHeader code="MAP" title="Market map" subtitle="World markets, country equities and crypto" trailing={<>
          <span className={`mm-data-status${degraded || model ? " mm-data-status--warn" : ""}`}>{state === "refreshing" ? "Updating" : model ? "Model" : degraded ? "Limited data" : "Market data"}</span>
          <button className="mm-expand" aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Exit large map" : "Expand map"}</button>
        </>} />
        <nav className="mm-views" aria-label="Market map views">
          {VIEWS.map(v => <button key={v.id} aria-pressed={view === v.id} title={v.description} onClick={() => selectView(v.id)}>{v.label}{v.id === "crypto" && <span className="mm-crypto-mark" aria-hidden>◈</span>}</button>)}
          <span className="mm-view-caption">{view === "world" ? "A view across markets" : view === "equities" ? marketName(market) : VIEWS.find(v => v.id === view)?.description}</span>
        </nav>
        <div className="mm-toolbar">
          {view === "equities" && <label>Market<select aria-label="Equity market" value={market} onChange={e => { setMarket(e.target.value); setIndex(""); setSector(""); setHovered(null); }}>
            {!markets.some(m => m.code === market) && <option value={market}>{marketName(market)}</option>}
            {markets.map(m => <option key={m.code} value={m.code}>{m.name}{m.index ? ` / ${m.index}` : ""}{m.has_equities === false ? " (ETF only)" : ""}</option>)}
          </select></label>}
          {view === "equities" && indices.length > 1 && <label>Universe<select aria-label="Equity universe" value={index} onChange={e => { setIndex(e.target.value); setSector(""); setHovered(null); }}><option value="">{markets.find(m => m.code === market)?.index || "Default index"}</option>{indices.filter(i => i.code !== markets.find(m => m.code === market)?.index).map(i => <option key={i.code} value={i.code}>{i.name}</option>)}</select></label>}
          {view === "equities" && <label>Group<select aria-label="Group tiles" value={grouping} onChange={e => { setGrouping(e.target.value as MapGrouping); setSector(""); }}>
            <option value="sector">Sector</option><option value="country">Country</option><option value="none">No groups</option>
          </select></label>}
          {(view === "equities" || view === "baskets") && sectors.length > 0 && <label>{view === "baskets" ? "Basket" : "Sector"}<select aria-label={view === "baskets" ? "Basket filter" : "Sector filter"} value={sector} onChange={e => setSector(e.target.value)}><option value="">{view === "baskets" ? "All baskets" : "All sectors"}</option>{sectors.map(s => <option key={s}>{s}</option>)}</select></label>}
          {isBoards && <label>Board type<select aria-label="Board type" value={boardKind} onChange={e => setBoardKind(e.target.value === "concept" ? "concept" : "industry")}>
            <option value="industry">Industry</option><option value="concept">Concept</option>
          </select></label>}
          <label>Size<select aria-label="Tile size" value={effectiveWeight} onChange={e => setWeight(e.target.value as MapWeight)}>{weights.map(w => <option key={w} value={w}>{WEIGHT_NAMES[w]}</option>)}</select></label>
          {view === "sectors" && <div className="mm-periods" aria-label="Return period">{PERIODS.map(p => <button key={p} aria-pressed={period === p} onClick={() => setPeriod(p)}>{p}</button>)}</div>}
          <label className="mm-search-label"><span className="mm-sr-only">Search the map</span><input aria-label="Search the map" placeholder="Find a market or symbol…" value={query} onChange={e => setQuery(e.target.value)} type="search" /></label>
          <div className="mm-presentation" aria-label="Presentation"><button aria-pressed={presentation === "map"} onClick={() => setPresentation("map")}>Treemap</button><button aria-pressed={presentation === "table"} onClick={() => setPresentation("table")}>Table</button></div>
        </div>
        <PaneBody className="mm-body">
          {feed.enabled && <div className={`mm-live-status${feed.state === "live" ? " mm-live-status--live" : ""}`} data-testid="map-live-status">
            <strong>{feed.state === "live" ? feed.mode === "stream" ? "LIVE · Binance stream" : "LIVE · Binance quotes / 2s" : feed.lastTick ? "Feed reconnecting · last quotes retained" : "Connecting to exchange quotes"}</strong>
            <span>{feed.covered} / {rows.length} tiles · {feed.moves} price move{feed.moves === 1 ? "" : "s"}{feed.lastTick ? ` · Last tick ${new Date(feed.lastTick).toLocaleTimeString("en-GB", { timeZone: "UTC" })} UTC` : ""}</span>
            <small>Exchange returns: USDT / 24h. Tile sizes: reported USD market caps. Other tiles keep their provider snapshots.</small>
          </div>}
          <div className="mm-path" aria-label="Map location"><button onClick={() => selectView("world")}>World</button>{view !== "world" && <><span aria-hidden>/</span><button onClick={() => { setSector(""); setQuery(""); }}>{view === "equities" ? `${marketName(market)} equities` : VIEWS.find(v => v.id === view)?.label}</button></>}{sector && <><span aria-hidden>/</span><span>{sector}</span></>}<span className="mm-observation">{latest ? `Latest observation ${timeLabel(latest)}` : "Observation time unavailable"}</span></div>
          {model && <div className="mm-notice" role="status" data-testid="map-model-badge">Model reference. Prices and returns are unavailable; this is not live market data.</div>}
          {mismatch && <div className="mm-notice" role="status" data-testid="map-period-notice">Requested {requestedPeriod}; delivered {deliveredPeriod}. {warnings.join(" ")}</div>}
          {!mismatch && warnings.length > 0 && <div className="mm-notice" role="status" data-testid="map-warnings-notice">{warnings.join(" ")}</div>}
          {degraded && (payload?.reason || warnings.length === 0) && <div className="mm-notice" role="status">{payload?.reason || "Some market data is unavailable. Reconnecting automatically."}</div>}
          {state === "error" && <div className="mm-notice" role="status">{error?.message || "Unable to load market data."}{data && " Showing the last received snapshot."}</div>}
          {loading ? <div aria-busy="true" aria-live="polite"><Skeleton height={520} /></div> : rows.length === 0 ? <Empty title="No market map data" body={payload?.reason || boardPayload?.warnings?.[0] || "Waiting for provider data. Updates arrive automatically."} /> : <>
            <div className="mm-summary">
              <div className="mm-breadth"><span>Market breadth</span><div className="mm-breadth-track"><div className="mh-breadth-fill" style={{ "--u-pct": `${up + down ? up / (up + down) * 100 : 0}%` } as CSSProperties} /></div><b className="mm-delta--up">▲ {up}</b><b className="mm-delta--down">▼ {down}</b><small>{flat} flat{missing ? ` / ${missing} unavailable` : ""}</small></div>
              <div><span>Best</span><strong>{(view === "world" ? ranked[0]?.country : isBoards ? ranked[0]?.name : ranked[0]?.symbol) || "—"}</strong><b className={deltaClass(ranked[0]?.change_pct)}>{pct(ranked[0]?.change_pct ?? null)}</b></div>
              <div><span>Worst</span><strong>{(view === "world" ? ranked.at(-1)?.country : isBoards ? ranked.at(-1)?.name : ranked.at(-1)?.symbol) || "—"}</strong><b className={deltaClass(ranked.at(-1)?.change_pct)}>{pct(ranked.at(-1)?.change_pct ?? null)}</b></div>
              {isBaskets && <div data-testid="basket-median"><span>Median change</span><strong className={deltaClass(medianChange(filtered))}>{pct(medianChange(filtered))}</strong><small>{filtered.filter(r => r.change_pct != null).length} of {filtered.length} names priced</small></div>}
              <div className="mm-coverage"><span>Coverage</span><strong>{filtered.length} {view === "world" ? "markets" : isBoards ? "boards" : "instruments"}</strong><small>{isBoards ? `${rows.filter(r => r.change_pct != null).length} with a change` : payload?.coverage?.expected ? `${payload.coverage.listed ?? rows.length} / ${payload.coverage.expected} roster` : `${rows.filter(r => r.last != null).length} prices available`}{payload?.coverage?.complete === false ? " / partial" : ""}</small></div>
            </div>
            <div className="mm-map-heading"><h3>{view === "world" ? "World markets" : view === "equities" ? `${marketName(market)} equities` : view === "crypto" ? "Crypto markets" : view === "cn_boards" ? "China boards" : view === "sectors" ? "US sectors" : view === "baskets" ? "Regional equity baskets" : "World indices"}</h3><span>{view === "crypto" ? "Rolling 24h returns" : view === "world" ? "Country ETFs: 1D / Crypto: 24h" : `${deliveredPeriod} returns`}</span><label>Color range<select aria-label="Color scale range" value={scale} onChange={e => setScale(Number(e.target.value))}><option value={3}>±3%</option><option value={5}>±5%</option><option value={10}>±10%</option><option value={20}>±20%</option></select></label></div>
            <div className={`mm-visual${presentation === "table" ? " mm-visual--table" : ""}`}>
              <div className="mm-main">
                {presentation === "map" && (filtered.length ? <Treemap rows={filtered} metric={effectiveWeight} grouping={effectiveGrouping} scale={scale} world={view === "world"} isModel={model} onPick={pick} onInspect={setHovered} onGroup={setSector} /> : <Empty title="No matching instruments" body="Clear the search or sector filter to see the map." />)}
                {presentation === "table" && <DataGrid columns={columns} rows={filtered} rowKey={r => r.id} density="compact" ariaLabel={view === "world" ? "Country heatmap rows" : view === "sectors" ? "Sector heatmap rows" : "Market map rows"} />}
                <div className="mm-legend" aria-label="Percentage color scale">
                  {[-1, -2 / 3, -1 / 3, -1 / 6, 0, 1 / 6, 1 / 3, 2 / 3, 1].map((r, i) => <div key={i} style={heatStyle(r * scale, scale)}><span>{r === 0 ? "0%" : `${r > 0 ? "+" : "−"}${Number(Math.abs(r * scale).toFixed(1))}%`}</span></div>)}
                  <div className="mm-legend-missing" style={heatStyle(null)}>— No data</div>
                </div>
                <p className="mm-size-note" data-testid="map-sizing-note">{sizeNote}{excluded > 0 && ` ${excluded} missing-weight ${isBoards ? "boards" : "instruments"} remain in the table.`}</p>
              </div>
              <aside className="mm-rail" aria-label="Market map details">
                <QuoteDetail row={selected} view={view} onOpen={row => view === "cn_boards" || (view === "world" && row.country === "CRYPTO") ? pick(row) : openSecurity(row)} />
                <MoverList title="Leaders" rows={ranked.filter(r => r.change_pct! > 0).slice(0, 4)} onPick={pick} />
                <MoverList title="Laggards" rows={ranked.filter(r => r.change_pct! < 0).slice(-4).reverse()} onPick={pick} />
              </aside>
            </div>
            {isBoards && boardDrill && <section ref={drillRef} className="mm-board-drill" aria-label={`${boardDrill.name} constituents`}>
              <div className="mm-map-heading"><h3>{boardDrill.name} stocks</h3><span>{drillFetch.data?.data?.source ? `${drillFetch.data.data.source}${drillFetch.data.data.as_of ? ` · ${timeLabel(drillFetch.data.data.as_of)}` : ""}` : "Awaiting board members"}</span><button onClick={() => setBoardDrill(null)}>All boards</button></div>
              {drillFetch.state === "error" ? <div className="mm-notice" role="status">{drillFetch.error?.message || "Unable to load the board members."}</div> : null}
              {drillRows.length > 0
                ? <DataGrid columns={drillColumns} rows={drillRows} rowKey={(r, i) => `${r.symbol ?? "row"}-${i}`} density="compact" ariaLabel="Board constituents" />
                : drillFetch.state !== "loading" && drillFetch.state !== "idle" ? <Empty title="No members returned" body={drillFetch.data?.data?.warnings?.[0] ?? "The provider returned no members for this board right now."} /> : <Skeleton height={120} />}
            </section>}
            {presentation === "map" && <details className="mm-data-table"><summary>Explore all {filtered.length} {isBoards ? "boards" : "instruments"} in a table</summary><DataGrid columns={columns} rows={filtered} rowKey={r => r.id} density="compact" ariaLabel={view === "world" ? "Country heatmap rows" : view === "sectors" ? "Sector heatmap rows" : "Market map rows"} /></details>}
          </>}
        </PaneBody>
        <PaneFooter><span>{footerSources.filter((source, index, all) => all.indexOf(source) === index).join(", ") || "Awaiting sources"}</span><span>{isBoards ? `Board snapshot ${boardPayload?.as_of ? timeLabel(boardPayload.as_of) : "time unavailable"}` : model ? "Reference only" : "Automatic provider updates"}{!isBoards && data?.elapsed_ms != null ? ` / ${data.elapsed_ms.toFixed(0)} ms` : ""}</span></PaneFooter>
      </Pane>
      {historyRow && <MarketMapHistory key={historyRow.id} row={historyRow} onClose={closeHistory} />}
    </div>
  );
}

function Treemap({ rows, metric, grouping, scale, world, isModel, onPick, onInspect, onGroup }: {
  rows: MarketMapRow[]; metric: MapWeight; grouping: MapGrouping; scale: number; world: boolean; isModel: boolean;
  onPick: (row: MarketMapRow) => void; onInspect: (row: MarketMapRow | null) => void; onGroup: (sector: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1100, height: 590 });
  useEffect(() => {
    const node = host.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      if (width > 0 && height > 0) setSize({ width, height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => layoutMap(rows, metric, grouping, size.width, size.height), [rows, metric, grouping, size]);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(host.current?.querySelectorAll<HTMLButtonElement>(".mm-tile") ?? []);
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    let next = index;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else {
      const here = layout.tiles[index];
      const cx = here.x + here.width / 2, cy = here.y + here.height / 2;
      const candidates = layout.tiles.map((tile, i) => ({ i, dx: tile.x + tile.width / 2 - cx, dy: tile.y + tile.height / 2 - cy }))
        .filter(p => event.key === "ArrowRight" ? p.dx > 0.1 : event.key === "ArrowLeft" ? p.dx < -0.1 : event.key === "ArrowDown" ? p.dy > 0.1 : p.dy < -0.1)
        .sort((a, b) => {
          const horizontal = event.key === "ArrowRight" || event.key === "ArrowLeft";
          return Math.hypot(a.dx, a.dy) + Math.abs(horizontal ? a.dy : a.dx) * 2 - Math.hypot(b.dx, b.dy) - Math.abs(horizontal ? b.dy : b.dx) * 2;
        });
      if (candidates[0]) next = candidates[0].i;
    }
    buttons[next]?.focus();
  };
  return <section className="mm-map-region" aria-label="Market performance treemap">
    <div ref={host} className="mm-canvas" onKeyDown={onKey} data-testid="market-treemap">
      {layout.groups.map(group => <div className="mm-group" key={group.value} style={rectStyle(group, size)}>{groupHeaderHeight(group) > 0 && (grouping === "sector" ? <button onClick={() => onGroup(group.value)} title={`Filter ${group.value}`}>{group.value}</button> : <span>{group.value}</span>)}</div>)}
      {layout.tiles.map(rect => <MapTile key={rect.value.id} rect={rect} canvas={size} scale={scale} world={world} isModel={isModel} onPick={onPick} onInspect={onInspect} />)}
    </div>
  </section>;
}

function MapTile({ rect, canvas, scale, world, isModel, onPick, onInspect }: {
  rect: Positioned<MarketMapRow>; canvas: { width: number; height: number }; scale: number; world: boolean; isModel: boolean;
  onPick: (row: MarketMapRow) => void; onInspect: (row: MarketMapRow) => void;
}) {
  const row = rect.value;
  const flash = useTickFlash(row.quote_source ? row.last ?? row.change_pct : row.change_pct ?? 0, row.quote_source ?? "snapshot");
  const change = pct(row.change_pct, row.quote_source ? 3 : 2);
  const label = world ? row.country === "CRYPTO" ? "Crypto" : row.country : row.symbol || row.sector;
  const canSymbol = rect.width > 27 && rect.height > 20;
  const canPct = rect.width > 65 && rect.height > 46;
  const canName = rect.width > 115 && rect.height > 84;
  const fontSize = Math.max(10, Math.min(world ? 29 : 40, rect.width / Math.max(label.length * 0.66, 3.5), rect.height * 0.24));
  const accessible = `${world ? row.country : row.sector !== "Other" ? row.sector : row.name} (${row.symbol || "—"}) ${change} ${row.change_pct_period}${isModel || row.quote_type === "model" ? " (model)" : ""}`;
  return <button type="button" className={`mm-tile ${tickFlashClass(flash) || ""}${row.change_pct == null ? " mm-tile--missing" : ""}`} style={{ ...rectStyle(rect, canvas), ...heatStyle(row.change_pct, scale), fontSize }}
    data-live={row.quote_state ?? "snapshot"} data-quote-source={row.quote_source ?? row.source} data-quote-time={row.as_of ?? undefined}
    aria-label={accessible} title={`${row.name} (${row.symbol})\n${change} ${row.change_pct_period}\n${row.quote_source ?? row.source}${row.live_pair ? ` / ${row.live_pair}` : ""}${row.as_of ? ` / ${row.as_of}` : ""}${row.quote_basis ? `\n${row.quote_basis}` : ""}`}
    onClick={() => onPick(row)} onMouseEnter={() => onInspect(row)} onFocus={() => onInspect(row)}>
    {canSymbol && <strong className="mm-tile-symbol">{label}</strong>}
    {canPct && <span className="mm-tile-pct">{change}</span>}
    {row.quote_state === "live" && <i className="mm-tile-live-dot" aria-hidden="true" />}
    {canName && <span className="mm-tile-name">{world ? row.name : row.name.replace(/\s+(Inc\.?|Corp\.?|Corporation|plc)$/, "")}</span>}
    {world && rect.width > 95 && rect.height > 114 && <small>{row.country === "CRYPTO" ? "24h / basket" : `${row.symbol} / ETF`}</small>}
  </button>;
}

function rectStyle(rect: { x: number; y: number; width: number; height: number }, canvas: { width: number; height: number }): CSSProperties {
  return { left: `${rect.x / canvas.width * 100}%`, top: `${rect.y / canvas.height * 100}%`, width: `${rect.width / canvas.width * 100}%`, height: `${rect.height / canvas.height * 100}%` };
}
function QuoteDetail({ row, view, onOpen }: { row: MarketMapRow | null; view: MapView; onOpen: (row: MarketMapRow) => void }) {
  return <div className="mm-quote" aria-live="polite">
    <span className="mm-detail-heading">{row ? "Instrument detail" : "Inside the map"}</span>
    {row ? <><h4>{row.country === "CRYPTO" && view === "world" ? "Crypto" : row.symbol || row.name}</h4><p>{row.name}</p><strong className={`mm-quote-return mm-delta--${row.change_pct == null || row.change_pct === 0 ? "flat" : row.change_pct > 0 ? "up" : "down"}`}>{pct(row.change_pct)} <small>{row.change_pct_period}</small></strong>
      <dl><dt>Last</dt><dd>{row.last == null ? "—" : formatPrice(row.last)} {row.currency}</dd><dt>Market cap</dt><dd>{compact(row.market_cap, row.market_cap_currency)}</dd><dt>Traded value</dt><dd>{compact(row.dollar_volume, row.currency)}</dd><dt>Source</dt><dd>{row.quote_source ?? row.source}{row.live_pair ? ` / ${row.live_pair}` : ""}</dd><dt>Observed</dt><dd>{row.as_of ? timeLabel(row.as_of) : "Unavailable"}</dd></dl>
      {row.quote_basis && <p className="mm-quote-basis">{row.quote_state === "stale" ? "Last exchange quote; reconnecting. " : ""}{row.quote_basis}</p>}
      {row.symbol && <button onClick={() => onOpen(row)}>{view === "world" && row.country === "CRYPTO" ? "Explore Crypto market" : `Open ${row.symbol} chart`}</button>}
    </> : <><h4>{view === "world" ? "Follow a market" : "The market at a glance"}</h4><p>Point to a tile or focus it to inspect the quote.</p><p>{view === "world" ? "Select a country to explore its equities. Crypto is its own market." : "Larger areas represent the selected size metric. Select a symbol to open its details."}</p><p className="mm-hint">Arrow keys move between tiles.</p></>}
  </div>;
}
function MoverList({ title, rows, onPick }: { title: string; rows: MarketMapRow[]; onPick: (row: MarketMapRow) => void }) {
  return <div className="mm-movers"><h4>{title}</h4>{rows.length ? rows.map(row => <button key={row.id} onClick={() => onPick(row)}><span>{row.symbol || (row.quote_type === "board" ? row.name : row.country)}{row.quote_type !== "board" && <small>{row.name}</small>}</span><b className={`mm-delta--${row.change_pct! > 0 ? "up" : "down"}`}>{pct(row.change_pct)}</b></button>) : <p>No reported {title.toLowerCase()}.</p>}</div>;
}
function timeLabel(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : `${d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" })} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;
}
function deltaClass(value: number | null | undefined): string {
  return `mm-delta--${value == null || value === 0 ? "flat" : value > 0 ? "up" : "down"}`;
}
