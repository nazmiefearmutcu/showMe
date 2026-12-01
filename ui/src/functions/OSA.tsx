/**
 * OSA — Option Strategy Analyzer (multi-leg payoff desk).
 *
 * Recreated 2026-09-11 (options-family redesign, lane L4). One screen, one
 * job: a compact leg editor drives the backend Black-Scholes strategy
 * analyzer, the payoff SVG is the primary visual, and a payoff-at-key-prices
 * DataGrid carries sort / keyboard / CSV.
 *
 * Data honesty: the strategy is a MODEL (sources=black_scholes_formula),
 * never a market feed — the header carries the single "model" pill. Leg
 * premiums are priced at the entered per-leg IV (never "solved"); max
 * gain/loss are read over the visible expiry grid; a missing summary value
 * renders as an em-dash, never a fabricated number.
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  DataGrid,
  Field,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  PaneState,
  Pill,
  StatCard,
  StatusDivider,
  StatusSection,
  buildGridCsv,
  downloadGridCsv,
  gridCsvFilename,
  type DataGridColumn,
  type GridCsvColumn,
} from "@/design-system";
import { formatNumber, formatNumberFixed } from "@/lib/format";
import { runFunction } from "@/lib/functions";
import { sidecarFetch } from "@/lib/sidecar";
import { useFunction } from "@/lib/useFunction";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import { usePersistentNumber, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import { OsaRibbon } from "./OSA-ribbon";
import { CoveredCallPanel } from "./OSA-covered-call";
import { StraddleSimulator } from "./OSA-straddle";
import {
  buildTemplateLegs,
  deleteStrategy,
  libraryFromServer,
  maxTargetDays,
  mirrorLibrary,
  readLibrary,
  saveStrategy,
  type OsaAnalytics,
  type SavedStrategy,
} from "./OSA-model";
import {
  planPaperBasket,
  type BasketLegFailure,
  type PaperBasketPlan,
} from "./OSA-basket";

/* ── model types ───────────────────────────────────────────────────── */

interface OsaLeg {
  qty: number; // signed: positive = long, negative = short
  /** null until the user enters it: never a template or guessed value (T10). */
  strike: number | null;
  type: "CALL" | "PUT";
  expiry: number | null; // years, null until entered
  vol: number | null; // decimal IV, null until entered
  /** Listed expiry as YYYY-MM-DD. Needed to resolve the option contract; null until entered. */
  expiryDate?: string | null;
}

interface OsaLegRow {
  leg?: number;
  qty?: number;
  type?: string;
  strike?: number;
  expiry_years?: number;
  vol?: number;
  iv_source?: string;
  premium?: number;
  initial_value?: number;
}

/** One leg as the PAPR basket action reports it. */
interface PaperBasketRow {
  index: number;
  symbol: string;
  side: string;
  quantity: number;
  reference_price: number | null;
  price_source: string | null;
  status?: string;
  reason?: string;
}

interface PaperBasketData {
  status?: string;
  label?: string;
  placed?: number;
  failed?: number;
  model_priced_legs?: number;
  legs: PaperBasketRow[];
  errors?: Array<{ index: number; reason: string }>;
}

type BasketView =
  | { kind: "refused"; failures: BasketLegFailure[] }
  | { kind: "error"; message: string }
  | { kind: "result"; mode: "preview" | "send"; data: PaperBasketData | null };

interface OsaCurvePoint {
  spot?: number;
  pnl?: number;
  payoff?: number;
  net_debit?: number;
  pv_debit?: number;
}

interface OsaSummary {
  net_debit?: number;
  max_gain_visible?: number;
  max_loss_visible?: number;
  /** bounded | grid_edge | unbounded (OSA#3): how the grid extreme relates to the payoff. */
  max_gain_state?: "bounded" | "grid_edge" | "unbounded";
  max_loss_state?: "bounded" | "grid_edge" | "unbounded";
  grid_low?: number;
  grid_high?: number;
  breakeven_count_visible?: number;
}

interface OsaData {
  status?: string;
  reason?: string;
  spot?: number | null;
  spot_source?: "user_override" | "live_quote" | null;
  underlying?: string | null;
  rate?: number;
  div_yield?: number;
  strategy?: string;
  rows?: OsaLegRow[];
  legs?: OsaLegRow[];
  curve?: OsaCurvePoint[];
  pnl_curve?: OsaCurvePoint[];
  summary?: OsaSummary;
  analytics?: OsaAnalytics;
}

/** The target-day slider's stored value: a whole day count, or null for "off". */
const TARGET_DAYS_KEY = "showme.osa.target_days";

function readStoredTargetDays(): number | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(TARGET_DAYS_KEY);
    if (raw == null || raw.trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}

interface PayoffRow {
  spot: number;
  payoff: number | null;
  pnl: number | null;
}

/* ── strategy presets + persistence ────────────────────────────────── */

const LEGS_KEY = "showme.osa.legs";
const PRESET_KEY = "showme.osa.preset";
const MAX_LEGS = 4;
const PORTFOLIO_ID_RE = /^pf_[0-9a-f]{12}$/;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A leg with a side and quantity only. Strike, expiry and vol stay null until
 * the user types them, so a preset never puts a template number on the wire.
 */
function blankLeg(qty: number, type: OsaLeg["type"]): OsaLeg {
  return { qty, type, strike: null, expiry: null, vol: null };
}

const PRESETS: ReadonlyArray<{ id: string; label: string; legs: OsaLeg[] }> = [
  {
    id: "bullCall",
    label: "BULL CALL",
    legs: [blankLeg(1, "CALL"), blankLeg(-1, "CALL")],
  },
  {
    id: "bearPut",
    label: "BEAR PUT",
    legs: [blankLeg(1, "PUT"), blankLeg(-1, "PUT")],
  },
  {
    id: "straddle",
    label: "STRADDLE",
    legs: [blankLeg(1, "CALL"), blankLeg(1, "PUT")],
  },
  {
    id: "strangle",
    label: "STRANGLE",
    legs: [blankLeg(1, "PUT"), blankLeg(1, "CALL")],
  },
  {
    id: "condor",
    label: "IRON CONDOR",
    legs: [blankLeg(1, "PUT"), blankLeg(-1, "PUT"), blankLeg(-1, "CALL"), blankLeg(1, "CALL")],
  },
];
const PRESET_IDS: readonly string[] = PRESETS.map((p) => p.id);

/** A finite positive number, else null. Never a default (T10). */
function positiveOrNull(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * A stored leg is kept only when its side and quantity are real. A missing
 * strike, expiry or vol stays null and shows as an empty input, so the gap is
 * visible rather than filled with 100 / 0.25.
 */
function sanitizeLeg(raw: unknown): OsaLeg | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const qty = typeof rec.qty === "number" ? rec.qty : Number(rec.qty);
  const side = String(rec.type ?? "").toUpperCase();
  const type: OsaLeg["type"] | null = side === "CALL" || side === "PUT" ? side : null;
  if (!Number.isFinite(qty) || qty === 0 || type === null) return null;
  const leg: OsaLeg = {
    qty,
    strike: positiveOrNull(rec.strike),
    type,
    expiry: positiveOrNull(rec.expiry),
    vol: positiveOrNull(rec.vol),
  };
  // A listed expiry date is kept only in the YYYY-MM-DD form the planner accepts.
  if (typeof rec.expiryDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec.expiryDate)) {
    leg.expiryDate = rec.expiryDate;
  }
  return leg;
}

function readStoredLegs(key: string): OsaLeg[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .slice(0, MAX_LEGS)
      .map(sanitizeLeg)
      .filter((l): l is OsaLeg => l !== null);
  } catch {
    return [];
  }
}

/** Persisted legs array. Stored as JSON so the whole strategy survives reloads. */
function usePersistentLegs(key: string): [OsaLeg[], (next: OsaLeg[]) => void] {
  const [legs, setLegs] = useState<OsaLeg[]>(() => readStoredLegs(key));
  const update = (next: OsaLeg[]) => {
    const clamped = next.slice(0, MAX_LEGS);
    setLegs(clamped);
    try {
      localStorage.setItem(key, JSON.stringify(clamped));
    } catch {
      /* storage unavailable — session-only strategy */
    }
  };
  return [legs, update];
}

/**
 * Spot is optional: blank means use the underlying's live quote. The legacy
 * showme.osa.spot key defaulted to 100 without the user typing it, so it is
 * deliberately not read (OSA#2).
 */
const SPOT_KEY = "showme.osa.spot_entered";

function readStoredSpot(key: string): number | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(key);
    if (raw == null || raw.trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function usePersistentSpot(key: string): [number | null, (next: number | null) => void] {
  const [value, setValue] = useState<number | null>(() => readStoredSpot(key));
  const update = (next: number | null) => {
    setValue(next);
    try {
      localStorage.setItem(key, next == null ? "" : String(next));
    } catch {
      /* storage unavailable — session-only spot */
    }
  };
  return [value, update];
}

/** No preset until the user picks one: a first load has no legs, so none is labelled. */
function readStoredPreset(key: string): string {
  if (typeof localStorage === "undefined") return "custom";
  try {
    const raw = localStorage.getItem(key);
    return raw && PRESET_IDS.includes(raw) ? raw : "custom";
  } catch {
    return "custom";
  }
}

/* ── pane ──────────────────────────────────────────────────────────── */

export function OSAPane({ code }: FunctionPaneProps) {
  const [legs, setLegs] = usePersistentLegs(LEGS_KEY);
  const [spot, setSpot] = usePersistentSpot(SPOT_KEY);
  const [underlying, setUnderlying] = usePersistentString("showme.osa.underlying", "");
  const [rate, setRate] = usePersistentNumber("showme.osa.rate", 4.5); // percent
  const [divPct, setDivPct] = usePersistentNumber("showme.osa.div", 0); // percent
  const [preset, setPreset] = useState<string>(() => readStoredPreset(PRESET_KEY));
  // Template inputs (user-entered; blank width means no strikes are filled).
  const [templateWidth, setTemplateWidth] = usePersistentString("showme.osa.width", "");
  const [templateShift, setTemplateShift] = usePersistentString("showme.osa.shift", "0");
  const [templateLots, setTemplateLots] = usePersistentNumber("showme.osa.lots", 1);
  const [targetDays, setTargetDays] = useState<number | null>(() => readStoredTargetDays());
  const [library, setLibrary] = useState<SavedStrategy[]>(() => readLibrary());
  const [libraryName, setLibraryName] = useState("");
  const [libraryMsg, setLibraryMsg] = useState<string | null>(null);
  // "server" once the app library answered; "local" when it did not (browser copy shown).
  const [libraryMode, setLibraryMode] = useState<"checking" | "server" | "local">("checking");
  const [basketPortfolio, setBasketPortfolio] = usePersistentString("showme.osa.basket_portfolio", "");
  const [basketBusy, setBasketBusy] = useState<"basket_preview" | "basket_submit" | null>(null);
  const [basketView, setBasketView] = useState<BasketView | null>(null);

  // The app library (server-side, app home) is the source of truth; the browser
  // copy is a mirror that is shown only when the app library is unreachable.
  useEffect(() => {
    let alive = true;
    sidecarFetch<{ strategies?: unknown }>("/api/osa/strategies")
      .then((res) => {
        if (!alive) return;
        const items = libraryFromServer(res.strategies);
        setLibrary(items);
        mirrorLibrary(items);
        setLibraryMode("server");
      })
      .catch(() => {
        if (alive) setLibraryMode("local");
      });
    return () => {
      alive = false;
    };
  }, []);

  const templateInput = {
    spot: positiveOrNull(spot),
    width: positiveOrNull(templateWidth),
    shift: Number.isFinite(Number(templateShift)) && templateShift.trim() !== "" ? Number(templateShift) : 0,
    lots: Math.max(1, Math.round(templateLots)),
  };

  const applyPreset = (id: string) => {
    const found = PRESETS.find((p) => p.id === id);
    if (!found) return;
    // Strikes come from the entered spot, width and shift; expiry and vol stay blank.
    const built = buildTemplateLegs(id, templateInput);
    setLegs(built ?? found.legs.map((l) => ({ ...l })));
    setPreset(id);
    try {
      localStorage.setItem(PRESET_KEY, id);
    } catch {
      /* session-only */
    }
  };

  const patchLeg = (idx: number, patch: Partial<OsaLeg>) => {
    setLegs(legs.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
    setPreset("custom");
  };

  const addLeg = () => {
    if (legs.length >= MAX_LEGS) return;
    // The strike anchors on the entered spot, else the last leg's strike. Expiry
    // and vol are left for the user: nothing is guessed (T10).
    const anchorStrike = spot ?? legs[legs.length - 1]?.strike ?? null;
    setLegs([...legs, { qty: 1, strike: anchorStrike, type: "CALL", expiry: null, vol: null }]);
    setPreset("custom");
  };

  const removeLeg = (idx: number) => {
    setLegs(legs.filter((_, i) => i !== idx));
    setPreset("custom");
  };

  // The backend echoes the `strategy` label; sending it keeps the header
  // honest (otherwise the runner's CALL_SPREAD default is echoed even for a
  // straddle / condor).
  const presetLabel = PRESETS.find((p) => p.id === preset)?.label ?? "CUSTOM";
  const ticker = underlying.trim().toUpperCase();
  const { state, data, error, refetch } = useFunction<OsaData>({
    code,
    params: {
      asset_class: "DERIVATIVE",
      // Only a value the user typed is sent; otherwise the backend takes the
      // underlying's live quote or reports an input/provider state.
      ...(spot != null ? { spot } : {}),
      ...(ticker ? { underlying: ticker } : {}),
      rate: rate / 100,
      div_yield: divPct / 100,
      strategy: presetLabel,
      legs: legs.map((l) => ({ ...l })),
      // The target-day curve is requested only when the user turns the slider on.
      ...(targetDays != null ? { target_days: targetDays } : {}),
    },
  });

  const payload = data?.data;
  const isOk = state !== "loading" && state !== "idle" && payload?.status === "ok";
  // The spot the priced strategy actually used (entered or live), once priced.
  const shownSpot = isOk ? num(payload?.spot) : null;
  const spotSource = isOk ? payload?.spot_source : undefined;
  const curve: OsaCurvePoint[] = useMemo(
    () => (payload?.curve && payload.curve.length ? payload.curve : payload?.pnl_curve ?? []),
    [payload],
  );
  const legRows: OsaLegRow[] = useMemo(() => payload?.rows ?? payload?.legs ?? [], [payload]);
  const summary = payload?.status === "ok" ? payload.summary : undefined;
  const breakevens = useMemo(() => computeBreakevens(curve), [curve]);
  const netDebit = num(summary?.net_debit);
  const maxGain = num(summary?.max_gain_visible);
  const maxLoss = num(summary?.max_loss_visible);
  const gainState = summary?.max_gain_state;
  const lossState = summary?.max_loss_state;
  const analytics = isOk ? payload?.analytics : undefined;
  const targetCurve = analytics?.target_day?.curve ?? null;
  const firstExpiry = legs.reduce<number | null>(
    (m, l) => (l.expiry == null ? m : m == null ? l.expiry : Math.min(m, l.expiry)),
    null,
  );
  const maxDays = maxTargetDays(firstExpiry);
  const targetReason = analytics?.target_day?.reason ?? null;

  const libraryPayload = (name: string) => ({
    name,
    preset,
    legs: legs.map((l) => ({
      qty: l.qty,
      type: l.type,
      strike: l.strike,
      expiry_date: l.expiryDate ?? null,
      expiry: l.expiry,
      vol: l.vol,
    })),
  });

  const saveLibrary = () => {
    const name = libraryName.trim();
    const result = saveStrategy(library, libraryName, legs.map((l) => ({ ...l })), preset);
    setLibrary(result.items);
    if (result.error != null) {
      setLibraryMsg(result.error);
      return;
    }
    setLibraryName("");
    const localNote = result.persisted ? "" : " The browser copy is session-only.";
    sidecarFetch("/api/osa/strategies", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(libraryPayload(name)),
    })
      .then(() => {
        setLibraryMode("server");
        setLibraryMsg(`Saved "${name}" to the app library.${localNote}`);
      })
      .catch((err: unknown) => {
        setLibraryMode("local");
        setLibraryMsg(`Saved "${name}" in this browser only; the app library did not confirm (${errText(err)}).${localNote}`);
      });
  };

  const loadLibrary = (item: SavedStrategy) => {
    setLegs(item.legs.map((l) => ({ ...l })));
    setPreset(PRESET_IDS.includes(item.preset) ? item.preset : "custom");
    setLibraryMsg(`Loaded "${item.name}".`);
  };

  const removeLibrary = (name: string) => {
    const result = deleteStrategy(library, name);
    setLibrary(result.items);
    // The browser copy is removed at once; the app library is then asked to confirm.
    const localMsg = result.persisted
      ? `Deleted "${name}".`
      : `Deleted "${name}" for this session only; browser storage is unavailable, so it may return on reload.`;
    setLibraryMsg(localMsg);
    sidecarFetch(`/api/osa/strategies/${encodeURIComponent(name)}`, { method: "DELETE" })
      .then(() => {
        setLibraryMode("server");
        setLibraryMsg(`${localMsg} Removed from the app library too.`);
      })
      .catch((err: unknown) => {
        setLibraryMsg(`${localMsg} The app library did not confirm the delete (${errText(err)}).`);
      });
  };

  // Sends the priced legs to the paper engine as one basket (planned first, all or nothing).
  const runBasket = async (action: "basket_preview" | "basket_submit") => {
    const portfolio = basketPortfolio.trim();
    if (legs.length === 0) {
      setBasketView({ kind: "error", message: "Add a leg before sending a basket." });
      return;
    }
    if (!PORTFOLIO_ID_RE.test(portfolio)) {
      setBasketView({
        kind: "error",
        message: "Enter the paper portfolio id (pf_ then 12 hex characters) before sending.",
      });
      return;
    }
    // A refresh in flight means the premiums on screen may be stale, so the basket waits for it.
    if (!isOk || state === "refreshing") {
      setBasketView({ kind: "error", message: "Premiums are still loading; nothing was sent." });
      return;
    }
    const plan: PaperBasketPlan = planPaperBasket(
      legs.map((l) => ({
        underlying: ticker || null,
        expiry: l.expiryDate ?? null,
        strike: l.strike,
        type: l.type,
        qty: l.qty,
        // No connected source publishes freeze quantities, so no leg is checked against one.
        freezeQuantity: null,
        // The premium was priced with EXP Y; the planner refuses a leg whose date disagrees.
        expiryYears: l.expiry,
      })),
      legs.map((_, i) => num(legRows[i]?.premium)),
      `paper:${portfolio}`,
      new Date(),
      // Vols, rate and dividend yield let the backend re-mark these option legs from the model.
      { vols: legs.map((l) => l.vol), rate: rate / 100, divYield: divPct / 100 },
    );
    if (!plan.ok) {
      setBasketView({ kind: "refused", failures: plan.failures });
      return;
    }
    setBasketBusy(action);
    try {
      const res = await runFunction<PaperBasketData>("PAPR", {
        params: { action, legs: JSON.stringify(plan.legs) },
      });
      const data = res.data ?? null;
      // The backend refuses the whole basket when a leg is not on the listed chain (or the chain is unreadable).
      if (data?.status === "rejected") {
        // The backend numbers legs by their position in the array sent (sells first), so map each
        // refusal back to the leg's position in the strategy as the user entered it.
        setBasketView({
          kind: "refused",
          failures: (data.errors ?? []).map((e) => ({
            index: plan.legs[e.index]?.index ?? -1,
            reason: e.reason,
          })),
        });
        return;
      }
      setBasketView({
        kind: "result",
        mode: action === "basket_preview" ? "preview" : "send",
        data,
      });
    } catch (err) {
      setBasketView({ kind: "error", message: `Basket not sent: ${errText(err)}` });
    } finally {
      setBasketBusy(null);
    }
  };

  const setTarget = (days: number | null) => {
    setTargetDays(days);
    try {
      if (days == null) localStorage.removeItem(TARGET_DAYS_KEY);
      else localStorage.setItem(TARGET_DAYS_KEY, String(days));
    } catch {
      /* session-only */
    }
  };

  const profileRows = useMemo(
    () =>
      keyPriceRows(
        curve,
        breakevens,
        legs.flatMap((l) => (l.strike == null ? [] : [l.strike])),
        shownSpot,
      ),
    [curve, breakevens, legs, shownSpot],
  );

  const gridColumns = useMemo<DataGridColumn<PayoffRow>[]>(
    () => [
      {
        key: "spot",
        header: "Spot",
        width: 96,
        numeric: true,
        sortable: true,
        render: (r) => <span style={monoStrongStyle}>{formatNumberFixed(r.spot, 2)}</span>,
      },
      {
        key: "payoff",
        header: "Payoff at expiry",
        width: 128,
        numeric: true,
        sortable: true,
        render: (r) => <span style={monoStyle}>{fmtSigned(r.payoff)}</span>,
      },
      {
        key: "pnl",
        header: "P&L",
        width: 110,
        numeric: true,
        sortable: true,
        render: (r) => (
          <span
            style={{
              ...monoStrongStyle,
              color:
                r.pnl == null
                  ? "var(--text-mute)"
                  : r.pnl >= 0
                    ? "var(--positive)"
                    : "var(--negative)",
            }}
          >
            {fmtSigned(r.pnl)}
          </span>
        ),
      },
    ],
    [],
  );

  const csvColumns = useMemo<GridCsvColumn<PayoffRow>[]>(
    () => [
      { key: "spot", header: "Spot", value: (r) => r.spot },
      { key: "payoff", header: "Payoff at expiry", value: (r) => r.payoff ?? "" },
      { key: "pnl", header: "P&L", value: (r) => r.pnl ?? "" },
    ],
    [],
  );

  const exportCsv = () => {
    downloadGridCsv(
      gridCsvFilename("osa-payoff"),
      buildGridCsv(csvColumns, profileRows),
    );
  };

  const strategyEcho =
    payload?.status === "ok" && payload.strategy ? String(payload.strategy) : null;
  const strategyLabel = (strategyEcho ?? presetLabel).replace(/_/g, " ").toUpperCase();

  const body = (
    <>
    <PaneState
      state={state}
      error={error}
      empty={!isOk}
      emptyTitle={
        payload?.status === "needs_input"
          ? "Inputs needed"
          : payload?.status === "provider_unavailable"
            ? "Live quote unavailable"
            : "Strategy could not be priced"
      }
      emptyBody={
        payload?.reason ??
        "Check the legs — every strike, expiry and IV must be positive, and the backend must return at least two curve points."
      }
      onRetry={refetch}
    >
      <div className="u-grid-gap-14">
        {/* KPI strip — net debit / bounds / breakevens */}
        <section style={kpiGridStyle} aria-label="Strategy statistics">
          <StatCard
            label="Net debit"
            value={fmtSigned(netDebit)}
            caption={netDebit == null ? undefined : netDebit < 0 ? "credit received" : "paid up front"}
            tone={netDebit != null && netDebit < 0 ? "positive" : "neutral"}
          />
          <StatCard
            label="Max gain"
            value={gainState === "unbounded" ? "Unlimited" : fmtSigned(maxGain)}
            caption={
              maxGain == null
                ? undefined
                : gainState === "unbounded"
                  ? "rises past range high"
                  : gainState === "grid_edge"
                    ? "best at range low, may extend lower"
                    : "best within visible grid"
            }
            tone={maxGain != null && maxGain > 0 ? "positive" : "neutral"}
          />
          <StatCard
            label="Max loss"
            value={lossState === "unbounded" ? "Unlimited" : fmtSigned(maxLoss)}
            caption={
              maxLoss == null
                ? undefined
                : lossState === "unbounded"
                  ? "falls past range high"
                  : lossState === "grid_edge"
                    ? "worst at range low, may extend lower"
                    : "worst within visible grid"
            }
            tone={maxLoss != null && maxLoss < 0 ? "negative" : "neutral"}
          />
          <StatCard
            label="Breakevens"
            value={String(summary?.breakeven_count_visible ?? breakevens.length)}
            caption={breakevens.length ? breakevens.map((b) => fmtNum(b, 2)).join(" / ") : "none in range"}
            tone="neutral"
          />
        </section>

        {/* primary visual — expiration P&L profile */}
        <TargetDayControl
          days={targetDays}
          maxDays={maxDays}
          onChange={setTarget}
          reason={targetReason}
          requested={targetDays != null}
        />
        <PayoffChart
          curve={curve}
          breakevens={breakevens}
          spot={shownSpot}
          targetCurve={targetCurve}
        />
        {analytics && <OsaRibbon analytics={analytics} netDebit={netDebit} />}
      </div>
    </PaneState>

    <div className="u-grid-gap-14">
        {/* compact leg editor — one row set, kit input density. Rendered outside
            PaneState so a needs_input state can still be fixed here. */}
        <section aria-label="Strategy legs editor" style={editorWrapStyle}>
          <div style={{ ...editorGridStyle, ...editorHeadStyle }} aria-hidden="true">
            <span>SIDE</span>
            <span>TYPE</span>
            <span>STRIKE</span>
            <span>EXP DATE</span>
            <span>EXP Y</span>
            <span>IV</span>
            <span>QTY</span>
            <span style={editorNumHeadStyle}>PREMIUM</span>
            <span />
          </div>
          {legs.map((leg, idx) => {
            const long = leg.qty >= 0;
            return (
              <div
                key={idx}
                role="group"
                aria-label={`Leg ${idx + 1}: ${long ? "buy" : "sell"} ${leg.type} ${fmtNum(leg.strike)}`}
                style={{ ...editorGridStyle, ...editorRowStyle }}
              >
                <MiniToggle
                  ariaLabel={`Leg ${idx + 1} side`}
                  options={[
                    { value: "B", label: "BUY" },
                    { value: "S", label: "SELL" },
                  ]}
                  value={long ? "B" : "S"}
                  onChange={(v) => {
                    const mag = Math.abs(leg.qty) || 1;
                    patchLeg(idx, { qty: v === "B" ? mag : -mag });
                  }}
                />
                <MiniToggle
                  ariaLabel={`Leg ${idx + 1} type`}
                  options={[
                    { value: "CALL", label: "C" },
                    { value: "PUT", label: "P" },
                  ]}
                  value={leg.type}
                  onChange={(v) => patchLeg(idx, { type: v as OsaLeg["type"] })}
                />
                <NumInput
                  value={leg.strike}
                  allowBlank
                  step={1}
                  min={0.01}
                  ariaLabel={`Leg ${idx + 1} strike`}
                  onChange={(v) => patchLeg(idx, { strike: v })}
                />
                <input
                  type="date"
                  aria-label={`Leg ${idx + 1} expiry date`}
                  value={leg.expiryDate ?? ""}
                  onChange={(e) => patchLeg(idx, { expiryDate: e.target.value || null })}
                  style={numInputStyle}
                />
                <NumInput
                  value={leg.expiry}
                  allowBlank
                  step={0.05}
                  min={0.01}
                  ariaLabel={`Leg ${idx + 1} expiry years`}
                  onChange={(v) => patchLeg(idx, { expiry: v })}
                />
                <NumInput
                  value={leg.vol}
                  allowBlank
                  step={0.05}
                  min={0.01}
                  ariaLabel={`Leg ${idx + 1} implied volatility decimal`}
                  onChange={(v) => patchLeg(idx, { vol: v })}
                />
                <NumInput
                  value={Math.abs(leg.qty) || 1}
                  step={1}
                  min={1}
                  ariaLabel={`Leg ${idx + 1} quantity`}
                  onChange={(v) => {
                    if (v != null) patchLeg(idx, { qty: Math.round(v) * (long ? 1 : -1) });
                  }}
                />
                <span style={premiumStyle}>{fmtNum(legRows[idx]?.premium)}</span>
                <button
                  type="button"
                  className="btn btn--ghost"
                  title={`Remove leg ${idx + 1}`}
                  aria-label={`Remove leg ${idx + 1}`}
                  onClick={() => removeLeg(idx)}
                  style={removeBtnStyle}
                >
                  ✕
                </button>
              </div>
            );
          })}
          {legs.length === 0 && (
            <div className="u-text-mute" style={noteTextStyle}>
              No legs yet. Pick a strategy or add a leg. Nothing is priced until each
              leg&apos;s strike, expiry and vol are entered.
            </div>
          )}
          <div style={editorFootStyle}>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={addLeg}
              disabled={legs.length >= MAX_LEGS}
              title="Add a leg (max 4)"
            >
              + Add leg
            </button>
            <span className="u-text-mute" style={noteTextStyle}>
              premium = Black-Scholes at the spot used (entered or live quote) · IV per leg is the
              entered value; a blank input is reported, never filled
            </span>
          </div>
        </section>

        {/* model assumptions — single compact row, kit Field inputs */}
        <section style={assumptionRowStyle} aria-label="Model assumptions">
          <SpotField
            value={spot}
            width={104}
            ariaLabel="Underlying spot price"
            onChange={setSpot}
          />
          <Field
            label="Underlying"
            type="text"
            value={underlying}
            width={96}
            aria-label="Underlying ticker for live spot"
            onChange={(e) => setUnderlying(e.target.value)}
          />
          <NumField
            label="Rate %"
            value={rate}
            step={0.25}
            width={92}
            ariaLabel="Risk-free rate percent"
            onChange={setRate}
          />
          <NumField
            label="Div %"
            value={divPct}
            min={0}
            step={0.25}
            width={92}
            ariaLabel="Dividend yield percent"
            onChange={setDivPct}
          />
        </section>

        {/* templates (width / shift / lots from the entered spot) and the local library */}
        <section aria-label="Templates and strategy library" style={assumptionRowStyle}>
          <Field
            label="Width"
            type="text"
            inputMode="decimal"
            value={templateWidth}
            width={92}
            aria-label="Strike width in price units"
            onChange={(e) => setTemplateWidth(e.target.value)}
          />
          <Field
            label="Shift"
            type="text"
            inputMode="decimal"
            value={templateShift}
            width={92}
            aria-label="Anchor shift from spot in price units"
            onChange={(e) => setTemplateShift(e.target.value)}
          />
          <NumField
            label="Lots"
            value={Math.max(1, Math.round(templateLots))}
            min={1}
            step={1}
            width={72}
            ariaLabel="Lots per leg"
            onChange={(v) => setTemplateLots(Math.max(1, Math.round(v)))}
          />
          <button
            type="button"
            className="btn btn--ghost"
            disabled={preset === "custom" || spot == null || templateInput.width == null}
            title={
              spot == null
                ? "Enter a spot price first"
                : templateInput.width == null
                  ? "Enter a strike width first"
                  : "Refill the strikes of the current template from spot, width and shift"
            }
            onClick={() => applyPreset(preset)}
          >
            Refill strikes
          </button>
        </section>
        <section aria-label="Strategy library" style={libraryStyle}>
          <div style={libraryRowStyle}>
            <Field
              label="Strategy name"
              type="text"
              value={libraryName}
              width={180}
              aria-label="Name for the strategy to save"
              onChange={(e) => setLibraryName(e.target.value)}
            />
            <button type="button" className="btn btn--ghost" onClick={saveLibrary} disabled={legs.length === 0}>
              Save strategy
            </button>
            <span className="u-text-mute" style={noteTextStyle}>
              {libraryMode === "server"
                ? "app library (saved on this machine)"
                : libraryMode === "local"
                  ? "this browser only: the app library is unavailable"
                  : "checking the app library"}
            </span>
          </div>
          {library.length > 0 && (
            <ul aria-label="Saved strategies" style={libraryListStyle}>
              {library.map((item) => (
                <li key={item.name} style={libraryItemStyle}>
                  <button
                    type="button"
                    className="btn btn--ghost"
                    onClick={() => loadLibrary(item)}
                    aria-label={`Load ${item.name}`}
                  >
                    {item.name}
                  </button>
                  <span className="u-text-mute" style={noteTextStyle}>
                    {item.legs.length} leg{item.legs.length === 1 ? "" : "s"}
                  </span>
                  <button
                    type="button"
                    className="btn btn--ghost"
                    onClick={() => removeLibrary(item.name)}
                    aria-label={`Delete ${item.name}`}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          )}
          {libraryMsg && (
            <span role="status" className="u-text-mute" style={noteTextStyle}>
              {libraryMsg}
            </span>
          )}
        </section>

        {/* option basket: the priced legs go to the paper engine as one basket */}
        <section aria-label="Option basket (paper)" style={libraryStyle}>
          <div style={libraryRowStyle}>
            <Field
              label="Paper portfolio id"
              type="text"
              value={basketPortfolio}
              width={180}
              aria-label="Paper portfolio id for the basket"
              onChange={(e) => setBasketPortfolio(e.target.value)}
            />
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => void runBasket("basket_preview")}
              disabled={basketBusy != null || legs.length === 0}
            >
              Preview basket
            </button>
            <button
              type="button"
              className="btn btn--accent"
              onClick={() => void runBasket("basket_submit")}
              disabled={basketBusy != null || legs.length === 0}
            >
              Send basket to paper
            </button>
            <span className="u-text-mute" style={noteTextStyle}>
              PAPER only · each leg is priced at the OSA model premium x 100 and labelled model-priced
            </span>
          </div>
          {basketView?.kind === "refused" && (
            <div role="alert" className="order-ticket__error" data-testid="osa-basket-refused">
              Basket not sent.{" "}
              {basketView.failures
                .map((f) => (f.index >= 0 ? `Leg ${f.index + 1}: ${f.reason}` : f.reason))
                .join("; ")}
            </div>
          )}
          {basketView?.kind === "error" && (
            <span role="status" className="u-text-mute" style={noteTextStyle}>
              {basketView.message}
            </span>
          )}
          {basketView?.kind === "result" && <PaperBasketResult view={basketView} />}
          <span className="u-text-mute" style={noteTextStyle}>
            Each contract must be on the listed option chain (yfinance, keyless) before a preview or send: a leg
            that is not listed, or a chain that cannot be read, refuses the whole basket and names the leg.
            Freeze quantity is not checked: no connected source publishes it.
          </span>
        </section>

        {/* secondary table — expiry P&L at the decision-relevant prices */}
        {isOk && (
          <section aria-label="Expiry P&L at key prices" style={tableWrapStyle}>
            <div style={tableHeadStyle}>
              <span className="u-text-mute" style={noteTextStyle}>
                key prices · {profileRows.length} rows
              </span>
            </div>
            <DataGrid
              columns={gridColumns}
              rows={profileRows}
              rowKey={(r) => r.spot}
              density="compact"
              ariaLabel="Expiry P&L at key prices"
              defaultSortKey="spot"
              defaultSortDir="ascending"
              keyboardNavigable
            />
          </section>
        )}
    </div>
    </>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`Option Strategy Analyzer — ${strategyLabel}`}
          subtitle={`${legs.length} leg${legs.length === 1 ? "" : "s"} · spot ${fmtNum(shownSpot)}${
            spotSource === "live_quote" ? " · live quote" : spotSource === "user_override" ? " · entered" : ""
          }`}
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                model
              </Pill>
              <SegmentedControl
                label="STRATEGY"
                value={preset}
                options={PRESETS.map((p) => ({ value: p.id, label: p.label }))}
                onChange={applyPreset}
                title="Strategy preset"
              />
              {/* R2-#10 (F4): CSV lives in the header slot like the rest of
                  the family, not inside the grid section. */}
              <button
                type="button"
                className="btn btn--ghost"
                onClick={exportCsv}
                disabled={profileRows.length === 0}
                title="Download CSV"
                aria-label={`Download ${profileRows.length} payoff rows as CSV`}
              >
                CSV
              </button>
              <LoadStatePill state={state} status={payload?.status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>
          {body}
          <CoveredCallPanel
            spot={isOk ? num(payload?.spot) : null}
            sourceNote={`Arithmetic on the inputs below. Stock price defaults to the chain spot${spotSource ? ` (${spotSource})` : ""}; premium is yours, not a quote.`}
          />
          <StraddleSimulator underlying={underlying} ratePct={rate} dividendPct={divPct} />
        </PaneBody>
        <PaneFooter>
          <StatusSection label="sources" value={data?.sources?.join(", ") || "—"} />
          <StatusDivider />
          <StatusSection label="status" value={payload?.status ?? state} />
          <StatusDivider />
          <StatusSection label="points" value={curve.length} tone="accent" />
          <StatusDivider />
          <StatusSection label="elapsed" value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`} />
        </PaneFooter>
      </Pane>
    </div>
  );
}

/* ── payoff chart (inline SVG, tokens only) ─────────────────────────── */

function PaperBasketResult({ view }: { view: Extract<BasketView, { kind: "result" }> }) {
  const data = view.data;
  if (!data) {
    return (
      <span role="status" className="u-text-mute" style={noteTextStyle}>
        The paper engine returned no basket result.
      </span>
    );
  }
  return (
    <div role="status" data-testid="osa-basket-result" style={libraryStyle}>
      <span className="u-text-mute" style={noteTextStyle}>
        {data.label ?? "PAPER"} ·{" "}
        {view.mode === "preview"
          ? "preview, nothing placed"
          : `${data.placed ?? 0} placed, ${data.failed ?? 0} failed`}{" "}
        · {data.model_priced_legs ?? 0} leg(s) priced from the model
      </span>
      <ul aria-label="Basket legs" style={libraryListStyle}>
        {data.legs.map((row) => (
          <li key={`${row.index}-${row.symbol}`} style={libraryItemStyle}>
            <span style={monoStyle}>{row.symbol}</span>
            <span>
              {row.side} {row.quantity}
            </span>
            <span style={monoStyle}>@ {fmtNum(row.reference_price)}</span>
            <span className="u-text-mute">
              {row.price_source === "model"
                ? "model-priced"
                : row.price_source === "live"
                  ? "live quote"
                  : "unpriced"}
            </span>
            {row.status && (
              <span className="u-text-mute">
                {row.status}
                {row.reason ? `: ${row.reason}` : ""}
              </span>
            )}
          </li>
        ))}
      </ul>
      {data.errors?.map((e) => (
        <span key={`e-${e.index}`} className="u-text-mute" style={noteTextStyle}>
          Leg {e.index + 1}: {e.reason}
        </span>
      ))}
    </div>
  );
}

const CHART_W = 560;
// FIX R2-#9: vertical budget trim (was 150) so the primary grid gains a row
// above the 900px fold; 120px still reads as the payoff curve.
const CHART_H = 120;
const CHART_PAD_X = 10;
const CHART_PAD_TOP = 10;
const CHART_PAD_BOTTOM = 16;

function PayoffChart({
  curve,
  breakevens,
  spot,
  targetCurve,
}: {
  curve: OsaCurvePoint[];
  breakevens: number[];
  spot: number | null;
  targetCurve: Array<{ spot: number; pnl: number }> | null;
}) {
  const geom = useMemo(() => {
    const xs: number[] = [];
    const pnl: number[] = [];
    for (const p of curve) {
      const x = num(p.spot);
      const y = num(p.pnl);
      if (x == null || y == null) continue;
      xs.push(x);
      pnl.push(y);
    }
    if (xs.length < 2) return null;
    const targetPts = (targetCurve ?? []).flatMap((p) => {
      const x = num(p.spot);
      const y = num(p.pnl);
      return x == null || y == null ? [] : [{ x, y }];
    });
    let lo = 0;
    let hi = 0;
    for (const v of [...pnl, ...targetPts.map((p) => p.y)]) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const span = hi - lo || 1;
    const xMin = xs[0];
    const xMax = xs[xs.length - 1];
    const xSpan = xMax - xMin || 1;
    const plotH = CHART_H - CHART_PAD_TOP - CHART_PAD_BOTTOM;
    const px = (x: number) => CHART_PAD_X + ((x - xMin) / xSpan) * (CHART_W - 2 * CHART_PAD_X);
    const py = (v: number) => CHART_PAD_TOP + (1 - (v - lo) / span) * plotH;
    const zeroY = py(0);
    const path = pnl
      .map((v, i) => `${i === 0 ? "M" : "L"}${px(xs[i]).toFixed(1)},${py(v).toFixed(1)}`)
      .join(" ");
    // Profit / loss fills: the curve clamped to one side of the zero line, closed on it.
    const fill = (clamp: (v: number) => number) =>
      `M${px(xs[0]).toFixed(1)},${zeroY.toFixed(1)} ` +
      xs.map((x, i) => `L${px(x).toFixed(1)},${py(clamp(pnl[i])).toFixed(1)}`).join(" ") +
      ` L${px(xs[xs.length - 1]).toFixed(1)},${zeroY.toFixed(1)} Z`;
    const profitPath = fill((v) => Math.max(v, 0));
    const lossPath = fill((v) => Math.min(v, 0));
    const targetPath =
      targetPts.length >= 2
        ? targetPts
            .map((p, i) => `${i === 0 ? "M" : "L"}${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`)
            .join(" ")
        : null;
    return { px, py, path, profitPath, lossPath, targetPath, xMin, xMax, zeroY };
  }, [curve, targetCurve]);

  if (!geom) {
    return (
      <div className="u-text-mute" style={noteTextStyle}>
        Curve data unavailable for chart.
      </div>
    );
  }

  const spotX = spot != null && spot >= geom.xMin && spot <= geom.xMax ? geom.px(spot) : null;

  return (
    <section style={chartCardStyle} aria-label="Expiration payoff chart">
      <span className="u-text-mute" style={noteTextStyle}>
        Expiration P&amp;L (solid) · target day (dashed, model) · visible grid
      </span>
      <svg
        width="100%"
        height={CHART_H}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        role="img"
        aria-label={`Expiration P&L from spot ${fmtNum(geom.xMin)} to ${fmtNum(geom.xMax)} with ${breakevens.length} breakeven marker${breakevens.length === 1 ? "" : "s"}${geom.targetPath ? ", target-day curve" : ""}`}
        preserveAspectRatio="none"
      >
        {/* profit / loss area fills, tokens only */}
        <path d={geom.profitPath} fill="var(--positive)" fillOpacity={0.15} stroke="none" />
        <path d={geom.lossPath} fill="var(--negative)" fillOpacity={0.15} stroke="none" />
        {/* zero P&L line — structural reference */}
        <line
          x1={CHART_PAD_X}
          x2={CHART_W - CHART_PAD_X}
          y1={geom.zeroY}
          y2={geom.zeroY}
          stroke="var(--border-strong)"
          strokeWidth={1}
        />
        {/* target-day P&L, dashed */}
        {geom.targetPath && (
          <path
            d={geom.targetPath}
            fill="none"
            stroke="var(--warning, var(--accent))"
            strokeWidth={1.25}
            strokeDasharray="4 3"
          />
        )}
        {/* P&L at expiry — the solid series */}
        <path d={geom.path} fill="none" stroke="var(--accent-2, var(--accent))" strokeWidth={1.5} />
        {/* breakeven markers, in-line on the zero line */}
        {breakevens.map((b) => (
          <circle
            key={b}
            cx={geom.px(b)}
            cy={geom.zeroY}
            r={3}
            fill="var(--bg)"
            stroke="var(--accent-2, var(--accent))"
            strokeWidth={1.5}
          />
        ))}
        {/* current spot marker */}
        {spotX != null && (
          <line
            x1={spotX}
            x2={spotX}
            y1={CHART_PAD_TOP}
            y2={CHART_H - CHART_PAD_BOTTOM}
            stroke="var(--text-primary)"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        )}
        {/* axis hints */}
        <text
          x={CHART_PAD_X}
          y={CHART_H - 4}
          fontSize={9}
          fill="var(--text-mute)"
          fontFamily="JetBrains Mono, monospace"
        >
          {fmtNum(geom.xMin, 0)}
        </text>
        <text
          x={CHART_W - CHART_PAD_X}
          y={CHART_H - 4}
          fontSize={9}
          fill="var(--text-mute)"
          textAnchor="end"
          fontFamily="JetBrains Mono, monospace"
        >
          {fmtNum(geom.xMax, 0)}
        </text>
      </svg>
    </section>
  );
}

/**
 * Target-day slider (T+N). Off by default: the target curve is requested only
 * when the user turns it on. The range runs from 0 to the first expiry in days.
 */
function TargetDayControl({
  days,
  maxDays,
  onChange,
  reason,
  requested,
}: {
  days: number | null;
  maxDays: number | null;
  onChange: (days: number | null) => void;
  reason: string | null;
  requested: boolean;
}) {
  if (maxDays == null) {
    return (
      <div className="u-text-mute" style={noteTextStyle}>
        Target day: enter each leg expiry to set the T+N range.
      </div>
    );
  }
  const value = days == null ? 0 : Math.min(days, maxDays);
  return (
    <div style={targetRowStyle}>
      <span className="u-text-mute" style={noteTextStyle}>
        TARGET DAY
      </span>
      <input
        type="range"
        min={0}
        max={maxDays}
        step={1}
        value={value}
        disabled={!requested}
        aria-label="Target day offset in days"
        aria-valuetext={`T plus ${value} days`}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ flex: 1, minWidth: 120 }}
      />
      <span style={targetValueStyle}>{requested ? `T+${value}d of ${maxDays}` : "off"}</span>
      {requested ? (
        <button type="button" className="btn btn--ghost" onClick={() => onChange(null)}>
          Off
        </button>
      ) : (
        <button type="button" className="btn btn--ghost" onClick={() => onChange(0)}>
          On
        </button>
      )}
      {requested && reason && (
        <span className="u-text-mute" style={noteTextStyle}>
          {reason}
        </span>
      )}
    </div>
  );
}

/* ── small inputs (kit Field for the strip, dense inputs for the matrix) ── */

function NumField({
  label,
  value,
  onChange,
  step = 1,
  min,
  width,
  ariaLabel,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  step?: number;
  min?: number;
  width?: number;
  ariaLabel: string;
}) {
  const [text, setText] = useState<string>(() => String(value));
  useEffect(() => {
    setText(String(value));
  }, [value]);
  return (
    <Field
      label={label}
      // FIX R2-#3: `type="number"` renders the value with the OS locale
      // decimal separator (tr-TR "0,25"); a text input with a dot-decimal
      // value + `inputMode="decimal"` pins en-US formatting.
      type="text"
      inputMode="decimal"
      value={text}
      step={step}
      min={min}
      width={width}
      aria-label={ariaLabel}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== "" && Number.isFinite(n) && (min == null || n >= min)) {
          onChange(n);
        }
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

/** Optional spot: blank clears it (the backend then uses the live quote). */
function SpotField({
  value,
  onChange,
  width,
  ariaLabel,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  width?: number;
  ariaLabel: string;
}) {
  const [text, setText] = useState<string>(() => (value == null ? "" : String(value)));
  useEffect(() => {
    setText(value == null ? "" : String(value));
  }, [value]);
  return (
    <Field
      label="Spot"
      type="text"
      inputMode="decimal"
      value={text}
      step={1}
      width={width}
      aria-label={ariaLabel}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        if (raw.trim() === "") {
          onChange(null);
          return;
        }
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) onChange(n);
      }}
      onBlur={() => setText(value == null ? "" : String(value))}
    />
  );
}
/**
 * Leg number input. `allowBlank` lets a cleared field report null (the value
 * the user has not entered); otherwise a blank entry is ignored.
 */
function NumInput({
  value,
  onChange,
  step = 1,
  min,
  ariaLabel,
  allowBlank = false,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  step?: number;
  min?: number;
  ariaLabel: string;
  allowBlank?: boolean;
}) {
  const toText = (v: number | null) => (v == null ? "" : String(v));
  const [text, setText] = useState<string>(() => toText(value));
  useEffect(() => {
    setText(toText(value));
  }, [value]);
  return (
    <input
      // FIX R2-#3: en-US dot decimals (see NumField note).
      type="text"
      inputMode="decimal"
      className="fn-num-input"
      style={numInputStyle}
      value={text}
      step={step}
      min={min}
      aria-label={ariaLabel}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        if (raw.trim() === "") {
          if (allowBlank) onChange(null);
          return;
        }
        const n = Number(raw);
        if (Number.isFinite(n) && (min == null || n >= min)) {
          onChange(n);
        }
      }}
      onBlur={() => setText(toText(value))}
    />
  );
}

function MiniToggle({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (v: string) => void;
  ariaLabel: string;
}) {
  return (
    <span role="group" aria-label={ariaLabel} style={miniToggleStyle}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          disabled={value === o.value}
          onClick={() => onChange(o.value)}
          title={o.label}
          className={`fn-segmented__opt${value === o.value ? " fn-segmented__opt--active" : ""}`}
          style={miniToggleBtnStyle}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}

/* ── helpers ───────────────────────────────────────────────────────── */

function num(v: unknown): number | null {
  // GUARD: Number(null) === 0 — an absent value must stay missing (em-dash),
  // never collapse into a fabricated zero.
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Zero crossings of the P&L curve, linearly interpolated. */
function computeBreakevens(curve: OsaCurvePoint[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < curve.length; i += 1) {
    const y1 = num(curve[i - 1]?.pnl);
    const y2 = num(curve[i]?.pnl);
    const x1 = num(curve[i - 1]?.spot);
    const x2 = num(curve[i]?.spot);
    if (y1 == null || y2 == null || x1 == null || x2 == null) continue;
    if ((y1 <= 0 && y2 >= 0) || (y1 >= 0 && y2 <= 0)) {
      const denom = Math.abs(y1) + Math.abs(y2);
      const t = denom === 0 ? 0 : Math.abs(y1) / denom;
      out.push(x1 + (x2 - x1) * t);
    }
  }
  return out;
}

/**
 * The decision-relevant slice of the 101-point wire curve: the endpoints,
 * the current spot, every strike and every breakeven — each snapped to its
 * nearest wire curve point (no interpolation beyond what the backend sent).
 */
function keyPriceRows(
  curve: OsaCurvePoint[],
  breakevens: number[],
  strikes: number[],
  spot: number | null,
): PayoffRow[] {
  const points: PayoffRow[] = [];
  for (const p of curve) {
    const s = num(p.spot);
    if (s == null) continue;
    points.push({ spot: s, payoff: num(p.payoff), pnl: num(p.pnl) });
  }
  if (points.length < 2) return [];
  const targets = [
    points[0].spot,
    points[points.length - 1].spot,
    ...(spot == null ? [] : [spot]),
    ...strikes,
    ...breakevens,
  ];
  const picked = new Set<number>();
  for (const t of targets) {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < points.length; i += 1) {
      const d = Math.abs(points[i].spot - t);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    picked.add(best);
  }
  return [...picked].sort((a, b) => a - b).map((i) => points[i]);
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  const n = num(v);
  if (n == null) return "—";
  return formatNumber(n, digits);
}

function fmtSigned(v: number | null | undefined, digits = 2): string {
  const n = num(v);
  if (n == null) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${formatNumberFixed(n, digits)}`;
}

/* ── styles (design tokens only) ───────────────────────────────────── */

const kpiGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: 10,
};

const chartCardStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  // FIX R2-#9: trimmed from 10/12 to lift the primary grid above the fold.
  padding: "8px 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  background: "var(--scrim-low)",
};

const editorWrapStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  overflowX: "auto",
  minWidth: 0,
};

const EDITOR_COLS = "64px 52px minmax(64px,1fr) 124px minmax(58px,1fr) minmax(54px,1fr) 48px 76px 22px";

const editorGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: EDITOR_COLS,
  gap: 6,
  alignItems: "center",
  minWidth: 470,
};

// Labels are written already-uppercase on purpose: no new
// `text-transform` site (the lang=tr uppercase defect is a central fix).
const editorHeadStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-xs)",
  letterSpacing: "var(--tracking-label)",
  color: "var(--text-mute)",
  padding: "0 2px",
};

const editorNumHeadStyle: CSSProperties = { textAlign: "right" };

const editorRowStyle: CSSProperties = {
  padding: "2px 0",
  borderBottom: "1px solid var(--border-subtle)",
};

const editorFootStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
  marginTop: 4,
};

const tableWrapStyle: CSSProperties = { minWidth: 0 };

const targetRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
};

const targetValueStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-sm)",
  color: "var(--text-primary)",
  minWidth: 96,
  textAlign: "right",
};

const libraryStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 };

const libraryRowStyle: CSSProperties = { display: "flex", alignItems: "flex-end", flexWrap: "wrap", gap: 10 };

const libraryListStyle: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
};

const libraryItemStyle: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 6 };

const tableHeadStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 12,
  marginBottom: 6,
};

const assumptionRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-end",
  gap: 10,
};

const numInputStyle: CSSProperties = {
  width: "100%",
  minWidth: 0,
  padding: "3px 6px",
  background: "var(--bg-elev-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  color: "var(--text-primary)",
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  fontSize: "var(--font-size-sm)",
  outline: "none",
};

const premiumStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-display)",
  fontWeight: 600,
  fontSize: "var(--font-size-sm)",
  textAlign: "right",
};

const removeBtnStyle: CSSProperties = {
  height: 20,
  minWidth: 0,
  padding: "0 6px",
  lineHeight: "20px",
};

const noteTextStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  fontFamily: "var(--font-mono)",
  letterSpacing: "0.05em",
};

const monoStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-secondary)",
};

const monoStrongStyle: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
};

const miniToggleStyle: CSSProperties = {
  display: "inline-flex",
  gap: 2,
};

const miniToggleBtnStyle: CSSProperties = {
  padding: "1px 5px",
  fontSize: "var(--font-size-2xs)",
  height: 20,
  minWidth: 0,
};
