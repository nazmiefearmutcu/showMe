import type { CredentialRecord } from "./ordq-model";
import { describe, expect, it } from "vitest";
import {
  KILL_CONFIRMATION,
  accountsFromCredentials,
  approveReady,
  describeEvent,
  formatCountdown,
  formatLatencyMs,
  killReady,
  labelFor,
  latencyFor,
  limitsToForm,
  parseBlockedSymbols,
  parseLimitsForm,
  rejectReasonOk,
  secondsUntil,
  type LatencyRow,
  type LimitsForm,
  type RiskLimitsPayload,
} from "./ordq-model";

const CREDS = [
  { credential_id: "c2", exchange_id: "alpaca", account_label: "Equity main" },
  { credential_id: "c1", exchange_id: "binance", account_label: "  " },
];
const ACCOUNTS = accountsFromCredentials(CREDS);

const OFF_LIMITS: RiskLimitsPayload = {
  max_order_notional: null,
  max_position_notional: null,
  max_daily_loss: null,
  blocked_symbols: [],
  allowed_order_types: null,
  queue_automated_orders: false,
  queue_expiry_seconds: 300,
  approval_price_tolerance_pct: 1,
};

function formFrom(overrides: Partial<LimitsForm> = {}): LimitsForm {
  return { ...limitsToForm(OFF_LIMITS), ...overrides };
}

describe("accountsFromCredentials", () => {
  it("lists paper first and keeps credentials sorted by broker name", () => {
    expect(ACCOUNTS.map((a) => a.name)).toEqual(["paper", "alpaca:c2", "binance:c1"]);
    expect(ACCOUNTS[0]).toEqual({ name: "paper", label: "paper", kind: "paper" });
  });

  it("returns a null label when a credential has no usable label", () => {
    expect(ACCOUNTS.find((a) => a.name === "binance:c1")?.label).toBeNull();
    expect(ACCOUNTS.find((a) => a.name === "alpaca:c2")?.label).toBe("Equity main");
  });

  it("still offers paper when the credential list is unreadable", () => {
    expect(accountsFromCredentials(undefined).map((a) => a.name)).toEqual(["paper"]);
  });
});

describe("labelFor and approveReady", () => {
  it("returns the paper name for the paper broker and the stored label otherwise", () => {
    expect(labelFor("paper", ACCOUNTS)).toBe("paper");
    expect(labelFor("alpaca:c2", ACCOUNTS)).toBe("Equity main");
    expect(labelFor("binance:c1", ACCOUNTS)).toBeNull();
    expect(labelFor("unknown:zz", ACCOUNTS)).toBeNull();
  });

  it("approves only on an exact typed label and never when the label is unknown", () => {
    expect(approveReady("Equity main", "Equity main")).toBe(true);
    expect(approveReady("  Equity main ", "Equity main")).toBe(true);
    expect(approveReady("equity main", "Equity main")).toBe(false);
    expect(approveReady("", "Equity main")).toBe(false);
    expect(approveReady("anything", null)).toBe(false);
  });
});

describe("killReady", () => {
  it("needs at least one account", () => {
    const check = killReady([], KILL_CONFIRMATION, {}, ACCOUNTS);
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/at least one account/);
  });

  it("needs the word KILL before any label", () => {
    const check = killReady(["paper"], "kill", { paper: "paper" }, ACCOUNTS);
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/Type KILL/);
  });

  it("needs every selected account label typed exactly", () => {
    const partial = killReady(["paper", "alpaca:c2"], "KILL", { paper: "paper" }, ACCOUNTS);
    expect(partial.ok).toBe(false);
    expect(partial.reason).toMatch(/alpaca:c2/);
    const wrong = killReady(
      ["paper", "alpaca:c2"],
      "KILL",
      { paper: "paper", "alpaca:c2": "equity" },
      ACCOUNTS,
    );
    expect(wrong.ok).toBe(false);
    const good = killReady(
      ["paper", "alpaca:c2"],
      "KILL",
      { paper: "paper", "alpaca:c2": "Equity main" },
      ACCOUNTS,
    );
    expect(good).toEqual({ ok: true, reason: null });
  });

  it("blocks a selected account whose label cannot be resolved", () => {
    const check = killReady(["binance:c1"], "KILL", { "binance:c1": "anything" }, ACCOUNTS);
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/label unknown/);
  });
});

describe("rejectReasonOk", () => {
  it("needs three non-blank characters", () => {
    expect(rejectReasonOk("ab")).toBe(false);
    expect(rejectReasonOk("   ")).toBe(false);
    expect(rejectReasonOk("too large")).toBe(true);
  });
});

describe("parseBlockedSymbols", () => {
  it("splits on commas and spaces, upper-cases and removes duplicates", () => {
    expect(parseBlockedSymbols("gme, amc  gme;btc")).toEqual(["GME", "AMC", "BTC"]);
    expect(parseBlockedSymbols("   ")).toEqual([]);
  });
});

describe("limitsToForm and parseLimitsForm", () => {
  it("maps null limits to blank boxes (off), never to zero", () => {
    const form = limitsToForm(OFF_LIMITS);
    expect(form.max_order_notional).toBe("");
    expect(form.max_daily_loss).toBe("");
    expect(form.order_types).toEqual({
      market: true,
      limit: true,
      stop: true,
      stop_limit: true,
    });
  });

  it("round-trips saved numbers and a partial order-type list", () => {
    const saved: RiskLimitsPayload = {
      ...OFF_LIMITS,
      max_order_notional: 2500,
      blocked_symbols: ["GME"],
      allowed_order_types: ["limit"],
      queue_automated_orders: true,
    };
    const form = limitsToForm(saved);
    expect(form.max_order_notional).toBe("2500");
    expect(form.order_types.limit).toBe(true);
    expect(form.order_types.market).toBe(false);
    const parsed = parseLimitsForm(form);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.max_order_notional).toBe(2500);
      expect(parsed.payload.allowed_order_types).toEqual(["limit"]);
      expect(parsed.payload.blocked_symbols).toEqual(["GME"]);
      expect(parsed.payload.queue_automated_orders).toBe(true);
    }
  });

  it("sends blank limits as null and all four order types as null (every type allowed)", () => {
    const parsed = parseLimitsForm(formFrom());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.payload.max_order_notional).toBeNull();
      expect(parsed.payload.max_position_notional).toBeNull();
      expect(parsed.payload.max_daily_loss).toBeNull();
      expect(parsed.payload.allowed_order_types).toBeNull();
    }
  });

  it("rejects a zero, negative or non-numeric notional instead of saving zero", () => {
    for (const bad of ["0", "-5", "abc", "1e15"]) {
      const parsed = parseLimitsForm(formFrom({ max_order_notional: bad }));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.errors.max_order_notional).toMatch(/above 0/);
    }
  });

  it("refuses to save with no order type ticked", () => {
    const parsed = parseLimitsForm(
      formFrom({
        order_types: { market: false, limit: false, stop: false, stop_limit: false },
      }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.errors.order_types).toMatch(/at least one order type/);
  });

  it("validates expiry as a whole number of seconds and the tolerance as a percentage", () => {
    const parsed = parseLimitsForm(
      formFrom({ queue_expiry_seconds: "10", approval_price_tolerance_pct: "80" }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.errors.queue_expiry_seconds).toMatch(/30 to 86400/);
      expect(parsed.errors.approval_price_tolerance_pct).toMatch(/at most 50/);
    }
    const fractional = parseLimitsForm(formFrom({ queue_expiry_seconds: "90.5" }));
    expect(fractional.ok).toBe(false);
  });
});

describe("latencyFor", () => {
  const rows: LatencyRow[] = [
    {
      ts: "2026-11-29T10:00:00+00:00",
      broker: "paper",
      symbol: "AAPL",
      origin: "manual",
      outcome: "submitted",
      order_id: "o-1",
      round_trip_ms: 12.4,
    },
    {
      ts: "2026-11-29T10:01:00+00:00",
      broker: "paper",
      symbol: "MSFT",
      origin: "manual",
      outcome: "rejected",
      order_id: null,
      round_trip_ms: null,
    },
  ];

  it("joins on broker and order id", () => {
    expect(latencyFor({ broker: "paper", order_id: "o-1" }, rows)).toBe(12.4);
  });

  it("is null when there is no sample, a different broker, or no order id", () => {
    expect(latencyFor({ broker: "paper", order_id: "o-2" }, rows)).toBeNull();
    expect(latencyFor({ broker: "alpaca:c2", order_id: "o-1" }, rows)).toBeNull();
    expect(latencyFor({ broker: "paper", order_id: null }, rows)).toBeNull();
    expect(latencyFor({ broker: null, order_id: "o-1" }, rows)).toBeNull();
  });
});

describe("countdown and formatting", () => {
  it("counts whole seconds to expiry and reports expired", () => {
    const now = Date.parse("2026-11-29T10:00:00Z");
    expect(secondsUntil("2026-11-29T10:04:30Z", now)).toBe(270);
    expect(formatCountdown(270)).toBe("4m 30s");
    expect(formatCountdown(45)).toBe("45s");
    expect(formatCountdown(0)).toBe("expired");
    expect(formatCountdown(null)).toBe("—");
    expect(secondsUntil("not a date", now)).toBeNull();
    expect(secondsUntil(null, now)).toBeNull();
  });

  it("shows a missing latency as a dash, never as zero", () => {
    expect(formatLatencyMs(null)).toBe("—");
    expect(formatLatencyMs(0)).toBe("0 ms");
    expect(formatLatencyMs(1534)).toBe("1.53 s");
  });

  it("describes an event by its fields, skipping time and kind", () => {
    const text = describeEvent({
      ts: "t",
      kind: "risk_rejected",
      broker: "paper",
      rule: "max_order_notional",
      reason: null,
    });
    expect(text).toBe("broker: paper · rule: max_order_notional");
  });
});

describe("accountsFromCredentials backend record shape", () => {
  it("names a saved account from the backend `id` field, never exchange:undefined", () => {
    const accounts = accountsFromCredentials([
      { id: "c7", exchange_id: "binance", account_label: "Main" } as CredentialRecord,
      { exchange_id: "kraken", account_label: "No id" } as CredentialRecord,
    ]);
    expect(accounts.map((a) => a.name)).toEqual(["paper", "binance:c7"]);
    expect(labelFor("binance:c7", accounts)).toBe("Main");
  });
});
