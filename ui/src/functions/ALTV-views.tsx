/**
 * ALTV result views for the income, contract and market analysers.
 *
 * Each view renders one backend envelope. Every value is a decimal fraction for a
 * percentage and a named unit for money. A null is drawn as an em dash, never as zero,
 * and each view names what was not supplied or not fetched.
 */
import type { ReactNode } from "react";
import { DataGrid, StatCard } from "@/design-system";
import { BarChart, formatCompact, formatPct } from "@/viz";
import { formatNumber, formatNumberFixed } from "@/lib/format";

export function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

export function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}

export function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export const usd = (v: number | null) => (v == null ? "—" : `$${formatNumber(v, 0)}`);
export const usdShare = (v: number | null) =>
  v == null ? "—" : `$${formatNumberFixed(v, 2)}`;
export const pct = (v: number | null, signed = false) =>
  v == null ? "—" : formatPct(v, 2, signed);
export const mult = (v: number | null) => (v == null ? "—" : `${v.toFixed(2)}x`);
export const years = (v: number | null) =>
  v == null ? "—" : `${formatNumber(v, 1)} years`;

export function Stat({
  label,
  value,
  caption,
  tone,
}: {
  label: string;
  value: string;
  caption?: string;
  tone?: "neutral" | "positive" | "negative";
}) {
  return (
    <StatCard label={label} value={value} caption={caption} tone={tone ?? "neutral"} />
  );
}

export function StatRow({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
        gap: 8,
        minWidth: 0,
      }}
    >
      {children}
    </div>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <div role="status" style={{ fontSize: 12, color: "var(--warn)" }}>
      {children}
    </div>
  );
}

const PCT_FORMAT = { multiplier: 100, suffix: "%", decimals: 2 } as const;

/** Trailing note used by several views: the rule that produced the numbers. */
function Rule({ text }: { text: unknown }) {
  const s = str(text);
  if (!s) return null;
  return <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>{s}</p>;
}

/* -------------------------------------------------------------- Annuity */

export function AnnuityView({
  result,
  source,
  asOf,
}: {
  result: Record<string, unknown>;
  source: string;
  asOf: string | null;
}) {
  const fees = arr(result.fee_items);
  const schedule = arr(result.surrender_schedule);
  const missing = strList(result.missing_inputs);
  const irr = num(result.irr);
  const erosion = num(result.inflation_erosion_pct);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Annual payout"
          value={usd(num(result.annual_payout))}
          caption={`${pct(num(result.payout_pct_of_premium))} of premium`}
        />
        <Stat
          label="IRR"
          value={pct(irr, true)}
          caption="premium and payouts only"
          tone={irr != null && irr < 0 ? "negative" : "neutral"}
        />
        <Stat
          label="Break-even age"
          value={
            num(result.breakeven_age) == null
              ? "—"
              : formatNumber(num(result.breakeven_age) as number, 1)
          }
          caption="payouts equal the premium"
        />
        <Stat
          label="Fee drag"
          value={pct(num(result.fee_drag_pct))}
          caption="share of no-fee value lost"
        />
      </StatRow>
      <StatRow>
        <Stat
          label="Account at annuitisation"
          value={usd(num(result.account_at_annuitisation))}
        />
        <Stat
          label="Net growth a year"
          value={pct(num(result.net_annual_rate), true)}
          caption="gross credit less supplied charges"
        />
        <Stat
          label="First payout, today's money"
          value={usd(num(result.real_first_payout))}
          caption={
            erosion == null
              ? "enter an inflation rate"
              : `in today's money; ${pct(erosion)} of purchasing power lost by the last payout`
          }
        />
      </StatRow>
      {missing.length > 0 && (
        <Notice>
          Not supplied: {missing.join(", ")}. Charges that are not supplied are left out of
          the drag, not counted as zero.
        </Notice>
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          {
            key: "name",
            header: "Cost item",
            render: (r) => String(r.name ?? "").replace(/_/g, " "),
          },
          {
            key: "annual_pct",
            header: "A year",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.annual_pct)),
          },
          {
            key: "drag_value",
            header: "Drag at annuitisation",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.drag_value)),
          },
          { key: "status", header: "Status", render: (r) => String(r.status ?? "") },
        ]}
        rows={fees}
        rowKey={(r) => String(r.name)}
        density="compact"
        ariaLabel="Annuity cost items"
      />
      {schedule.length > 0 && (
        <BarChart
          title="Surrender value by year"
          subtitle="Account value less the surrender charge that applies that year"
          categories={schedule.map((s) => `Y${String(s.year)}`)}
          series={[
            {
              id: "surrender",
              label: "Surrender value",
              values: schedule.map((s) => num(s.surrender_value)),
            },
          ]}
          height={200}
          source={source}
          asOf={asOf}
          exportName="altv-annuity-surrender"
        />
      )}
      <Rule text={result.rule} />
    </div>
  );
}

/* -------------------------------------------------------- TIPS and I-bond */

export function TipsView({
  result,
  source,
  asOf,
}: {
  result: Record<string, unknown>;
  source: string;
  asOf: string | null;
}) {
  const selected = obj(result.selected);
  const rows = arr(result.rows);
  const ibond = obj(result.ibond);
  const cpi = obj(result.cpi_yoy);
  const scenarios = arr(result.scenarios);
  const missingLive = strList(result.missing_live);
  const composite = num(ibond.composite_pct);
  const ibondMissing = strList(ibond.missing);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Real yield"
          value={pct(num(selected.real_yield_pct))}
          caption="FRED TIPS (DFII)"
        />
        <Stat
          label="Nominal yield"
          value={pct(num(selected.nominal_yield_pct))}
          caption="FRED Treasury (DGS)"
        />
        <Stat
          label="Break-even inflation"
          value={pct(num(selected.breakeven_inflation_pct))}
          caption={
            str(selected.as_of) ? `as of ${String(selected.as_of)}` : "nominal minus real"
          }
        />
        <Stat
          label="CPI, year over year"
          value={pct(num(cpi.value))}
          caption={
            str(cpi.as_of) ? `CPI-U, as of ${String(cpi.as_of)}` : "CPI-U (FRED CPIAUCSL)"
          }
        />
      </StatRow>
      <StatRow>
        <Stat
          label="I-bond composite"
          value={pct(composite)}
          caption={
            composite == null
              ? ibondMissing.length > 0
                ? `enter ${ibondMissing.join(" and ")}`
                : "enter the fixed rate and inflation"
              : "fixed + 2 x semi-annual inflation + cross term"
          }
        />
      </StatRow>
      {missingLive.length > 0 && (
        <Notice>
          No live value from FRED for {missingLive.join(", ")} yet, so those cells are gaps.
        </Notice>
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          {
            key: "tenor_years",
            header: "Tenor",
            align: "right",
            numeric: true,
            render: (r) => `${String(r.tenor_years)}y`,
          },
          {
            key: "real_yield_pct",
            header: "Real yield",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.real_yield_pct)),
          },
          {
            key: "nominal_yield_pct",
            header: "Nominal",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.nominal_yield_pct)),
          },
          {
            key: "breakeven_inflation_pct",
            header: "Break-even",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.breakeven_inflation_pct)),
          },
        ]}
        rows={rows}
        rowKey={(r) => String(r.tenor_years)}
        density="compact"
        ariaLabel="TIPS yields by tenor"
      />
      {scenarios.length > 0 && (
        <BarChart
          title="TIPS minus Treasury by CPI scenario"
          subtitle="Held to maturity at today's real yield, with CPI constant at each level"
          categories={scenarios.map(
            (s) => `${formatNumber((num(s.inflation_pct) ?? 0) * 100, 0)}% CPI`,
          )}
          series={[
            {
              id: "diff",
              label: "TIPS minus Treasury",
              values: scenarios.map((s) => num(s.tips_minus_treasury_pct)),
            },
          ]}
          colorBySign
          valueFormat={PCT_FORMAT}
          height={200}
          source={source}
          asOf={asOf}
          exportName="altv-tips-scenarios"
        />
      )}
      <Rule text={result.rule} />
    </div>
  );
}

/* ----------------------------------------------------------- Covered call */

export function CoveredCallView({
  result,
  source,
  asOf,
}: {
  result: Record<string, unknown>;
  source: string;
  asOf: string | null;
}) {
  const premium = num(result.premium);
  const missing = strList(result.missing_inputs);
  const liveNote = str(result.live_note);
  if (premium == null) {
    return (
      <div style={{ display: "grid", gap: 8 }}>
        <Notice>
          {missing.length > 0
            ? `Missing: ${missing.join(", ")}.`
            : "The premium is missing."}{" "}
          {liveNote ?? "Enter the premium, or pick a listed call at this strike."}
        </Notice>
      </div>
    );
  }
  const scenarios = arr(result.scenarios);
  const bySource =
    result.premium_source === "live"
      ? `premium from the listed call mid, as of ${str(result.as_of) ?? "fetch time"}`
      : "premium you entered";
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Premium yield"
          value={pct(num(result.premium_yield_pct))}
          caption={bySource}
        />
        <Stat
          label="Annualised yield"
          value={pct(num(result.annualised_yield_pct))}
          caption={
            num(result.days_to_expiry) == null
              ? "simple, expiry not known"
              : `simple, over ${formatNumber(num(result.days_to_expiry) as number, 0)} days`
          }
        />
        <Stat
          label="Break-even"
          value={usdShare(num(result.breakeven))}
          caption="per share"
        />
        <Stat
          label="Called-away return"
          value={pct(num(result.called_away_return_pct), true)}
          caption={`${pct(num(result.called_away_annualised_pct), true)} annualised`}
        />
      </StatRow>
      {liveNote && <Notice>{liveNote}</Notice>}
      {scenarios.length > 0 && (
        <BarChart
          title="Profit at expiry by stock move"
          subtitle="Per share, $. Covered call against holding the stock alone"
          categories={scenarios.map(
            (s) => `${formatNumber((num(s.stock_move_pct) ?? 0) * 100, 0)}%`,
          )}
          series={[
            {
              id: "cc",
              label: "Covered call",
              values: scenarios.map((s) => num(s.covered_call_pl)),
            },
            {
              id: "unhedged",
              label: "Stock alone",
              values: scenarios.map((s) => num(s.unhedged_pl)),
            },
          ]}
          mode="grouped"
          height={220}
          source={source}
          asOf={asOf}
          exportName="altv-covered-call"
        />
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          {
            key: "stock_move_pct",
            header: "Stock move",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.stock_move_pct), true),
          },
          {
            key: "stock_at_expiry",
            header: "Stock at expiry",
            align: "right",
            numeric: true,
            render: (r) => usdShare(num(r.stock_at_expiry)),
          },
          {
            key: "covered_call_pl",
            header: "Covered call P&L",
            align: "right",
            numeric: true,
            render: (r) => usdShare(num(r.covered_call_pl)),
          },
          {
            key: "unhedged_pl",
            header: "Stock alone P&L",
            align: "right",
            numeric: true,
            render: (r) => usdShare(num(r.unhedged_pl)),
          },
        ]}
        rows={scenarios}
        rowKey={(r) => String(r.stock_move_pct)}
        density="compact"
        ariaLabel="Covered call scenarios"
      />
      <Rule text={result.rule} />
    </div>
  );
}

/* ------------------------------------------------------------ Convertible */

export function ConvertibleView({
  result,
  source,
  asOf,
}: {
  result: Record<string, unknown>;
  source: string;
  asOf: string | null;
}) {
  const scenarios = arr(result.scenarios);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Market value"
          value={usd(num(result.market_value))}
          caption="face times price"
        />
        <Stat
          label="Conversion value"
          value={usd(num(result.conversion_value))}
          caption={`conversion price ${usdShare(num(result.conversion_price))}`}
        />
        <Stat
          label="Conversion premium"
          value={pct(num(result.conversion_premium_pct), true)}
          caption="market value over conversion value"
        />
        <Stat
          label="Bond floor"
          value={usd(num(result.bond_floor))}
          caption={`discounted at ${pct(num(result.discount_rate))}`}
        />
        <Stat
          label="Premium over floor"
          value={pct(num(result.floor_premium_pct), true)}
          caption="market value over straight debt"
        />
      </StatRow>
      {scenarios.length > 0 && (
        <BarChart
          title="Modeled value change by stock move"
          subtitle="Larger of the bond floor and the conversion value; time value above the floor not modeled"
          categories={scenarios.map(
            (s) => `${formatNumber((num(s.stock_move_pct) ?? 0) * 100, 0)}%`,
          )}
          series={[
            {
              id: "change",
              label: "Value change",
              values: scenarios.map((s) => num(s.value_change_pct)),
            },
          ]}
          colorBySign
          valueFormat={PCT_FORMAT}
          height={200}
          source={source}
          asOf={asOf}
          exportName="altv-convertible-scenarios"
        />
      )}
      <DataGrid<Record<string, unknown>>
        columns={[
          {
            key: "stock_move_pct",
            header: "Stock move",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.stock_move_pct), true),
          },
          {
            key: "conversion_value",
            header: "Conversion value",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.conversion_value)),
          },
          {
            key: "modeled_value",
            header: "Modeled value",
            align: "right",
            numeric: true,
            render: (r) => usd(num(r.modeled_value)),
          },
          {
            key: "participation",
            header: "Participation",
            align: "right",
            numeric: true,
            render: (r) =>
              num(r.participation) == null
                ? "—"
                : formatNumber(num(r.participation) as number, 2),
          },
        ]}
        rows={scenarios}
        rowKey={(r) => String(r.stock_move_pct)}
        density="compact"
        ariaLabel="Convertible scenarios"
      />
      <Rule text={result.rule} />
    </div>
  );
}

/* ------------------------------------------------------------- Preferred */

export function PreferredView({ result }: { result: Record<string, unknown> }) {
  const missing = strList(result.missing_inputs);
  const coverage = num(result.dividend_coverage_x);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-mute)" }}>
        Source: your inputs (modelled). No live price is fetched.
      </p>
      <StatRow>
        <Stat
          label="Current yield"
          value={pct(num(result.current_yield_pct))}
          caption="dividend over price"
        />
        <Stat
          label="Yield to call"
          value={pct(num(result.yield_to_call_pct))}
          caption={str(result.call_flag) ?? "enter a call price and years to call"}
        />
        <Stat
          label="Dividend coverage"
          value={mult(coverage)}
          caption={str(result.dividend_safety) ?? "enter earnings and preferred dividends"}
          tone={coverage != null && coverage < 1 ? "negative" : "neutral"}
        />
      </StatRow>
      {missing.length > 0 && <Notice>Not supplied: {missing.join(", ")}.</Notice>}
      <Rule text={result.rule} />
    </div>
  );
}

/* ----------------------------------------------------------- Commodity basis */

export function BasisView({
  result,
  source,
  asOf,
}: {
  result: Record<string, unknown>;
  source: string;
  asOf: string | null;
}) {
  const spot = obj(result.spot);
  const contracts = arr(result.contracts);
  const spreads = arr(result.spreads);
  const first = spreads.find((s) => s.status === "ok");
  const available = spreads.filter(
    (s) => s.status === "ok" && num(s.annualised_pct) != null,
  );
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Spot"
          value={usdShare(num(spot.price))}
          caption={`${String(spot.symbol ?? "")} as of ${str(spot.as_of) ?? "—"}`}
        />
        <Stat
          label="Spot to front"
          value={pct(num(result.spot_to_front_basis_pct), true)}
          caption="front contract over spot"
        />
        <Stat
          label="Next pair structure"
          value={first ? String(first.structure ?? "—") : "—"}
          caption={
            first
              ? `${String(first.from)} to ${String(first.to)}`
              : "no adjacent pair priced"
          }
          tone={first && first.structure === "backwardation" ? "negative" : "neutral"}
        />
      </StatRow>
      <DataGrid<Record<string, unknown>>
        columns={[
          {
            key: "contract_month",
            header: "Contract",
            render: (r) => String(r.contract_month ?? ""),
          },
          { key: "symbol", header: "Symbol", render: (r) => String(r.symbol ?? "") },
          {
            key: "price",
            header: "Price",
            align: "right",
            numeric: true,
            render: (r) => usdShare(num(r.price)),
          },
          { key: "as_of", header: "As of", render: (r) => str(r.as_of) ?? "not quoted" },
        ]}
        rows={contracts}
        rowKey={(r) => String(r.contract_month)}
        density="compact"
        ariaLabel="Listed contract months"
      />
      <DataGrid<Record<string, unknown>>
        columns={[
          { key: "from", header: "From", render: (r) => String(r.from ?? "") },
          { key: "to", header: "To", render: (r) => String(r.to ?? "") },
          {
            key: "structure",
            header: "Structure",
            render: (r) => str(r.structure) ?? (r.status === "ok" ? "—" : "not available"),
          },
          {
            key: "basis_pct",
            header: "Basis",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.basis_pct), true),
          },
          {
            key: "annualised_pct",
            header: "Annualised",
            align: "right",
            numeric: true,
            render: (r) => pct(num(r.annualised_pct), true),
          },
        ]}
        rows={spreads}
        rowKey={(r) => `${String(r.from)}-${String(r.to)}`}
        density="compact"
        ariaLabel="Calendar spreads"
      />
      {available.length > 0 && (
        <BarChart
          title="Annualised carry between listed months"
          subtitle="Positive is contango, negative is backwardation. A missing contract is a gap, not an estimate"
          categories={spreads.map((s) => `${String(s.from)} to ${String(s.to)}`)}
          series={[
            {
              id: "carry",
              label: "Annualised",
              values: spreads.map((s) => num(s.annualised_pct)),
            },
          ]}
          colorBySign
          valueFormat={PCT_FORMAT}
          height={200}
          source={source}
          asOf={asOf}
          exportName="altv-commodity-basis"
        />
      )}
      <Rule text={result.rule} />
    </div>
  );
}

/* ------------------------------------------------------------ Digital asset */

export function DigitalView({
  result,
  source,
  asOf,
}: {
  result: Record<string, unknown>;
  source: string;
  asOf: string | null;
}) {
  const maxUnset = str(result.max_supply_status) !== "set";
  const implied = num(result.implied_price_after_supply_change);
  const scenarioPct = num(result.supply_change_scenario_pct);
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <StatRow>
        <Stat
          label="Price"
          value={usdShare(num(result.price_usd))}
          caption={`${source}, as of ${str(result.as_of) ?? asOf ?? "—"}`}
        />
        <Stat
          label="Market cap"
          value={
            num(result.market_cap_usd) == null
              ? "—"
              : `$${formatCompact(num(result.market_cap_usd))}`
          }
        />
        <Stat
          label="Supply change, 1 year"
          value={pct(num(result.supply_change_1y_pct), true)}
          caption="implied from market cap over price"
        />
        <Stat
          label="Volume over market cap"
          value={pct(num(result.volume_to_market_cap_pct))}
          caption="24-hour volume"
        />
      </StatRow>
      <StatRow>
        <Stat
          label="Circulating supply"
          value={
            num(result.circulating_supply) == null
              ? "—"
              : formatCompact(num(result.circulating_supply))
          }
        />
        <Stat
          label="Max supply"
          value={maxUnset ? "unset" : formatCompact(num(result.max_supply))}
          caption={
            maxUnset
              ? "no cap published"
              : `${pct(num(result.supply_remaining_to_max_pct))} still to issue`
          }
        />
        {num(result.annual_issuance_pct) != null && (
          <Stat
            label="Annual issuance"
            value={pct(num(result.annual_issuance_pct))}
            caption="share of circulating supply you entered"
          />
        )}
        {scenarioPct != null && (
          <Stat
            label="Implied price"
            value={usdShare(implied)}
            caption={`after a ${pct(scenarioPct, true)} supply change, market cap held`}
          />
        )}
      </StatRow>
      {maxUnset && (
        <Notice>
          Max supply is unset for this asset, so no supply-to-cap figure is shown. The value
          is not zero.
        </Notice>
      )}
      <Rule text={result.rule} />
    </div>
  );
}
