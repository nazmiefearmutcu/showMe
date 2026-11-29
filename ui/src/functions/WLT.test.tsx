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
import { WLTPane } from "./WLT";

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
