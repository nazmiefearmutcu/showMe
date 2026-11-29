/**
 * CACS — Corporate action calendar (Awareness-backed, market-wide).
 *
 * Dividends (by ex-date) and splits from the Awareness corporate calendar: US rows from Zacks, Borsa
 * Istanbul rows from KAP. Rows are grouped by day. A split's factor is shown as text (1-for-19, 3-for-2)
 * with its direction; a missing amount, yield, market cap or ratio shows as the missing sentinel. Nothing
 * is estimated. Filters (days, type, market, minimum market cap) are sent to the function.
 */
import { useMemo } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Skeleton,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { formatMissing } from "@/lib/format";
import {
  FunctionControlGroup,
  LoadStatePill,
  RefreshButton,
  SegmentedControl,
} from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { AwarenessUnavailable } from "./awareness/AwarenessUnavailable";
import { ProviderHealthStrip } from "./awareness/ProviderHealthStrip";
import type { AwarenessMeta, DatasetFreshness } from "./awareness/types";
import { isHttpUrl } from "./awareness/cal-format";
import "@/styles/awareness-corpact.css";

export interface CacsRow {
  type?: "dividend" | "split" | string | null;
  symbol?: string | null;
  company?: string | null;
  date?: string | null;
  status?: string | null;
  provider?: string | null;
  url?: string | null;
  amount?: number | null;
  currency?: string | null;
  yield_pct?: number | null;
  pay_date?: string | null;
  record_date?: string | null;
  net_amount?: number | null;
  market_cap_musd?: number | null;
  ratio?: string | null;
  new_per_old?: number | null;
  kind?: "forward" | "reverse" | string | null;
  factor?: string | null;
}

interface CacsPayload {
  status?: string;
  reason?: string | null;
  rows?: CacsRow[] | null;
  counts?: { dividend?: number; split?: number } | null;
  matched?: number | null;
  truncated?: boolean | null;
  filters?: { dropped_no_market_cap?: number | null } | null;
  next_actions?: string[] | null;
  meta?: AwarenessMeta;
  dataset_freshness?: DatasetFreshness[] | null;
}

const DAY_OPTIONS = ["7", "14", "30", "60"] as const;
const TYPE_OPTIONS = ["all", "dividend", "split"] as const;
const MARKET_OPTIONS = ["all", "us", "tr"] as const;
const CAP_OPTIONS = ["0", "100", "1000", "10000"] as const;

const CAP_LABEL: Record<string, string> = {
  "0": "Any market cap",
  "100": "≥ $100M",
  "1000": "≥ $1B",
  "10000": "≥ $10B",
};

export function CACSPane({ code }: FunctionPaneProps) {
  const [days, setDays] = usePersistentOption("showme.cacs.days", DAY_OPTIONS, "14");
  const [type, setType] = usePersistentOption("showme.cacs.type", TYPE_OPTIONS, "all");
  const [market, setMarket] = usePersistentOption("showme.cacs.market", MARKET_OPTIONS, "all");
  const [cap, setCap] = usePersistentOption("showme.cacs.mincap", CAP_OPTIONS, "0");

  const params = useMemo(() => {
    const p: Record<string, unknown> = {
      days_ahead: Number(days),
      types: type === "all" ? "dividend,split" : type,
      market,
    };
    if (cap !== "0") p.min_market_cap_musd = Number(cap);
    return p;
  }, [days, type, market, cap]);

  const { state, data, error, refetch } = useFunction<CacsPayload>({ code, params });
  const payload: CacsPayload = data?.data ?? {};
  const status = payload.status ?? "—";
  const unavailable = status === "provider_unavailable";
  const meta: AwarenessMeta = payload.meta ?? {};
  const rows = useMemo<CacsRow[]>(
    () => (Array.isArray(payload.rows) ? payload.rows : []),
    [payload.rows],
  );
  const dividends = rows.filter((r) => r.type === "dividend").length;
  const splits = rows.filter((r) => r.type === "split").length;
  const dayGroups = useMemo(() => groupByDay(rows), [rows]);
  const droppedNoCap =
    typeof payload.filters?.dropped_no_market_cap === "number" ? payload.filters.dropped_no_market_cap : 0;
  const warnings: string[] = Array.isArray(data?.warnings)
    ? data.warnings.filter(
        (w): w is string =>
          typeof w === "string" &&
          w.trim() !== "" &&
          // The floor note below already reports the rows dropped for lacking a market cap.
          !(droppedNoCap > 0 && w.startsWith("min_market_cap_musd:")),
      )
    : [];

  const body = (() => {
    if (state === "loading" || state === "idle") {
      return (
        <div className="u-grid-gap-8">
          <Skeleton height={20} />
          <Skeleton height={20} />
          <Skeleton height={20} width="80%" />
        </div>
      );
    }
    if (state === "error") {
      return (
        <Empty
          title="Function error"
          body={error?.message ?? "—"}
          icon="!"
          action={
            <button type="button" className="btn" onClick={refetch}>
              Retry
            </button>
          }
        />
      );
    }
    if (unavailable) {
      return (
        <AwarenessUnavailable
          reason={payload.reason ?? null}
          onRetry={refetch}
          subject="corporate action calendar"
        />
      );
    }
    if (rows.length === 0) {
      return (
        <Empty
          title="No corporate actions in this window"
          body={
            payload.reason ??
            "No dividend or split rows in the Awareness calendar for these filters. Nothing is estimated."
          }
        />
      );
    }
    return (
      <div className="aw-cacs">
        {dayGroups.map((day) => (
          <section
            key={day.date}
            className="aw-cacs__day"
            aria-label={`Corporate actions on ${fmtDay(day.date)}`}
          >
            <header className="aw-cacs__dayhead">
              <span className="aw-cacs__dayname">{fmtDay(day.date)}</span>
              <span className="aw-cacs__daycount">
                {day.dividends.length} dividend{day.dividends.length === 1 ? "" : "s"} ·{" "}
                {day.splits.length} split{day.splits.length === 1 ? "" : "s"}
              </span>
            </header>
            {day.dividends.length > 0 ? <DividendTable rows={day.dividends} /> : null}
            {day.splits.length > 0 ? <SplitTable rows={day.splits} /> : null}
          </section>
        ))}
        {payload.truncated ? (
          <p className="aw-cacs__note">
            Showing the first {rows.length} of {payload.matched ?? "more"} rows. Narrow the filters to see the rest.
          </p>
        ) : null}
        <p className="aw-cacs__note">
          Amounts are cash per share in the row's currency (USD for US, TRY for Borsa Istanbul). Yield is as
          the provider states it. A split factor reads as new shares per old: 1-for-19 is a reverse split,
          3-for-2 a forward split.
        </p>
      </div>
    );
  })();

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Corporate actions"
          subtitle={`${dividends} dividends · ${splits} splits · next ${days} days`}
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={state} status={status} />
              <RefreshButton
                loading={state === "loading"}
                onClick={refetch}
                title="Refresh the corporate action calendar"
              />
            </FunctionControlGroup>
          }
        />
        <div className="aw-cacs__toolbar" role="toolbar" aria-label="Corporate action filters">
          <SegmentedControl
            label="DAYS"
            title="Days ahead"
            value={days}
            options={DAY_OPTIONS.map((d) => ({ value: d, label: `${d}d` }))}
            onChange={setDays}
          />
          <SegmentedControl
            label="TYPE"
            title="Corporate action type"
            value={type}
            options={[
              { value: "all", label: "All" },
              { value: "dividend", label: "Dividends" },
              { value: "split", label: "Splits" },
            ]}
            onChange={setType}
          />
          <SegmentedControl
            label="MARKET"
            title="Market"
            value={market}
            options={[
              { value: "all", label: "All" },
              { value: "us", label: "US" },
              { value: "tr", label: "Borsa Istanbul" },
            ]}
            onChange={setMarket}
          />
          <label className="aw-field">
            <span className="aw-field__label">Min market cap</span>
            <select
              className="aw-select"
              aria-label="Minimum market cap"
              value={cap}
              onChange={(e) => setCap(e.target.value as (typeof CAP_OPTIONS)[number])}
            >
              {CAP_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {CAP_LABEL[c]}
                </option>
              ))}
            </select>
          </label>
        </div>
        <ProviderHealthStrip
          providers={meta.providers}
          feedHealth={meta.feed_health}
          generatedAt={meta.generated_at}
          datasets={payload.dataset_freshness}
          relied={(payload as { freshness?: unknown } | null | undefined)?.freshness}
        />
        <PaneBody>
          {droppedNoCap > 0 || warnings.length > 0 ? (
            <div className="aw-cacs__notes">
              {droppedNoCap > 0 ? (
                <p className="aw-cacs__note">
                  {droppedNoCap === 1
                    ? "1 row without a market cap is hidden by the floor"
                    : `${droppedNoCap} rows without a market cap are hidden by the floor`}
                </p>
              ) : null}
              {warnings.map((w, i) => (
                <p key={`${i}-${w}`} className="aw-cacs__note">
                  {w}
                </p>
              ))}
            </div>
          ) : null}
          {body}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "awareness"} />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="rows" value={rows.length} />
          <StatusDivider />
          <StatusSection label="type" value={type} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

interface DayGroup {
  date: string;
  dividends: CacsRow[];
  splits: CacsRow[];
}

/** Rows grouped by ex-date (rows arrive sorted by date, then market cap). */
function groupByDay(rows: CacsRow[]): DayGroup[] {
  const groups = new Map<string, DayGroup>();
  for (const row of rows) {
    const key = row.date ?? "";
    let group = groups.get(key);
    if (!group) {
      group = { date: key, dividends: [], splits: [] };
      groups.set(key, group);
    }
    if (row.type === "dividend") group.dividends.push(row);
    else if (row.type === "split") group.splits.push(row);
  }
  return Array.from(groups.values());
}

function DividendTable({ rows }: { rows: CacsRow[] }) {
  return (
    <table className="aw-cacs__table" aria-label="Dividends">
      <thead>
        <tr>
          <th scope="col">Symbol</th>
          <th scope="col">Ex-date</th>
          <th scope="col" className="aw-num">Amount</th>
          <th scope="col" className="aw-num">Yield %</th>
          <th scope="col">Pay date</th>
          <th scope="col" className="aw-num">Mkt cap</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`div-${r.symbol ?? ""}-${i}`}>
            <td>
              <SymbolCell row={r} />
            </td>
            <td>{fmtDay(r.date)}</td>
            <td className="aw-num">{fmtAmount(r.amount, r.currency)}</td>
            <td className="aw-num">{fmtPct(r.yield_pct)}</td>
            <td>{fmtDay(r.pay_date)}</td>
            <td className="aw-num">{fmtCap(r.market_cap_musd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SplitTable({ rows }: { rows: CacsRow[] }) {
  return (
    <table className="aw-cacs__table" aria-label="Splits">
      <thead>
        <tr>
          <th scope="col">Symbol</th>
          <th scope="col">Date</th>
          <th scope="col">Factor</th>
          <th scope="col" className="aw-num">New per old</th>
          <th scope="col" className="aw-num">Mkt cap</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`split-${r.symbol ?? ""}-${i}`}>
            <td>
              <SymbolCell row={r} />
            </td>
            <td>{fmtDay(r.date)}</td>
            <td>
              <span className="aw-cacs__factor">{r.factor ?? formatMissing}</span>{" "}
              <span className="aw-cacs__kind">{kindLabel(r.kind)}</span>
            </td>
            <td className="aw-num">{fmtNumber(r.new_per_old)}</td>
            <td className="aw-num">{fmtCap(r.market_cap_musd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Symbol and company; the company is linked only when the row carries an http(s) url. */
function SymbolCell({ row }: { row: CacsRow }) {
  const name = row.company ?? null;
  return (
    <span className="aw-cacs__symbol">
      <span className="aw-cacs__ticker">{row.symbol ?? formatMissing}</span>
      {name ? (
        isHttpUrl(row.url) ? (
          <a
            className="aw-cacs__company"
            href={row.url!.trim()}
            target="_blank"
            rel="noopener noreferrer"
          >
            {name}
          </a>
        ) : (
          <span className="aw-cacs__company">{name}</span>
        )
      ) : null}
    </span>
  );
}

function kindLabel(kind: string | null | undefined): string {
  if (kind === "forward") return "forward";
  if (kind === "reverse") return "reverse";
  return formatMissing;
}

function fmtDay(v: string | null | undefined): string {
  if (!v) return formatMissing;
  const d = new Date(`${String(v).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return formatMissing;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function fmtNumber(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return formatMissing;
  return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function fmtAmount(v: number | null | undefined, currency: string | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return formatMissing;
  return `${v.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${currency || formatMissing}`;
}

function fmtPct(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return formatMissing;
  return `${v.toFixed(2)}%`;
}

/** Market cap is given in millions of USD. */
function fmtCap(musd: number | null | undefined): string {
  if (typeof musd !== "number" || !Number.isFinite(musd)) return formatMissing;
  if (musd >= 1_000_000) return `$${(musd / 1_000_000).toFixed(2)}T`;
  if (musd >= 1_000) return `$${(musd / 1_000).toFixed(1)}B`;
  return `$${musd.toFixed(0)}M`;
}
