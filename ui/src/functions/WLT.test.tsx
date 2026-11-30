/**
 * WLT pane: read-only wallet honesty states.
 *
 * Pins:
 *  - nothing is requested until a public address is entered;
 *  - an unpriced holding shows a dash and "unpriced", never zero;
 *  - the activity type filter narrows the rows and the chip counts stay honest;
 *  - an invalid address is explained instead of showing an empty table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  TOP_HOLDINGS,
  WLTPane,
  filterByVerification,
  holdingsTotals,
  otherRow,
  splitHoldings,
  type WalletHolding,
} from "./WLT";

const { mockState, useFunctionSpy } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    useFunctionSpy(args);
    return {
      state: mockState.state,
      data: mockState.data,
      error: mockState.error,
      refetch: vi.fn(),
    };
  },
}));

const ADDR = "0x1111111111111111111111111111111111111111";

function holdingsPayload() {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      section: "holdings",
      chain: "ethereum",
      address: ADDR,
      as_of: "2026-11-29T10:00:00+00:00",
      source: ["blockscout"],
      total_usd: 6000,
      priced_count: 1,
      unpriced_count: 1,
      flagged_count: 0,
      rows: [
        {
          symbol: "ETH",
          contract: "native",
          balance: 2,
          price_usd: 3000,
          usd_value: 6000,
          priced: true,
          share: 1,
        },
        {
          symbol: "BBB",
          contract: "0xbbb",
          balance: 3,
          price_usd: null,
          usd_value: null,
          priced: false,
          share: null,
        },
      ],
      methodology: "Unpriced holdings are excluded from the share.",
    },
    sources: ["blockscout"],
    warnings: [],
  };
}

function activityPayload() {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      section: "activity",
      chain: "ethereum",
      address: ADDR,
      as_of: "2026-11-29T10:00:00+00:00",
      source: ["blockscout"],
      type_counts: { SWAP: 1, SEND: 1, RECEIVE: 0, OTHER: 0 },
      unclassified_count: 0,
      rows: [
        {
          hash: "0xswap0000000000000000000000000000000000000000000000000000000000aa",
          timestamp: "2026-01-03T00:00:00Z",
          status: "ok",
          classified: true,
          type: "SWAP",
          legs: [
            { direction: "out", symbol: "USDC", amount: 1, contract: "0xusdc" },
            { direction: "in", symbol: "WETH", amount: 0.5, contract: "0xweth" },
          ],
          explorer_url: "https://etherscan.io/tx/0xswap",
        },
        {
          hash: "0xsend0000000000000000000000000000000000000000000000000000000000bb",
          timestamp: "2026-01-02T00:00:00Z",
          status: "ok",
          classified: true,
          type: "SEND",
          legs: [{ direction: "out", symbol: "ETH", amount: 1, contract: "native" }],
          explorer_url: "https://etherscan.io/tx/0xsend",
        },
      ],
    },
    sources: ["blockscout"],
    warnings: [],
  };
}

function row(partial: Partial<WalletHolding> & { contract: string }): WalletHolding {
  return {
    symbol: null,
    name: null,
    balance: 1,
    price_usd: null,
    usd_value: null,
    price_source: null,
    priced: false,
    flagged: false,
    verified: null,
    share: null,
    ...partial,
  };
}

/** One native coin, four tokens with each verification state (one unpriced), and nine more verified tokens. */
function verificationRows(): WalletHolding[] {
  const rows: WalletHolding[] = [
    row({ symbol: "ETH", contract: "native", priced: true, usd_value: 1000, price_usd: 1000 }),
    row({ symbol: "GOOD", contract: "0xgood", priced: true, usd_value: 500, verified: true }),
    row({ symbol: "BAD", contract: "0xbad", priced: true, usd_value: 300, verified: false }),
    row({ symbol: "UNK", contract: "0xunk", priced: true, usd_value: 200, verified: null }),
  ];
  for (let i = 1; i <= 9; i += 1) {
    rows.push(row({ symbol: `X${i}`, contract: `0xx${i}`, priced: true, usd_value: 10, verified: true }));
  }
  rows.push(row({ symbol: "NOPRICE", contract: "0xnp", priced: false, verified: null }));
  return rows;
}

describe("WLT holdings: verification, tail and total", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockState.state = "ok";
    mockState.error = null;
  });

  afterEach(() => {
    cleanup();
  });

  it("filters tokens by verification and keeps the native coin visible", () => {
    const rows = verificationRows();
    const verified = filterByVerification(rows, "verified").map((r) => r.symbol);
    expect(verified).toContain("ETH");
    expect(verified).toContain("GOOD");
    expect(verified).not.toContain("BAD");
    expect(verified).not.toContain("UNK");
    const unverified = filterByVerification(rows, "unverified").map((r) => r.symbol);
    expect(unverified).toContain("ETH");
    expect(unverified).toContain("BAD");
    expect(unverified).toContain("UNK");
    expect(unverified).toContain("NOPRICE");
    expect(unverified).not.toContain("GOOD");
    expect(filterByVerification(rows, "all")).toHaveLength(rows.length);
  });

  it("totals only priced USD and counts unpriced rows separately", () => {
    const totals = holdingsTotals(verificationRows());
    expect(totals.pricedUsd).toBe(1000 + 500 + 300 + 200 + 90);
    expect(totals.priced).toBe(13);
    expect(totals.unpriced).toBe(1);
    expect(totals.shown).toBe(14);
  });

  it("groups the tail beyond the top holdings into one OTHER row", () => {
    const rows = verificationRows();
    const { head, tail } = splitHoldings(rows);
    expect(TOP_HOLDINGS).toBe(10);
    expect(head).toHaveLength(10);
    expect(tail.map((r) => r.symbol)).toEqual(["X7", "X8", "X9", "NOPRICE"]);
    const other = otherRow(tail);
    expect(other.other).toBe(true);
    expect(other.count).toBe(4);
    expect(other.unpriced).toBe(1);
    expect(other.usd_value).toBe(30);
    expect(other.balance).toBeNull();
  });

  it("shows OTHER by default, reveals the tail on Show all, and badges unverified tokens", () => {
    mockState.data = {
      data: {
        status: "ok",
        data_mode: "delayed_reference",
        section: "holdings",
        as_of: "2026-11-29T10:00:00+00:00",
        source: ["blockscout"],
        total_usd: 2100,
        priced_count: 13,
        unpriced_count: 1,
        flagged_count: 0,
        rows: verificationRows(),
      },
      sources: ["blockscout"],
      warnings: [],
    };
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: ADDR } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));

    expect(screen.getByText("OTHER · 4 tokens · 1 unpriced")).toBeTruthy();
    expect(screen.getByText("unverified")).toBeTruthy();
    expect(screen.getByText("verification unknown")).toBeTruthy();
    expect(screen.getByText(/2 tokens with unknown verification/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show all 14" }));
    expect(screen.queryByText("OTHER · 4 tokens · 1 unpriced")).toBeNull();
    expect(screen.getAllByText("verification unknown")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Show top 10 + OTHER" })).toBeTruthy();
  });

  it("shows a total footer with the shown and unpriced counts", () => {
    mockState.data = {
      data: { status: "ok", section: "holdings", total_usd: 2100, rows: verificationRows() },
      sources: [],
      warnings: [],
    };
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: ADDR } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    const total = screen.getByTestId("wlt-total");
    expect(total.textContent).toContain("14 shown");
    expect(total.textContent).toContain("1 unpriced");
  });

  it("says why tokens have no price when the keyless lookup could not reach them", () => {
    const note =
      "4 tokens not looked up: the keyless CoinGecko API prices one token per request, so each read looks up at most 8; they stay unpriced until a later read reaches them.";
    mockState.data = {
      data: {
        status: "ok",
        section: "holdings",
        total_usd: 2100,
        rows: verificationRows(),
        price_notes: [note],
      },
      sources: [],
      warnings: [],
    };
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: ADDR } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    expect(screen.getByTestId("wlt-price-note").textContent).toBe(note);
  });

  it("the Verified filter hides unverified tokens and their badge", () => {
    mockState.data = {
      data: { status: "ok", section: "holdings", total_usd: 2100, rows: verificationRows() },
      sources: [],
      warnings: [],
    };
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: ADDR } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    expect(screen.getByText("unverified")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Verified" }));
    expect(screen.queryByText("unverified")).toBeNull();
    expect(screen.queryByText("verification unknown")).toBeNull();
    const total = screen.getByTestId("wlt-total");
    expect(total.textContent).toContain("11 shown");
    expect(total.textContent).toContain("0 unpriced");
    expect(screen.getByRole("button", { name: "Show all 11" })).toBeTruthy();
    // The filtered total includes the native coin, so the caption must say so.
    expect(screen.getByText(/priced verified holdings \(native coin included\)/)).toBeTruthy();
  });
});

describe("WLT pane", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockState.state = "ok";
    mockState.data = holdingsPayload();
    mockState.error = null;
    useFunctionSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("asks for nothing until an address is entered", () => {
    render(<WLTPane code="WLT" />);
    const last = useFunctionSpy.mock.calls[useFunctionSpy.mock.calls.length - 1][0] as {
      enabled: boolean;
    };
    expect(last.enabled).toBe(false);
    expect(screen.getByText("Paste a public address")).toBeTruthy();
  });

  it("sends chain, address and view to the backend after submit", () => {
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: `  ${ADDR} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    const last = useFunctionSpy.mock.calls[useFunctionSpy.mock.calls.length - 1][0] as {
      params: Record<string, unknown>;
      enabled: boolean;
    };
    expect(last.enabled).toBe(true);
    expect(last.params).toMatchObject({
      chain: "ethereum",
      address: ADDR,
      section: "holdings",
    });
  });

  it("shows an unpriced holding as a dash and unpriced, never zero", () => {
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: ADDR } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    expect(screen.getByText("unpriced")).toBeTruthy();
    expect(screen.getByText("priced")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("filters activity by type", () => {
    mockState.data = activityPayload();
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: ADDR } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
    expect(screen.getByText("−1 USDC · +0.5 WETH")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /Send/ }));
    expect(screen.queryByText("−1 USDC · +0.5 WETH")).toBeNull();
    expect(screen.getByText("−1 ETH")).toBeTruthy();
  });

  it("explains an invalid address instead of an empty table", () => {
    mockState.data = {
      data: {
        status: "invalid_input",
        reason: "Enter a ethereum public address (0x followed by 40 hex characters).",
        rows: [],
      },
      sources: [],
      warnings: [],
    };
    render(<WLTPane code="WLT" />);
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Read wallet" }));
    expect(screen.getByText("Check the address")).toBeTruthy();
  });
});
