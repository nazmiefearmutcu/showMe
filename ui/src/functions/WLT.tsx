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

export interface WalletHolding {
  symbol?: string | null;
  name?: string | null;
  contract: string;
  balance: number | null;
  price_usd?: number | null;
  usd_value?: number | null;
  price_source?: string | null;
  priced: boolean;
  flagged?: boolean;
  /** Token verification from the provider: true, false, or null when the payload sent no flag. */
  verified?: boolean | null;
  share?: number | null;
  /** Synthetic tail row ("OTHER") built in the UI; never sent by the backend. */
  other?: boolean;
  /** For the OTHER row: how many tokens it groups, and how many of those are unpriced. */
  count?: number;
  unpriced?: number;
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
  verified_count?: number;
  unverified_count?: number;
  verification_unknown_count?: number;
  type_counts?: Record<string, number>;
  unclassified_count?: number;
  /** Why some tokens have no price on this read (keyless lookup cap, rate limit). */
  price_notes?: string[];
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

/** Holdings shown before the long tail is grouped into OTHER (Show all lifts the cap). */
export const TOP_HOLDINGS = 10;
export type VerificationFilter = "all" | "verified" | "unverified";
const VERIFICATION_IDS: readonly VerificationFilter[] = ["all", "verified", "unverified"];
const VERIFICATION_OPTIONS = [
  { value: "all", label: "All" },
  { value: "verified", label: "Verified" },
  { value: "unverified", label: "Unverified" },
] as const;

/**
 * Verification filter over holdings. The native coin has no contract to verify, so the filter never
 * hides it. "Unverified" includes tokens whose status is unknown, because the provider sent no flag.
 */
export function filterByVerification(
  rows: readonly WalletHolding[],
  filter: VerificationFilter,
): WalletHolding[] {
  if (filter === "all") return [...rows];
  return rows.filter((r) => {
    if (r.contract === "native") return true;
    return filter === "verified" ? r.verified === true : r.verified !== true;
  });
}

/** Totals over a set of holdings: priced USD sum, priced and unpriced counts, rows shown. */
export function holdingsTotals(rows: readonly WalletHolding[]): {
  pricedUsd: number;
  priced: number;
  unpriced: number;
  shown: number;
} {
  let pricedUsd = 0;
  let priced = 0;
  let unpriced = 0;
  for (const r of rows) {
    if (typeof r.usd_value === "number" && Number.isFinite(r.usd_value)) {
      pricedUsd += r.usd_value;
      priced += 1;
    } else {
      unpriced += 1;
    }
  }
  return { pricedUsd, priced, unpriced, shown: rows.length };
}

/** Head (largest by USD, already sorted) and the long tail beyond `top`. */
export function splitHoldings(
  rows: readonly WalletHolding[],
  top: number = TOP_HOLDINGS,
): { head: WalletHolding[]; tail: WalletHolding[] } {
  return { head: rows.slice(0, top), tail: rows.slice(top) };
}

/** One synthetic OTHER row for the tail. Its value is the priced tail sum; unpriced tokens stay gaps. */
export function otherRow(tail: readonly WalletHolding[]): WalletHolding {
  const totals = holdingsTotals(tail);
  const shareSum = tail.reduce(
    (acc, r) => (typeof r.share === "number" ? acc + r.share : acc),
    0,
  );
  return {
    symbol: "OTHER",
    name: null,
    contract: "__other__",
    balance: null,
    price_usd: null,
    usd_value: totals.priced > 0 ? totals.pricedUsd : null,
    price_source: null,
    priced: totals.priced > 0,
    flagged: false,
    verified: null,
    share: totals.priced > 0 ? shareSum : null,
    other: true,
    count: tail.length,
    unpriced: totals.unpriced,
  };
}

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
  const all = useMemo(() => (payload.rows ?? []) as WalletHolding[], [payload.rows]);
  const [verification, setVerification] = usePersistentOption<VerificationFilter>(
    "showme.wlt-verification",
    VERIFICATION_IDS,
    "all",
  );
  const [showAll, setShowAll] = useState(false);
  const total = typeof payload.total_usd === "number" ? payload.total_usd : null;

  const filtered = useMemo(() => filterByVerification(all, verification), [all, verification]);
  const totals = useMemo(() => holdingsTotals(filtered), [filtered]);
  const { head, tail } = useMemo(() => splitHoldings(filtered), [filtered]);
  const tableRows = useMemo<WalletHolding[]>(
    () => (showAll || tail.length === 0 ? filtered : [...head, otherRow(tail)]),
    [showAll, tail, head, filtered],
  );
  const slices = useMemo<DonutSlice[]>(
    () =>
      filtered
        .filter((r) => r.priced && typeof r.usd_value === "number" && r.usd_value > 0)
        .map((r) => ({
          id: r.contract,
          label: r.symbol || shortAddress(r.contract),
          value: r.usd_value as number,
        })),
    [filtered],
  );
  const unknownTokens = all.filter((r) => r.contract !== "native" && r.verified == null).length;

  const cols = useMemo<DataGridColumn<WalletHolding>[]>(
    () => [
      {
        key: "token",
        header: "Token",
        render: (r) =>
          r.other ? (
            <span style={mutedStyle}>
              OTHER · {r.count ?? 0} tokens
              {r.unpriced ? ` · ${r.unpriced} unpriced` : ""}
            </span>
          ) : (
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
        render: (r) => (r.other ? "—" : fmtAmount(r.balance)),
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
        render: (r) => (typeof r.share === "number" ? `${(r.share * 100).toFixed(2)}%` : "—"),
      },
      {
        key: "status",
        header: "Status",
        width: 200,
        render: (r) => (
          <span style={statusCellStyle}>
            {r.other ? null : r.priced ? (
              <Pill tone="positive" variant="soft" withDot={false}>
                priced
              </Pill>
            ) : (
              <Pill tone="muted" variant="soft" withDot={false}>
                unpriced
              </Pill>
            )}
            <VerificationBadge row={r} />
          </span>
        ),
      },
    ],
    [],
  );

  if (all.length === 0) {
    return (
      <Empty
        title="No holdings"
        body={payload.reason ?? "No balance was found for this address on this chain."}
        icon="◇"
      />
    );
  }

  const filterLabel = VERIFICATION_OPTIONS.find((o) => o.value === verification)?.label ?? "All";
  return (
    <div className="u-grid-gap-14">
      <section style={statRow} aria-label="Wallet summary">
        <StatCard
          label="Priced total"
          value={fmtUsd(
            verification === "all" ? total : totals.priced > 0 ? totals.pricedUsd : null,
          )}
          caption={
            verification === "all"
              ? "USD, priced holdings"
              : `USD, priced ${filterLabel.toLowerCase()} holdings (native coin included)`
          }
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
      <div style={controlRowStyle}>
        <SegmentedControl
          label="Tokens"
          title="Token verification filter"
          value={verification}
          options={VERIFICATION_OPTIONS}
          onChange={(v) => setVerification(v as VerificationFilter)}
        />
        {filtered.length > TOP_HOLDINGS ? (
          <button
            type="button"
            aria-pressed={showAll}
            onClick={() => setShowAll((v) => !v)}
            style={showAllStyle}
          >
            {showAll ? `Show top ${TOP_HOLDINGS} + OTHER` : `Show all ${filtered.length}`}
          </button>
        ) : null}
      </div>
      {unknownTokens > 0 ? (
        <p style={methodStyle}>
          {unknownTokens} token{unknownTokens === 1 ? "" : "s"} with unknown verification: the provider sent
          no verification flag. They appear under Unverified and are never labelled verified.
        </p>
      ) : null}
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
      {filtered.length === 0 ? (
        <Empty
          title="No holdings match this filter"
          body="Switch the token filter to All to see every holding."
          icon="◇"
        />
      ) : (
        <>
          <DataGrid
            columns={cols}
            rows={tableRows}
            rowKey={(r, idx) => `${r.contract}-${idx}`}
            density="compact"
          />
          <div style={totalRowStyle} data-testid="wlt-total">
            <span style={totalLabelStyle}>Total</span>
            <span>{totals.shown} shown</span>
            <span>priced {fmtUsd(totals.pricedUsd)}</span>
            <span>{totals.unpriced} unpriced</span>
          </div>
        </>
      )}
      {(payload.price_notes ?? []).map((note) => (
        <p key={note} style={methodStyle} data-testid="wlt-price-note">
          {note}
        </p>
      ))}
      {payload.methodology ? <p style={methodStyle}>{payload.methodology}</p> : null}
    </div>
  );
}

function VerificationBadge({ row }: { row: WalletHolding }) {
  if (row.other || row.contract === "native") return null;
  if (row.verified === true) {
    return (
      <Pill tone="positive" variant="soft" withDot={false}>
        verified
      </Pill>
    );
  }
  if (row.verified === false) {
    return (
      <span title="The provider marks this token unverified">
        <Pill tone="warn" variant="soft" withDot={false}>
          unverified
        </Pill>
      </span>
    );
  }
  return (
    <span title="The provider sent no verification flag for this token">
      <Pill tone="muted" variant="soft" withDot={false}>
        verification unknown
      </Pill>
    </span>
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
const controlRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 10,
  alignItems: "center",
  justifyContent: "space-between",
};
const showAllStyle: CSSProperties = {
  padding: "4px 10px",
  cursor: "pointer",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  background: "var(--surface-3)",
  color: "var(--text-secondary)",
  fontSize: "var(--font-size-xs)",
};
const statusCellStyle: CSSProperties = { display: "inline-flex", flexWrap: "wrap", gap: 4 };
const mutedStyle: CSSProperties = { color: "var(--text-mute)" };
const totalRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 16,
  padding: "8px 10px",
  borderTop: "1px solid var(--border-strong)",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-xs)",
  color: "var(--text-secondary)",
};
const totalLabelStyle: CSSProperties = {
  color: "var(--text-primary)",
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};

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
