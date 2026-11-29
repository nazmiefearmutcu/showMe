/**
 * WLT — read-only wallet view for one public address.
 *
 * No key and no wallet connection: paste a public address, pick its chain.
 * Holdings show each token with balance, USD price, USD value and share of the
 * priced total, plus a donut of the priced allocation (OTHER bucket for the
 * tail). Activity lists transactions classified as SWAP, SEND, RECEIVE or OTHER
 * from their own legs, plus UNCLASSIFIED rows that could not be parsed. Filters
 * are by type and each row links to its explorer.
 *
 * Honesty: a holding with no independent price is "unpriced" and is excluded
 * from the share and the donut; it is never shown as zero. A transaction that
 * could not be parsed is marked unclassified. Every panel names its source and
 * as-of time. Nothing is signed or sent.
 */
import { useMemo, useState, type CSSProperties, type FormEvent } from "react";
import {
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { Donut, formatCompact, type DonutSlice } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentOption } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";

interface WalletLeg {
  direction: "in" | "out";
  symbol: string;
  amount: number;
  contract: string;
}

interface WalletHolding {
  symbol?: string | null;
  name?: string | null;
  contract: string;
  balance: number;
  price_usd?: number | null;
  usd_value?: number | null;
  price_source?: string | null;
  priced: boolean;
  flagged?: boolean;
  share?: number | null;
}

interface WalletActivity {
  hash: string;
  timestamp?: string | null;
  status?: string;
  classified?: boolean;
  type?: string;
  legs?: WalletLeg[];
  explorer_url?: string | null;
}

interface WalletPayload {
  status?: string;
  data_mode?: string;
  section?: string;
  chain?: string;
  address?: string;
  as_of?: string;
  reason?: string | null;
  source?: string[];
  rows?: (WalletHolding | WalletActivity)[];
  total_usd?: number | null;
  priced_count?: number;
  unpriced_count?: number;
  flagged_count?: number;
  type_counts?: Record<string, number>;
  unclassified_count?: number;
  methodology?: string;
}

const CHAIN_OPTIONS = [
  { value: "ethereum", label: "ETH" },
  { value: "base", label: "BASE" },
  { value: "solana", label: "SOL" },
] as const;
type ChainId = (typeof CHAIN_OPTIONS)[number]["value"];
const CHAIN_IDS = CHAIN_OPTIONS.map((o) => o.value);

const VIEW_OPTIONS = [
  { id: "holdings", label: "Holdings" },
  { id: "activity", label: "Activity" },
] as const;
type ViewId = (typeof VIEW_OPTIONS)[number]["id"];
const VIEW_IDS = VIEW_OPTIONS.map((o) => o.id);

const TYPE_OPTIONS = [
  { id: "ALL", label: "All" },
  { id: "SWAP", label: "Swap" },
  { id: "SEND", label: "Send" },
  { id: "RECEIVE", label: "Receive" },
  { id: "OTHER", label: "Other" },
  { id: "UNCLASSIFIED", label: "Unclassified" },
] as const;
type TypeId = (typeof TYPE_OPTIONS)[number]["id"];
const TYPE_IDS = TYPE_OPTIONS.map((o) => o.id);

export function WLTPane({ code }: FunctionPaneProps) {
  const [chain, setChain] = usePersistentOption<ChainId>(
    "showme.wlt-chain",
    CHAIN_IDS,
    "ethereum",
  );
  const [view, setView] = usePersistentOption<ViewId>(
    "showme.wlt-view",
    VIEW_IDS,
    "holdings",
  );
  const [typeFilter, setTypeFilter] = usePersistentOption<TypeId>(
    "showme.wlt-type",
    TYPE_IDS,
    "ALL",
  );
  const [draft, setDraft] = useState("");
  const [address, setAddress] = useState("");

  const { state, data, error } = useFunction<WalletPayload>({
    code,
    params: { chain, address, section: view },
    enabled: address.length > 0,
  });
  const payload = useMemo<WalletPayload>(
    () => (data?.data && typeof data.data === "object" ? (data.data as WalletPayload) : {}),
    [data?.data],
  );
  const status = payload.status ?? (address ? "—" : "idle");
  const asOf = payload.as_of ?? null;
  const sources = payload.source?.length
    ? payload.source.join(", ")
    : (data?.sources?.join(", ") ?? "—");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setAddress(draft.trim());
  };

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Wallet"
          subtitle={
            address
              ? `${chain} · ${shortAddress(address)} · read-only`
              : "Public address, read-only · no key, no signing"
          }
          trailing={
            <FunctionControlGroup>
              <SegmentedControl
                label="Chain"
                value={chain}
                options={CHAIN_OPTIONS}
                onChange={(v) => setChain(v as ChainId)}
              />
              <LoadStatePill state={address ? state : "idle"} />
            </FunctionControlGroup>
          }
        />
        <form style={formStyle} onSubmit={submit}>
          <label style={fieldStyle}>
            <span style={labelStyle}>Address</span>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={
                chain === "solana" ? "base58 public address" : "0x public address"
              }
              spellCheck={false}
              autoComplete="off"
              style={{ minWidth: 300 }}
            />
          </label>
          <button type="submit" className="btn" disabled={!draft.trim()}>
            Read wallet
          </button>
        </form>
        <div style={tabBarStyle}>
          <Tabs
            variant="segmented"
            ariaLabel="Wallet view"
            items={VIEW_OPTIONS.map((o) => ({ id: o.id, label: o.label }))}
            active={view}
            onChange={(id) => setView(id as ViewId)}
          />
        </div>
        <PaneBody>
          {!address ? (
            <Empty
              title="Paste a public address"
              body="Holdings and activity are read from public chain data. Nothing is signed and no wallet is connected."
              icon="◇"
            />
          ) : state === "loading" || state === "idle" ? (
            <Skeleton height={320} />
          ) : state === "error" ? (
            <Empty
              title="Wallet read failed"
              body={error?.message ?? "The request failed."}
              icon="!"
            />
          ) : status === "invalid_input" || status === "provider_unavailable" ? (
            <Empty
              title={
                status === "invalid_input" ? "Check the address" : "Wallet data unavailable"
              }
              body={payload.reason ?? "The chain data source did not answer."}
              icon="!"
            />
          ) : view === "holdings" ? (
            <HoldingsView payload={payload} />
          ) : (
            <ActivityView
              payload={payload}
              typeFilter={typeFilter}
              onTypeFilter={(t) => setTypeFilter(t)}
            />
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value={sources} />
          <StatusDivider />
          <StatusSection label="mode" value={payload.data_mode ?? "—"} />
          <StatusDivider />
          <StatusSection
            label="as of"
            value={asOf ? asOf.slice(0, 16).replace("T", " ") : "—"}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

function HoldingsView({ payload }: { payload: WalletPayload }) {
  const rows = useMemo(() => (payload.rows ?? []) as WalletHolding[], [payload.rows]);
  const total = typeof payload.total_usd === "number" ? payload.total_usd : null;
  const slices = useMemo<DonutSlice[]>(
    () =>
      rows
        .filter((r) => r.priced && typeof r.usd_value === "number" && r.usd_value > 0)
        .map((r) => ({
          id: r.contract,
          label: r.symbol || shortAddress(r.contract),
          value: r.usd_value as number,
        })),
    [rows],
  );
  const cols = useMemo<DataGridColumn<WalletHolding>[]>(
    () => [
      {
        key: "token",
        header: "Token",
        render: (r) => (
          <span>
            {r.symbol || shortAddress(r.contract)}
            {r.flagged ? (
              <Pill tone="negative" variant="soft" withDot={false}>
                flagged
              </Pill>
            ) : null}
          </span>
        ),
      },
      {
        key: "balance",
        header: "Balance",
        numeric: true,
        width: 120,
        render: (r) => fmtAmount(r.balance),
      },
      {
        key: "price",
        header: "Price",
        numeric: true,
        width: 110,
        render: (r) => fmtPrice(r.price_usd),
      },
      {
        key: "value",
        header: "USD value",
        numeric: true,
        width: 120,
        render: (r) => fmtUsd(r.usd_value),
      },
      {
        key: "share",
        header: "% of port",
        numeric: true,
        width: 96,
        render: (r) =>
          typeof r.share === "number" ? `${(r.share * 100).toFixed(2)}%` : "—",
      },
      {
        key: "status",
        header: "Status",
        width: 110,
        render: (r) =>
          r.priced ? (
            <Pill tone="positive" variant="soft" withDot={false}>
              priced
            </Pill>
          ) : (
            <Pill tone="muted" variant="soft" withDot={false}>
              unpriced
            </Pill>
          ),
      },
    ],
    [],
  );

  if (rows.length === 0) {
    return (
      <Empty
        title="No holdings"
        body={payload.reason ?? "No balance was found for this address on this chain."}
        icon="◇"
      />
    );
  }
  return (
    <div className="u-grid-gap-14">
      <section style={statRow} aria-label="Wallet summary">
        <StatCard
          label="Priced total"
          value={fmtUsd(total)}
          caption="USD, priced holdings"
          tone="neutral"
        />
        <StatCard
          label="Priced"
          value={String(payload.priced_count ?? 0)}
          caption="holdings with a price"
          tone="neutral"
        />
        <StatCard
          label="Unpriced"
          value={String(payload.unpriced_count ?? 0)}
          caption="excluded from share"
          tone="neutral"
        />
        <StatCard
          label="Flagged"
          value={String(payload.flagged_count ?? 0)}
          caption="marked by the indexer"
          tone="neutral"
        />
      </section>
      {slices.length > 0 ? (
        <Donut
          slices={slices}
          maxSlices={8}
          centerLabel="Priced total"
          title="Allocation"
          subtitle="Priced holdings by USD value; the tail is grouped as OTHER"
          height={260}
          source={(payload.source ?? []).join(", ") || null}
          asOf={payload.as_of ?? null}
          note="Unpriced holdings are not in the allocation."
          exportName="wlt-allocation"
          testId="wlt-donut"
        />
      ) : null}
      <DataGrid columns={cols} rows={rows} rowKey={(r, idx) => `${r.contract}-${idx}`} density="compact" />
      {payload.methodology ? <p style={methodStyle}>{payload.methodology}</p> : null}
    </div>
  );
}

function ActivityView({
  payload,
  typeFilter,
  onTypeFilter,
}: {
  payload: WalletPayload;
  typeFilter: TypeId;
  onTypeFilter: (t: TypeId) => void;
}) {
  const all = useMemo(() => (payload.rows ?? []) as WalletActivity[], [payload.rows]);
  const rows = useMemo(
    () => (typeFilter === "ALL" ? all : all.filter((r) => rowMatchesType(r, typeFilter))),
    [all, typeFilter],
  );
  const cols = useMemo<DataGridColumn<WalletActivity>[]>(
    () => [
      { key: "time", header: "Time", width: 150, render: (r) => fmtTime(r.timestamp) },
      {
        key: "type",
        header: "Type",
        width: 100,
        render: (r) =>
          r.classified === false ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              unclassified
            </Pill>
          ) : (
            <Pill
              tone={r.type === "SWAP" ? "accent" : "muted"}
              variant="soft"
              withDot={false}
            >
              {r.type ?? "OTHER"}
            </Pill>
          ),
      },
      { key: "assets", header: "Assets", render: (r) => legText(r.legs ?? []) },
      {
        key: "status",
        header: "Status",
        width: 90,
        render: (r) =>
          r.status === "failed" ? <span className="u-text-warn">failed</span> : "ok",
      },
      {
        key: "tx",
        header: "Tx",
        width: 110,
        render: (r) =>
          r.explorer_url ? (
            <a href={r.explorer_url} target="_blank" rel="noopener noreferrer">
              {shortAddress(r.hash, 6, 4)}
            </a>
          ) : (
            shortAddress(r.hash, 6, 4)
          ),
      },
    ],
    [],
  );
  const counts = payload.type_counts ?? {};

  return (
    <div className="u-grid-gap-14">
      <div style={filterRow} role="group" aria-label="Activity type">
        <Tabs
          variant="segmented"
          ariaLabel="Activity type filter"
          items={TYPE_OPTIONS.map((o) => ({
            id: o.id,
            label:
              o.id === "ALL"
                ? `${o.label} ${all.length}`
                : `${o.label} ${counts[o.id] ?? 0}`,
          }))}
          active={typeFilter}
          onChange={(id) => onTypeFilter(id as TypeId)}
        />
      </div>
      {all.length === 0 ? (
        <Empty
          title="No transactions"
          body={payload.reason ?? "No transactions were found for this address."}
          icon="◇"
        />
      ) : rows.length === 0 ? (
        <Empty
          title={`No ${typeFilter.toLowerCase()} transactions`}
          body="Try another type filter."
          icon="◇"
        />
      ) : (
        <DataGrid columns={cols} rows={rows} rowKey={(r) => r.hash} density="compact" />
      )}
      {(payload.unclassified_count ?? 0) > 0 ? (
        <p style={methodStyle}>
          {payload.unclassified_count} transactions are listed as unclassified (outside the sampled window).
          They are not counted as OTHER.
        </p>
      ) : null}
      {payload.methodology ? <p style={methodStyle}>{payload.methodology}</p> : null}
    </div>
  );
}

/** Unclassified rows match only the Unclassified filter, never Other. */
export function rowMatchesType(row: WalletActivity, filter: TypeId): boolean {
  if (filter === "ALL") return true;
  if (filter === "UNCLASSIFIED") return row.classified === false || row.type === "UNCLASSIFIED";
  if (row.classified === false) return false;
  return row.type === filter;
}

function legText(legs: WalletLeg[]): string {
  if (legs.length === 0) return "—";
  return legs
    .map(
      (l) =>
        `${l.direction === "out" ? "−" : "+"}${formatCompact(l.amount, 4)} ${l.symbol}`,
    )
    .join(" · ");
}

function shortAddress(value: string, head = 6, tail = 4): string {
  if (!value || value.length <= head + tail + 1) return value || "—";
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function fmtAmount(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return formatCompact(v, 4);
}

function fmtPrice(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-US", { maximumSignificantDigits: 6 });
}

function fmtUsd(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return iso.slice(0, 16).replace("T", " ");
}

const formStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "flex-end",
  gap: 10,
  padding: "10px 16px",
  borderBottom: "1px solid var(--border-subtle)",
};
const fieldStyle: CSSProperties = { display: "grid", gap: 4 };
const labelStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};
const tabBarStyle: CSSProperties = { padding: "8px 16px" };
const filterRow: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8 };
const statRow: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
  fontVariantNumeric: "tabular-nums",
};
const methodStyle: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  lineHeight: 1.5,
};
