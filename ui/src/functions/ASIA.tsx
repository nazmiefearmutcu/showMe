/**
 * ASIA — Asia Markets: China A-share and Hong Kong, no login.
 *
 * One backend function (ASIA) serves seven views grouped as tabs: Board,
 * Flows, Boards, Company, Hot, Baskets and Explorer. Data comes from keyless
 * public endpoints. Every panel states its source and fetch time; a provider
 * that is down or an input that cannot be used is named in a notice above the
 * view, with the controls still in place so the user can correct it. A missing
 * number is a dash, never a zero. There is no manual refresh: the function's
 * live policy keeps the view current while it is visible.
 */
import { useMemo, useState, type ReactNode } from "react";
import {
  DataGrid,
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
  type DataGridColumn,
} from "@/design-system";
import { BarChart, TimeSeriesChart, Treemap } from "@/viz";
import { useFunction, type UseFunctionResult } from "@/lib/useFunction";
import { LoadStatePill, SegmentedControl, FunctionControlGroup } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  asOfLabel,
  BASKET_OPTIONS,
  BOARD_KIND_OPTIONS,
  basketPartialNote,
  basketStats,
  boardsWithoutCount,
  boardTiles,
  cellText,
  DASH,
  DAY_OPTIONS,
  dateCategories,
  describeState,
  ENDPOINT_CATALOG,
  ENDPOINT_CATEGORIES,
  EXPLORER_REGION_OPTIONS,
  endpointsIn,
  isNumericColumn,
  nextAsiaSort,
  sortAsiaRows,
  type AsiaSort,
  recordCountLabel,
  explorerColumns,
  filterRows,
  FLOW_OPTIONS,
  fmtChangePct,
  fmtCompact,
  fmtFixed,
  MARKET_OPTIONS,
  marginPoints,
  numberOrNull,
  seriesValues,
  SORT_OPTIONS,
  textOrNull,
  toneOf,
  VIEW_OPTIONS,
  type AsiaPayload,
  type AsiaRow,
  type AsiaView,
  type Tone,
} from "./asia-model";

const ROW_LIMIT = 50;
const EXPLORER_FORMATS = ["table", "json"] as const;
/** The listing column each "Top by" key ranks on, so the grid opens in the order the user chose. */
const SORT_COLUMN: Record<string, string> = {
  turnover: "turnover",
  change: "change_pct",
  volume: "volume",
};

function toneStyle(tone: Tone): { color?: string } {
  if (tone === "positive") return { color: "var(--positive)" };
  if (tone === "negative") return { color: "var(--negative)" };
  return {};
}

function numCol(
  key: string,
  header: string,
  fmt: (v: unknown) => string,
  signed = false,
): DataGridColumn<AsiaRow> {
  return {
    key,
    header,
    numeric: true,
    align: "right",
    sortable: true,
    render: (row) => (
      <span style={signed ? toneStyle(toneOf(row[key])) : undefined}>{fmt(row[key])}</span>
    ),
  };
}

function textCol(key: string, header: string): DataGridColumn<AsiaRow> {
  return {
    key,
    header,
    sortable: true,
    render: (row) => textOrNull(row[key]) ?? DASH,
  };
}

function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
      {children}
    </div>
  );
}

/** A table's own source and fetch time, so each grid states where its rows came from. */
function TableStamp({
  source,
  asOf,
}: {
  source: string | null | undefined;
  asOf: string | null | undefined;
}) {
  return (
    <div style={{ fontSize: 11, color: "var(--text-mute)" }}>
      {source ?? "Eastmoney public endpoints (keyless)"} · as of {asOfLabel(asOf)}
    </div>
  );
}

function SourceLine({
  source,
  asOf,
  rows,
}: {
  source: string | null | undefined;
  asOf: string | null | undefined;
  rows: number;
}) {
  return (
    <>
      <StatusSection
        label="source"
        value={source ?? "Eastmoney public endpoints (keyless)"}
      />
      <StatusDivider />
      <StatusSection label="as of" value={asOfLabel(asOf)} />
      <StatusDivider />
      <StatusSection label="rows" value={rows} />
    </>
  );
}

// ─────────────────────────────────────────── Board

function BoardView({
  payload,
  market,
  onMarket,
  sort,
  onSort,
  query,
  onQuery,
}: {
  payload: AsiaPayload;
  market: string;
  onMarket: (m: string) => void;
  sort: string;
  onSort: (s: string) => void;
  query: string;
  onQuery: (q: string) => void;
}) {
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const visible = useMemo(
    () => filterRows(rows, query, ["symbol", "name", "code"]),
    [rows, query],
  );
  const columns = useMemo<DataGridColumn<AsiaRow>[]>(
    () => [
      textCol("symbol", "Symbol"),
      textCol("name", "Name"),
      numCol("last", "Last", (v) => fmtFixed(v, 2)),
      numCol("change_pct", "Chg %", fmtChangePct, true),
      numCol("turnover", "Turnover", (v) => fmtCompact(v)),
      numCol("volume", "Volume", (v) => fmtCompact(v)),
      numCol("high", "High", (v) => fmtFixed(v, 2)),
      numCol("low", "Low", (v) => fmtFixed(v, 2)),
    ],
    [],
  );
  return (
    <div className="u-grid-gap-14">
      <Toolbar>
        <SegmentedControl
          label="Market"
          value={market}
          options={[...MARKET_OPTIONS]}
          onChange={(v) => onMarket(String(v))}
        />
        <SegmentedControl
          label="Top by"
          value={sort}
          options={SORT_OPTIONS.map((s) => ({ value: s, label: s }))}
          onChange={(v) => onSort(String(v))}
        />
        <input
          aria-label="Filter listings"
          placeholder="Filter by code or name"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          style={{ marginLeft: "auto", minWidth: 180 }}
        />
      </Toolbar>
      <DataGrid
        // Remount on a new ranking key: the grid applies its default sort once, on mount.
        key={sort}
        columns={columns}
        rows={visible}
        rowKey={(r, i) => `${String(r.symbol ?? i)}-${i}`}
        density="compact"
        defaultSortKey={SORT_COLUMN[sort] ?? "turnover"}
        defaultSortDir="descending"
        ariaLabel="Top listings"
        empty={<Empty title="No listings" body="Nothing matches the filter." />}
      />
    </div>
  );
}

// ─────────────────────────────────────────── Flows

function flowColumns(flow: string): DataGridColumn<AsiaRow>[] {
  if (flow === "hsgt") {
    return [
      textCol("date", "Date"),
      numCol("north_total_turnover", "North turnover", (v) => fmtCompact(v)),
      numCol("north_total_net", "North net", (v) => fmtCompact(v), true),
      numCol("south_total_turnover", "South turnover", (v) => fmtCompact(v)),
      numCol("south_total_net", "South net", (v) => fmtCompact(v), true),
    ];
  }
  if (flow === "margin") {
    return [
      textCol("date", "Date"),
      numCol("financing_balance", "Financing", (v) => fmtCompact(v)),
      numCol("financing_buy", "Financing buy", (v) => fmtCompact(v)),
      numCol("financing_repay", "Financing repay", (v) => fmtCompact(v)),
      numCol("lending_balance", "Lending", (v) => fmtCompact(v)),
    ];
  }
  return [
    textCol("date", "Date"),
    numCol("main_net", "Main net", (v) => fmtCompact(v), true),
    numCol("super_large_net", "Super-large net", (v) => fmtCompact(v), true),
    numCol("large_net", "Large net", (v) => fmtCompact(v), true),
    numCol("close", "Close", (v) => fmtFixed(v, 2)),
    numCol("change_pct", "Chg %", fmtChangePct, true),
  ];
}

function FlowsView({
  payload,
  flow,
  onFlow,
  days,
  onDays,
  symbol,
  onSymbol,
}: {
  payload: AsiaPayload;
  flow: string;
  onFlow: (f: string) => void;
  days: number;
  onDays: (d: number) => void;
  symbol: string;
  onSymbol: (s: string) => void;
}) {
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const categories = useMemo(() => dateCategories(rows), [rows]);
  const source = payload.source ?? null;
  const asOf = payload.as_of ?? null;

  const chart =
    flow === "hsgt" ? (
      <BarChart
        categories={categories}
        series={[
          {
            id: "north",
            label: "Northbound turnover",
            values: seriesValues(rows, "north_total_turnover"),
          },
          {
            id: "south",
            label: "Southbound turnover",
            values: seriesValues(rows, "south_total_turnover"),
          },
        ]}
        mode="grouped"
        height={220}
        source={source}
        asOf={asOf}
        exportName="asia-hsgt"
        emptyText="No Stock Connect rows for this window."
        note={
          payload.net_published === false
            ? "The provider publishes turnover for these days but no net figure; net is shown as a gap."
            : undefined
        }
      />
    ) : flow === "margin" ? (
      <TimeSeriesChart
        series={[
          {
            id: "fin",
            label: "Financing balance (CNY)",
            points: marginPoints(rows),
            kind: "area",
          },
        ]}
        height={220}
        hidePresets
        hideValueModes
        source={source}
        asOf={asOf}
        exportName="asia-margin"
        emptyText="No margin rows for this window."
      />
    ) : (
      <BarChart
        categories={categories}
        series={[
          { id: "main", label: "Main net (CNY)", values: seriesValues(rows, "main_net") },
          {
            id: "small",
            label: "Small orders net (CNY)",
            values: seriesValues(rows, "small_net"),
          },
        ]}
        mode="grouped"
        colorBySign
        height={220}
        source={source}
        asOf={asOf}
        exportName="asia-fund-flow"
        emptyText="No fund flow rows for this symbol."
      />
    );

  return (
    <div className="u-grid-gap-14">
      <Toolbar>
        <SegmentedControl
          label="Flow"
          value={flow}
          options={FLOW_OPTIONS.map((f) => ({ value: f, label: f.replace("_", " ") }))}
          onChange={(v) => onFlow(String(v))}
        />
        <SegmentedControl
          label="Days"
          value={days}
          options={DAY_OPTIONS.map((d) => ({ value: d, label: String(d) }))}
          onChange={(v) => onDays(Number(v))}
        />
        {flow === "fund_flow" ? (
          <input
            aria-label="A-share code"
            placeholder="600519"
            value={symbol}
            onChange={(event) => onSymbol(event.target.value)}
            style={{ minWidth: 120 }}
          />
        ) : null}
      </Toolbar>
      {chart}
      <DataGrid
        columns={flowColumns(flow)}
        rows={rows}
        rowKey={(r, i) => `${String(r.date ?? i)}-${i}`}
        density="compact"
        ariaLabel="Flow rows"
        empty={
          <Empty title="No rows" body="The provider returned no rows for this window." />
        }
      />
    </div>
  );
}

// ─────────────────────────────────────────── Boards

function BoardsView({
  payload,
  boardKind,
  onBoardKind,
  drill,
  onDrill,
}: {
  payload: AsiaPayload;
  boardKind: string;
  onBoardKind: (k: string) => void;
  drill: string;
  onDrill: (code: string) => void;
}) {
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const inDrill = Boolean(drill);
  const tiles = useMemo(() => (inDrill ? [] : boardTiles(rows)), [inDrill, rows]);
  const columns = useMemo<DataGridColumn<AsiaRow>[]>(
    () =>
      inDrill
        ? [
            textCol("symbol", "Symbol"),
            textCol("name", "Name"),
            numCol("last", "Last", (v) => fmtFixed(v, 2)),
            numCol("change_pct", "Chg %", fmtChangePct, true),
            numCol("turnover", "Turnover", (v) => fmtCompact(v)),
          ]
        : [
            textCol("name", "Board"),
            numCol("change_pct", "Chg %", fmtChangePct, true),
            numCol("turnover_rate", "Turnover %", (v) => fmtFixed(v, 2)),
            numCol("constituents", "Stocks", (v) => fmtCompact(v, 0)),
            numCol("up_count", "Up", (v) => fmtCompact(v, 0)),
            numCol("down_count", "Down", (v) => fmtCompact(v, 0)),
            textCol("leader_name", "Leader"),
            numCol("leader_change_pct", "Leader chg %", fmtChangePct, true),
          ],
    [inDrill],
  );
  const unsized = inDrill ? 0 : boardsWithoutCount(rows);
  return (
    <div className="u-grid-gap-14">
      <Toolbar>
        <SegmentedControl
          label="Type"
          value={boardKind}
          options={BOARD_KIND_OPTIONS.map((k) => ({ value: k, label: k }))}
          onChange={(v) => onBoardKind(String(v))}
        />
        {inDrill ? (
          <button type="button" onClick={() => onDrill("")}>
            All boards
          </button>
        ) : (
          <span style={{ color: "var(--text-mute)", fontSize: 12 }}>
            Select a board to list its constituents.
          </span>
        )}
      </Toolbar>
      {!inDrill && tiles.length > 0 ? (
        <Treemap
          nodes={tiles}
          colorDomain={0.03}
          height={260}
          source={payload.source ?? null}
          asOf={payload.as_of ?? null}
          exportName="asia-boards"
          emptyText="No board tiles."
          onSelect={(code) => onDrill(code)}
          note={`Tile area = stocks in the board (provider member count). Colour = board change. Select a board to list its stocks.${unsized > 0 ? ` ${unsized} ${unsized === 1 ? "board" : "boards"} without a member count yet ${unsized === 1 ? "is" : "are"} not drawn; ${unsized === 1 ? "it stays" : "they stay"} in the ranking below.` : ""}`}
        />
      ) : !inDrill && rows.length > 0 ? (
        <p role="status" style={{ color: "var(--text-mute)", fontSize: 12 }}>
          No board has a member count yet, so no tiles are drawn. The ranking below is complete; tiles fill in as the provider answers.
        </p>
      ) : null}
      <DataGrid
        columns={columns}
        rows={rows}
        rowKey={(r, i) => `${String(r.board_code ?? r.symbol ?? i)}-${i}`}
        density="compact"
        ariaLabel={inDrill ? "Board constituents" : "Board ranking"}
        onRowClick={(row) => {
          if (inDrill) return;
          const code = textOrNull(row.board_code);
          if (code) onDrill(code);
        }}
        empty={<Empty title="No boards" body="The provider returned no boards." />}
      />
    </div>
  );
}

// ─────────────────────────────────────────── Company

function CompanyView({
  payload,
  symbol,
  onSymbol,
}: {
  payload: AsiaPayload;
  symbol: string;
  onSymbol: (s: string) => void;
}) {
  const holders = payload.blocks?.holders;
  const financials = payload.blocks?.financials;
  const holderRows = useMemo(() => holders?.rows ?? [], [holders]);
  const financialRows = useMemo(() => financials?.rows ?? [], [financials]);
  return (
    <div className="u-grid-gap-14">
      <Toolbar>
        <input
          aria-label="A-share code for company data"
          placeholder="600519 or 000001"
          value={symbol}
          onChange={(event) => onSymbol(event.target.value)}
          style={{ minWidth: 160 }}
        />
        <span style={{ color: "var(--text-mute)", fontSize: 12 }}>
          {payload.symbol ? `Showing ${payload.symbol}` : "A-shares only"}
        </span>
      </Toolbar>
      <h3 style={{ margin: "4px 0 0", fontSize: 13 }}>Top free-float holders</h3>
      <TableStamp source={payload.source} asOf={payload.as_of} />
      {holders?.status === "provider_unavailable" ? (
        <Empty
          title="Holders unavailable"
          body={holders.message ?? "The endpoint did not answer."}
        />
      ) : (
        <DataGrid
          columns={[
            numCol("rank", "#", (v) =>
              numberOrNull(v) === null ? DASH : String(numberOrNull(v)),
            ),
            textCol("holder", "Holder"),
            textCol("holder_type", "Type"),
            numCol("shares", "Shares", (v) => fmtCompact(v)),
            numCol("free_float_pct", "Free float %", (v) => fmtFixed(v, 2)),
            textCol("share_change", "Change"),
            textCol("end_date", "Report"),
          ]}
          rows={holderRows}
          rowKey={(r, i) => `${String(r.rank ?? i)}-${i}`}
          density="compact"
          ariaLabel="Top holders"
          empty={
            <Empty
              title="No holder rows"
              body="No holder list was returned for this code."
            />
          }
        />
      )}
      <h3 style={{ margin: "4px 0 0", fontSize: 13 }}>Financial summary</h3>
      <TableStamp source={payload.source} asOf={payload.as_of} />
      {financials?.status === "provider_unavailable" ? (
        <Empty
          title="Financials unavailable"
          body={financials.message ?? "The endpoint did not answer."}
        />
      ) : (
        <DataGrid
          columns={[
            textCol("report_date", "Period"),
            numCol("revenue", "Revenue", (v) => fmtCompact(v)),
            numCol("net_profit", "Net profit", (v) => fmtCompact(v)),
            numCol("eps", "EPS", (v) => fmtFixed(v, 2)),
            numCol("roe_pct", "ROE %", (v) => fmtFixed(v, 2)),
            numCol("gross_margin_pct", "Gross margin %", (v) => fmtFixed(v, 2)),
            numCol("revenue_yoy_pct", "Revenue YoY %", (v) => fmtChangePct(v), true),
            numCol("profit_yoy_pct", "Profit YoY %", (v) => fmtChangePct(v), true),
          ]}
          rows={financialRows}
          rowKey={(r, i) => `${String(r.report_date ?? i)}-${i}`}
          density="compact"
          ariaLabel="Financial summary"
          empty={
            <Empty
              title="No financial rows"
              body="No financial summary was returned for this code."
            />
          }
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────── Hot

function HotView({ payload }: { payload: AsiaPayload }) {
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const unnamed = rows.filter((r) => !textOrNull(r.name)).length;
  const tencentNamed = rows.filter((r) => r.name_source === "tencent").length;
  return (
    <div className="u-grid-gap-14">
      <TableStamp source={payload.source} asOf={payload.as_of} />
      {tencentNamed > 0 ? (
        <div role="status" style={{ fontSize: 12, color: "var(--text-mute)" }}>
          {tencentNamed} of {rows.length} names come from the Tencent quote feed, because the
          Eastmoney quote lookup did not return them.
        </div>
      ) : null}
      {unnamed > 0 ? (
        <div role="status" style={{ fontSize: 12, color: "var(--text-mute)" }}>
          {unnamed} of {rows.length} names could not be resolved by either quote feed; those rows
          show a dash.
        </div>
      ) : null}
      <DataGrid
        columns={[
          numCol("rank", "Rank", (v) =>
            numberOrNull(v) === null ? DASH : String(numberOrNull(v)),
          ),
          textCol("symbol", "Symbol"),
          textCol("name", "Name"),
        ]}
        rows={rows}
        rowKey={(r, i) => `${String(r.symbol ?? i)}-${i}`}
        density="compact"
        ariaLabel="Popularity ranking"
        empty={<Empty title="No ranking" body="The popularity feed returned no rows." />}
      />
    </div>
  );
}

// ─────────────────────────────────────────── Baskets

function BasketsView({
  payload,
  basket,
  onBasket,
}: {
  payload: AsiaPayload;
  basket: string;
  onBasket: (b: string) => void;
}) {
  const rows = useMemo(() => payload.rows ?? [], [payload.rows]);
  const stats = useMemo(() => basketStats(rows), [rows]);
  const label = BASKET_OPTIONS.find((b) => b.id === basket)?.label ?? basket;
  const partialNote = basketPartialNote(payload.summary);
  return (
    <div className="u-grid-gap-14">
      <Toolbar>
        <SegmentedControl
          label="Basket"
          value={basket}
          options={BASKET_OPTIONS.map((b) => ({ value: b.id, label: b.label }))}
          onChange={(v) => onBasket(String(v))}
        />
      </Toolbar>
      <div
        style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
        aria-label="Basket breadth"
      >
        <Pill tone="muted" variant="soft" withDot={false}>
          {label}: {stats.priced} of {stats.listed} priced
        </Pill>
        <Pill tone="positive" variant="soft" withDot={false}>
          {stats.advancers} up
        </Pill>
        <Pill tone="negative" variant="soft" withDot={false}>
          {stats.decliners} down
        </Pill>
        <Pill tone="muted" variant="soft" withDot={false}>
          {stats.unchanged} flat
        </Pill>
        <Pill tone="muted" variant="soft" withDot={false}>
          median {fmtChangePct(stats.medianChangePct)}
        </Pill>
      </div>
      {partialNote ? (
        <p role="note" style={{ color: "var(--text-mute)", fontSize: 12, margin: 0 }}>
          {partialNote}
        </p>
      ) : null}
      <BarChart
        categories={rows.map((r) => textOrNull(r.symbol) ?? DASH)}
        series={[
          {
            id: "chg",
            label: "Change %",
            values: rows.map((r) => numberOrNull(r.change_pct)),
          },
        ]}
        colorBySign
        valueFormat={{ suffix: "%", decimals: 2 }}
        height={200}
        source={payload.source ?? null}
        asOf={payload.as_of ?? null}
        exportName={`asia-basket-${basket}`}
        emptyText="No quotes for this basket."
      />
      <DataGrid
        columns={[
          textCol("symbol", "Symbol"),
          textCol("name", "Name"),
          numCol("last", "Last", (v) => fmtFixed(v, 2)),
          numCol("change_pct", "Chg %", fmtChangePct, true),
          numCol("volume", "Volume", (v) => fmtCompact(v)),
          textCol("currency", "Ccy"),
          {
            key: "error",
            header: "Gap reason",
            render: (row) => (
              <span style={{ color: "var(--text-mute)" }}>
                {textOrNull(row.error) ?? DASH}
              </span>
            ),
          },
        ]}
        rows={rows}
        rowKey={(r, i) => `${String(r.symbol ?? i)}-${i}`}
        density="compact"
        ariaLabel="Basket names"
        empty={<Empty title="No names" body="This basket has no names." />}
      />
    </div>
  );
}

// ─────────────────────────────────────────── Explorer

interface ExplorerState {
  category: string;
  onCategory: (c: string) => void;
  region: string;
  onRegion: (r: string) => void;
  endpoint: string;
  onEndpoint: (id: string) => void;
  symbol: string;
  onSymbol: (s: string) => void;
  board: string;
  onBoard: (b: string) => void;
  format: string;
  onFormat: (f: string) => void;
  query: string;
  onQuery: (q: string) => void;
  onExecute: () => void;
  executed: boolean;
}

function ExplorerView({ payload, state }: { payload: AsiaPayload; state: ExplorerState }) {
  // A search looks across every category; without one the category tab decides the list.
  const catalog = useMemo(
    () =>
      filterRows<AsiaRow>(
        (state.query.trim() ? ENDPOINT_CATALOG : endpointsIn(state.category)) as unknown as AsiaRow[],
        state.query,
        ["id", "category", "title", "description"],
      ),
    [state.query, state.category],
  );
  const selected = ENDPOINT_CATALOG.find((e) => e.id === state.endpoint);
  const takes = new Set<string>(selected?.params ?? []);
  const results = useMemo(
    () => (state.executed ? (payload.rows ?? []) : []),
    [payload.rows, state.executed],
  );
  const resultColumns = useMemo(() => explorerColumns(results), [results]);
  // The result grid is sorted here (controlled), so a header click reorders the rows the table shows.
  const [resultSort, setResultSort] = useState<AsiaSort>({ key: null, dir: "none" });
  const sortedResults = useMemo(
    () => sortAsiaRows(results, resultSort.key, resultSort.dir),
    [results, resultSort],
  );
  return (
    <div className="u-grid-gap-14">
      <Toolbar>
        <input
          aria-label="Search endpoints"
          placeholder="Search endpoints"
          value={state.query}
          onChange={(event) => state.onQuery(event.target.value)}
          style={{ minWidth: 180 }}
        />
      </Toolbar>
      <div style={{ overflowX: "auto" }}>
        <SegmentedControl
          label="Category"
          value={state.category}
          options={ENDPOINT_CATEGORIES.map((c) => ({ value: c, label: c }))}
          onChange={(v) => state.onCategory(String(v))}
        />
      </div>
      <DataGrid
        columns={[
          textCol("category", "Category"),
          textCol("title", "Endpoint"),
          textCol("description", "What it returns"),
        ]}
        rows={catalog}
        rowKey={(r) => String(r.id)}
        density="compact"
        ariaLabel="Endpoint catalogue"
        onRowClick={(row) => state.onEndpoint(String(row.id))}
        empty={<Empty title="No endpoints" body="Nothing matches the search." />}
      />
      <Toolbar>
        <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
          {selected ? `${selected.title} (${selected.id})` : "Pick an endpoint above"}
        </span>
        {takes.has("symbol") ? (
          <input
            aria-label="Endpoint symbol"
            placeholder="600519"
            value={state.symbol}
            onChange={(event) => state.onSymbol(event.target.value)}
            style={{ minWidth: 110 }}
          />
        ) : null}
        {takes.has("board") ? (
          <input
            aria-label="Endpoint board"
            placeholder="BK1326"
            value={state.board}
            onChange={(event) => state.onBoard(event.target.value)}
            style={{ minWidth: 100 }}
          />
        ) : null}
        <SegmentedControl
          label="Region"
          value={state.region}
          options={EXPLORER_REGION_OPTIONS.map((r) => ({ value: r, label: r }))}
          onChange={(v) => state.onRegion(String(v))}
        />
        <button type="button" disabled={!selected} onClick={state.onExecute}>
          Execute
        </button>
        <SegmentedControl
          label="View"
          value={state.format}
          options={EXPLORER_FORMATS.map((f) => ({ value: f, label: f }))}
          onChange={(v) => state.onFormat(String(v))}
        />
      </Toolbar>
      {!state.executed ? null : (
        <div
          role="status"
          style={{ fontSize: 12, color: "var(--text-mute)", display: "flex", gap: 10, flexWrap: "wrap" }}
        >
          <span>{recordCountLabel(results.length)}</span>
          <span>{payload.source ?? "Eastmoney public endpoints (keyless)"}</span>
          <span>fetched {asOfLabel(payload.as_of)}</span>
        </div>
      )}
      {!state.executed ? null : state.format === "json" ? (
        <pre
          aria-label="Endpoint JSON"
          style={{ maxHeight: 360, overflow: "auto", fontSize: 11 }}
        >
          {JSON.stringify(results, null, 2)}
        </pre>
      ) : (
        <DataGrid
          sortBy={resultSort.key ?? undefined}
          sortDir={resultSort.dir}
          onSort={(key) => setResultSort((current) => nextAsiaSort(current, key))}
          columns={resultColumns.map((key): DataGridColumn<AsiaRow> => {
            const numeric = isNumericColumn(results, key);
            return {
              key,
              header: key,
              sortable: true,
              numeric,
              align: numeric ? "right" : undefined,
              render: (row: AsiaRow) =>
                numeric ? (
                  <span style={{ fontVariantNumeric: "tabular-nums" }}>{cellText(row[key])}</span>
                ) : (
                  cellText(row[key])
                ),
            };
          })}
          rows={sortedResults}
          rowKey={(_r, i) => `${i}`}
          density="compact"
          ariaLabel="Endpoint result"
          empty={
            <Empty
              title="No records"
              body="The endpoint returned no records for these inputs."
            />
          }
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────── Pane

interface ViewControls {
  market: string;
  setMarket: (m: string) => void;
  sort: string;
  setSort: (s: string) => void;
  boardQuery: string;
  setBoardQuery: (q: string) => void;
  flow: string;
  setFlow: (f: string) => void;
  days: number;
  setDays: (d: number) => void;
  symbol: string;
  setSymbol: (s: string) => void;
  boardKind: string;
  setBoardKind: (k: string) => void;
  drill: string;
  setDrill: (code: string) => void;
  basket: string;
  setBasket: (b: string) => void;
  explorer: ExplorerState;
}

function ViewBody({
  view,
  payload,
  controls,
}: {
  view: AsiaView;
  payload: AsiaPayload;
  controls: ViewControls;
}) {
  switch (view) {
    case "board":
      return (
        <BoardView
          payload={payload}
          market={controls.market}
          onMarket={controls.setMarket}
          sort={controls.sort}
          onSort={controls.setSort}
          query={controls.boardQuery}
          onQuery={controls.setBoardQuery}
        />
      );
    case "flows":
      return (
        <FlowsView
          payload={payload}
          flow={controls.flow}
          onFlow={controls.setFlow}
          days={controls.days}
          onDays={controls.setDays}
          symbol={controls.symbol}
          onSymbol={controls.setSymbol}
        />
      );
    case "boards":
      return (
        <BoardsView
          payload={payload}
          boardKind={controls.boardKind}
          onBoardKind={controls.setBoardKind}
          drill={controls.drill}
          onDrill={controls.setDrill}
        />
      );
    case "company":
      return (
        <CompanyView
          payload={payload}
          symbol={controls.symbol}
          onSymbol={controls.setSymbol}
        />
      );
    case "hot":
      return <HotView payload={payload} />;
    case "baskets":
      return (
        <BasketsView
          payload={payload}
          basket={controls.basket}
          onBasket={controls.setBasket}
        />
      );
    case "explorer":
      return <ExplorerView payload={payload} state={controls.explorer} />;
    default:
      return null;
  }
}

function paramsFor(
  view: AsiaView,
  c: {
    market: string;
    sort: string;
    flow: string;
    days: number;
    symbol: string;
    boardKind: string;
    drill: string;
    basket: string;
    endpoint: string;
    board: string;
    region: string;
    runNonce: number;
  },
): Record<string, unknown> {
  switch (view) {
    case "board":
      return { view, market: c.market, sort: c.sort, limit: ROW_LIMIT };
    case "flows":
      return c.flow === "fund_flow"
        ? { view, flow: c.flow, days: c.days, symbol: c.symbol }
        : { view, flow: c.flow, days: c.days };
    case "boards":
      return c.drill
        ? { view, board_kind: c.boardKind, board: c.drill }
        : { view, board_kind: c.boardKind, with_totals: true };
    case "company":
      return { view, symbol: c.symbol };
    case "hot":
      return { view, limit: ROW_LIMIT };
    case "baskets":
      return { view, basket: c.basket };
    case "explorer":
      // Nothing is requested until EXECUTE; the run counter makes each press a new request.
      // The region filter applies to a result that is already on screen, so it is sent with it.
      return c.endpoint && c.runNonce > 0
        ? {
            view,
            endpoint: c.endpoint,
            symbol: c.symbol,
            board: c.board,
            days: 60,
            limit: ROW_LIMIT,
            sort: "turnover",
            region: c.region,
            run: c.runNonce,
          }
        : { view };
    default:
      return { view };
  }
}

export function ASIAPane({ code }: FunctionPaneProps) {
  const [view, setView] = usePersistentOption<AsiaView>(
    "asia.view",
    VIEW_OPTIONS.map((v) => v.id),
    "board",
  );
  const [market, setMarket] = usePersistentOption("asia.market", MARKET_OPTIONS, "CN");
  const [sort, setSort] = usePersistentOption("asia.sort", SORT_OPTIONS, "turnover");
  const [flow, setFlow] = usePersistentOption("asia.flow", FLOW_OPTIONS, "hsgt");
  const [days, setDays] = usePersistentOption("asia.days", DAY_OPTIONS, 20);
  const [boardKind, setBoardKind] = usePersistentOption(
    "asia.boardKind",
    BOARD_KIND_OPTIONS,
    "industry",
  );
  const [basket, setBasket] = usePersistentOption(
    "asia.basket",
    BASKET_OPTIONS.map((b) => b.id),
    "india",
  );
  const [symbol, setSymbol] = usePersistentString("asia.symbol", "600519");
  const [endpoint, setEndpoint] = usePersistentString("asia.endpoint", "");
  const [format, setFormat] = usePersistentOption("asia.format", EXPLORER_FORMATS, "table");
  const [board, setBoard] = usePersistentString("asia.board", "");
  const [drill, setDrill] = useState("");
  const [boardQuery, setBoardQuery] = useState("");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [runNonce, setRunNonce] = useState(0);
  const [executed, setExecuted] = useState(false);
  const [category, setCategory] = usePersistentOption(
    "asia.explorerCategory",
    ENDPOINT_CATEGORIES,
    "Realtime",
  );
  const [region, setRegion] = usePersistentOption(
    "asia.region",
    EXPLORER_REGION_OPTIONS,
    "ALL",
  );

  const params = useMemo(
    () =>
      paramsFor(view, {
        market,
        sort,
        flow,
        days,
        symbol,
        boardKind,
        drill,
        basket,
        endpoint,
        board,
        region,
        runNonce,
      }),
    [
      view,
      market,
      sort,
      flow,
      days,
      symbol,
      boardKind,
      drill,
      basket,
      endpoint,
      board,
      region,
      runNonce,
    ],
  );

  const result: UseFunctionResult<AsiaPayload> = useFunction<AsiaPayload>({
    code,
    params,
    autoRefreshMs: view === "explorer" ? false : undefined,
  });
  const { state, data, error } = result;
  const payload: AsiaPayload | undefined = data?.data;
  const rows = payload?.rows?.length ?? 0;
  const notice =
    describeState(
      payload,
      state === "error" ? (error ?? new Error("The request failed.")) : undefined,
    ) ??
    (payload?.warnings?.length
      ? { title: "Note", body: payload.warnings.join(" ") }
      : null);

  const controls: ViewControls = {
    market,
    setMarket: (value) => setMarket(value as typeof market),
    sort,
    setSort: (value) => setSort(value as typeof sort),
    boardQuery,
    setBoardQuery,
    flow,
    setFlow: (value) => setFlow(value as typeof flow),
    days,
    setDays: (value) => setDays(value as typeof days),
    symbol,
    setSymbol,
    boardKind,
    setBoardKind: (value) => setBoardKind(value as typeof boardKind),
    drill,
    setDrill,
    basket,
    setBasket,
    explorer: {
      category,
      onCategory: (value) => setCategory(value as typeof category),
      region,
      onRegion: (value) => {
        setRegion(value as typeof region);
      },
      endpoint,
      onEndpoint: (id) => {
        setEndpoint(id);
        setExecuted(false);
        setRunNonce(0);
      },
      symbol,
      onSymbol: setSymbol,
      board,
      onBoard: setBoard,
      format,
      onFormat: (value) => setFormat(value as typeof format),
      query: catalogQuery,
      onQuery: setCatalogQuery,
      onExecute: () => {
        setExecuted(true);
        setRunNonce((n) => n + 1);
      },
      executed,
    },
  };

  const pillStatus =
    state === "error" ? "error" : (payload?.status ?? data?.status ?? null);
  const viewLabel = VIEW_OPTIONS.find((v) => v.id === view)?.label ?? view;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Asia markets"
          subtitle="China A-share and Hong Kong · keyless public endpoints"
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {viewLabel}
              </Pill>
              <LoadStatePill state={state} status={pillStatus} />
            </FunctionControlGroup>
          }
        />
        <div style={{ padding: "6px 12px 0" }}>
          <Tabs
            variant="segmented"
            ariaLabel="Asia panels"
            items={VIEW_OPTIONS.map((v) => ({ id: v.id, label: v.label }))}
            active={view}
            onChange={(id) => {
              setView(id as AsiaView);
              setDrill("");
            }}
          />
        </div>
        <PaneBody>
          {state === "idle" || (state === "loading" && !payload) ? (
            <Skeleton height={300} />
          ) : (
            <div className="u-grid-gap-14">
              {notice ? (
                <div role="status" style={{ fontSize: 12, color: "var(--warn)" }}>
                  <strong>{notice.title}.</strong> {notice.body}
                </div>
              ) : null}
              <ViewBody view={view} payload={payload ?? {}} controls={controls} />
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <SourceLine source={payload?.source} asOf={payload?.as_of} rows={rows} />
          <StatusDivider />
          <StatusSection label="view" value={view} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

export default ASIAPane;
