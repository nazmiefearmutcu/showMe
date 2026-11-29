/**
 * SWQ — read-only swap quote preview (Solana).
 *
 * Pick the token you pay and the token you receive (mint addresses), an amount
 * and a maximum slippage. The pane shows the indicative output, the minimum
 * received at that slippage, the aggregator's reported price impact and the
 * route legs. Quote only: nothing is signed, built into a transaction, or sent.
 *
 * Honesty: quotes expire quickly, so the as-of time is shown and the preview
 * must be re-run for a current quote. A missing figure is a dash. A pair with no
 * route is reported as "no route", never as a zero-output quote.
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
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { Donut, type DonutSlice } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Common Solana tokens by symbol; any other token can be entered as a mint. */
const COMMON_TOKENS: readonly { symbol: string; mint: string }[] = [
  { symbol: "SOL", mint: SOL_MINT },
  { symbol: "USDC", mint: USDC_MINT },
  { symbol: "USDT", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
  { symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "WIF", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "JitoSOL", mint: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn" },
  { symbol: "mSOL", mint: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So" },
  { symbol: "RAY", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  { symbol: "PYTH", mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3" },
];
const CUSTOM = "__custom__";

/** Token picker: a symbol list, or a custom mint typed in. */
function TokenField({
  label,
  mint,
  onChange,
}: {
  label: string;
  mint: string;
  onChange: (mint: string) => void;
}) {
  const known = COMMON_TOKENS.find((t) => t.mint === mint);
  const [custom, setCustom] = useState(!known);
  return (
    <label style={fieldStyle}>
      <span style={labelStyle}>{label}</span>
      <span style={{ display: "inline-flex", gap: 6 }}>
        <select
          aria-label={`${label} token`}
          value={custom ? CUSTOM : (known?.mint ?? CUSTOM)}
          onChange={(e) => {
            if (e.target.value === CUSTOM) {
              setCustom(true);
            } else {
              setCustom(false);
              onChange(e.target.value);
            }
          }}
        >
          {COMMON_TOKENS.map((t) => (
            <option key={t.mint} value={t.mint}>
              {t.symbol}
            </option>
          ))}
          <option value={CUSTOM}>Custom mint…</option>
        </select>
        {custom ? (
          <input
            aria-label={`${label} mint`}
            value={mint}
            onChange={(e) => onChange(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            placeholder="Token mint address"
            style={{ minWidth: 240 }}
          />
        ) : null}
      </span>
    </label>
  );
}

const SLIPPAGE_OPTIONS = [
  { value: "10", label: "0.1%" },
  { value: "50", label: "0.5%" },
  { value: "100", label: "1%" },
  { value: "300", label: "3%" },
] as const;
type SlippageId = (typeof SLIPPAGE_OPTIONS)[number]["value"];

interface RouteLeg {
  label: string;
  percent?: number | null;
  in_amount?: number | null;
  out_amount?: number | null;
  fee_amount?: number | null;
}

interface SwapQuote {
  out_amount?: number | null;
  min_received?: number | null;
  implied_rate?: number | null;
  price_impact_pct?: number | null;
  price_impact_mid_pct?: number | null;
  route?: RouteLeg[];
  time_taken?: number | null;
}

interface SwapPayload {
  status?: string;
  data_mode?: string;
  reason?: string | null;
  as_of?: string;
  source?: string;
  from_mint?: string;
  to_mint?: string;
  amount_in?: number | null;
  slippage_bps?: number;
  quote?: SwapQuote | null;
}

interface Applied {
  from: string;
  to: string;
  amount: number;
  slippage: SlippageId;
}

export function SWQPane({ code }: FunctionPaneProps) {
  const [fromMint, setFromMint] = useState(SOL_MINT);
  const [toMint, setToMint] = useState(USDC_MINT);
  const [amountDraft, setAmountDraft] = useState("1");
  const [slippage, setSlippage] = useState<SlippageId>("50");
  const [applied, setApplied] = useState<Applied | null>({
    from: SOL_MINT,
    to: USDC_MINT,
    amount: 1,
    slippage: "50",
  });
  const [formError, setFormError] = useState<string | null>(null);

  const { state, data, error } = useFunction<SwapPayload>({
    code,
    params: applied
      ? {
          from_mint: applied.from,
          to_mint: applied.to,
          amount: applied.amount,
          slippage_bps: applied.slippage,
        }
      : {},
    enabled: applied != null,
  });
  const payload = useMemo<SwapPayload>(
    () => (data?.data && typeof data.data === "object" ? (data.data as SwapPayload) : {}),
    [data?.data],
  );
  const quote = payload.quote ?? null;
  // Mid-based impact when both USD prices exist; otherwise the aggregator's reported figure.
  const impact = quote?.price_impact_mid_pct ?? quote?.price_impact_pct ?? null;
  const route = useMemo<RouteLeg[]>(() => quote?.route ?? [], [quote]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const amount = Number(amountDraft);
    if (!fromMint.trim() || !toMint.trim()) {
      setFormError("Enter both token mint addresses.");
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      setFormError("Enter a positive amount of the token you pay.");
      return;
    }
    setFormError(null);
    setApplied({ from: fromMint.trim(), to: toMint.trim(), amount, slippage });
  };

  const slices = useMemo<DonutSlice[]>(
    () =>
      route
        .map((leg, i) => ({ id: String(i), label: leg.label, value: leg.percent ?? 0 }))
        .filter((s) => Number.isFinite(s.value) && s.value > 0),
    [route],
  );
  const cols = useMemo<DataGridColumn<RouteLeg>[]>(
    () => [
      { key: "venue", header: "Venue", render: (r) => r.label },
      {
        key: "share",
        header: "Share",
        numeric: true,
        width: 90,
        render: (r) => (typeof r.percent === "number" ? `${r.percent.toFixed(0)}%` : "—"),
      },
      {
        key: "in",
        header: "In",
        numeric: true,
        width: 120,
        render: (r) => fmtNum(r.in_amount),
      },
      {
        key: "out",
        header: "Out",
        numeric: true,
        width: 120,
        render: (r) => fmtNum(r.out_amount),
      },
    ],
    [],
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="Swap quote"
          subtitle="Solana · read-only preview · nothing is signed or sent"
          trailing={
            <FunctionControlGroup>
              <LoadStatePill state={applied ? state : "idle"} />
            </FunctionControlGroup>
          }
        />
        <form style={formStyle} onSubmit={submit}>
          <TokenField label="You pay" mint={fromMint} onChange={setFromMint} />
          <TokenField label="You receive" mint={toMint} onChange={setToMint} />
          <label style={fieldStyle}>
            <span style={labelStyle}>Amount</span>
            <input
              value={amountDraft}
              onChange={(e) => setAmountDraft(e.target.value)}
              inputMode="decimal"
              style={{ width: 120 }}
            />
          </label>
          <SegmentedControl
            label="Max slippage"
            value={slippage}
            options={SLIPPAGE_OPTIONS}
            onChange={(v) => {
              // Slippage is a request parameter: changing it re-runs the applied preview at once.
              const next = v as SlippageId;
              setSlippage(next);
              setApplied((prev) => (prev ? { ...prev, slippage: next } : prev));
            }}
          />
          <button type="submit" className="btn">
            Preview quote
          </button>
          {formError ? (
            <span
              role="alert"
              className="u-text-warn"
              style={{ fontSize: "var(--font-size-xs)" }}
            >
              {formError}
            </span>
          ) : null}
        </form>
        <PaneBody>
          {!applied ? (
            <Empty
              title="Enter a swap"
              body="Choose the tokens and an amount to preview a quote."
              icon="◇"
            />
          ) : state === "loading" || state === "idle" ? (
            <Skeleton height={260} />
          ) : state === "error" ? (
            <Empty
              title="Quote failed"
              body={error?.message ?? "The request failed."}
              icon="!"
            />
          ) : payload.status === "invalid_input" ? (
            <Empty
              title="Check the swap"
              body={payload.reason ?? "The inputs could not be quoted."}
              icon="!"
            />
          ) : payload.status === "empty" ? (
            <Empty
              title="No route"
              body={payload.reason ?? "No route was found for this pair and amount."}
              icon="◇"
            />
          ) : payload.status === "provider_unavailable" || !quote ? (
            <Empty
              title="Quote unavailable"
              body={payload.reason ?? "The quote service did not answer."}
              icon="!"
            />
          ) : (
            <div className="u-grid-gap-14">
              <section style={statRow} aria-label="Quote summary">
                <StatCard
                  label="You receive (est.)"
                  value={fmtNum(quote.out_amount)}
                  caption="output tokens"
                  tone="positive"
                />
                <StatCard
                  label="Minimum received"
                  value={fmtNum(quote.min_received)}
                  caption={`after ${((payload.slippage_bps ?? 50) / 100).toFixed(2)}% max slippage`}
                  tone="neutral"
                />
                <StatCard
                  label="Rate"
                  value={fmtNum(quote.implied_rate)}
                  caption="output per 1 input"
                  tone="neutral"
                />
                <StatCard
                  label="Price impact"
                  value={
                    impact == null ? "—" : `${impact.toFixed(3)}%`
                  }
                  caption={
                    quote.price_impact_mid_pct != null
                      ? "vs mid (USD prices)"
                      : "as reported by the aggregator"
                  }
                  tone={impact != null && impact > 1 ? "negative" : "neutral"}
                />
              </section>
              {slices.length > 0 ? (
                <Donut
                  slices={slices}
                  maxSlices={8}
                  centerLabel="Route"
                  title="Route split"
                  subtitle="Share of the input routed through each venue"
                  height={220}
                  source={payload.source ?? "jupiter_lite_api"}
                  asOf={payload.as_of ?? null}
                  note="Indicative. Quotes expire; re-run the preview for a current quote."
                  exportName="swq-route"
                  testId="swq-route"
                />
              ) : null}
              {route.length > 0 ? (
                <DataGrid
                  columns={cols}
                  rows={route}
                  rowKey={(_r, idx) => idx}
                  density="compact"
                />
              ) : null}
              <p style={noteStyle}>
                Read-only quote from {payload.source ?? "jupiter_lite_api"}. Decimals are
                read from each mint. Nothing is signed, built into a transaction or
                submitted. Re-run the preview before trading.
              </p>
            </div>
          )}
        </PaneBody>
        <PaneFooter>
          <StatusSection label="source" value={payload.source ?? "jupiter_lite_api"} />
          <StatusDivider />
          <StatusSection label="mode" value={payload.data_mode ?? "—"} />
          <StatusDivider />
          <StatusSection
            label="as of"
            value={payload.as_of ? payload.as_of.slice(0, 19).replace("T", " ") : "—"}
          />
        </PaneFooter>
      </Pane>
    </div>
  );
}

function fmtNum(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: 6 });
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
const statRow: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: 10,
  fontVariantNumeric: "tabular-nums",
};
const noteStyle: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-xs)",
  color: "var(--text-mute)",
  lineHeight: 1.5,
};
