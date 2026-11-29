/**
 * MICRO view switch: Ladder (default, unchanged), Depth, Tape and Imbalance.
 *
 * The transport is mocked. Pins that the Depth view draws from the real book
 * payload, that Tape renders its own trades poll, that Imbalance records one
 * sample per book poll (deduped by as_of), and that the view persists per
 * browser via usePersistentOption without ever inventing data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MICROPane } from "./MICRO";

interface FnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] };
  error?: Error | null;
  refetch: ReturnType<typeof vi.fn>;
}

const fn: FnState = { state: "idle", data: undefined, error: null, refetch: vi.fn() };
const seenParams: Record<string, unknown>[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    seenParams.push(args.params ?? {});
    return { state: fn.state, data: fn.data, error: fn.error, refetch: fn.refetch };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

const NOW = Date.parse("2026-11-29T12:00:00.000Z");

function book(asOfMs: number, imbalance: number) {
  return {
    data: {
      status: "ok",
      data_mode: "live_exchange",
      as_of: new Date(asOfMs).toISOString(),
      symbol: "BTCUSDT",
      asset_class: "CRYPTO",
      best_bid: 60000,
      best_ask: 60001,
      mid: 60000.5,
      spread: 1,
      spread_bps: 0.17,
      microprice: 60000.6,
      imbalance,
      bids: [
        { price: 60000, size: 2 },
        { price: 59999, size: 3 },
      ],
      asks: [
        { price: 60001, size: 1 },
        { price: 60002, size: 4 },
      ],
      rows: [
        { side: "bid", price: 60000, size: 2, cum_size: 2, notional: 120000 },
        { side: "ask", price: 60001, size: 1, cum_size: 1, notional: 60001 },
      ],
    },
    sources: ["binance"],
    warnings: [],
  };
}

beforeEach(() => {
  localStorage.clear();
  seenParams.length = 0;
  fn.state = "ok";
  fn.data = book(NOW, 0.12);
  fn.error = null;
  fn.refetch = vi.fn();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function openView(name: string) {
  const group = screen.getByRole("radiogroup", { name: "MICRO view" });
  fireEvent.click(within(group).getByRole("radio", { name }));
}

describe("MICRO views", () => {
  it("keeps the ladder as the default view with its levels control", () => {
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    expect(screen.getByLabelText("Order-book depth ladder")).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "Order-book depth" })).toBeInTheDocument();
    expect(screen.queryByTestId("micro-imbalance")).toBeNull();
  });

  it("switches to the Depth view and hides the ladder", () => {
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openView("Depth");
    expect(screen.queryByLabelText("Order-book depth ladder")).toBeNull();
    expect(screen.getByText("Cumulative depth")).toBeInTheDocument();
    expect(screen.getByText(/top 20 levels per side/)).toBeInTheDocument();
  });

  it("uses the Tape view's own trades request, not the book params", () => {
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openView("Tape");
    expect(screen.getByTestId("micro-tape")).toBeInTheDocument();
    expect(seenParams.some((p) => p.mode === "trades")).toBe(true);
    expect(screen.queryByRole("tablist", { name: "Order-book depth" })).toBeNull();
  });

  it("records one imbalance sample per book poll and shows them in Imbalance", () => {
    const { rerender } = render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    fn.data = book(NOW + 5_000, 0.45);
    rerender(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    fn.data = book(NOW + 10_000, 0.45); // same value, new poll: still a sample
    rerender(<MICROPane code="MICRO" symbol="BTCUSDT" />);

    openView("Imbalance");
    expect(screen.getByTestId("micro-imbalance")).toBeInTheDocument();
    expect(screen.getByText(/3 samples/)).toBeInTheDocument();
  });

  it("does not record a sample when the poll has no as_of", () => {
    const noStamp = book(NOW, 0.3);
    (noStamp.data as Record<string, unknown>).as_of = undefined;
    fn.data = noStamp;
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openView("Imbalance");
    expect(screen.getByText("Collecting samples")).toBeInTheDocument();
  });

  it("keeps the honest unavailable state in the Depth view for non-crypto", () => {
    fn.data = {
      data: {
        status: "empty",
        data_mode: "explicit_unavailable",
        symbol: "AAPL",
        asset_class: "EQUITY",
        reason: "L2 depth is not available from free sources for equities.",
        bids: [],
        asks: [],
        rows: [],
      },
    };
    render(<MICROPane code="MICRO" symbol="AAPL" />);
    openView("Depth");
    expect(screen.getByText(/Order book unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText("Cumulative depth")).toBeNull();
  });
});

describe("MICRO symbol switch", () => {
  it("does not mix another symbol's imbalance samples into the current history", () => {
    const { rerender } = render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    fn.data = book(NOW + 5_000, 0.45);
    rerender(<MICROPane code="MICRO" symbol="BTCUSDT" />);

    const eth = book(NOW + 10_000, 0.2);
    (eth.data as Record<string, unknown>).symbol = "ETHUSDT";
    fn.data = eth;
    rerender(<MICROPane code="MICRO" symbol="ETHUSDT" />);

    openView("Imbalance");
    expect(screen.getByText(/· 1 samples/)).toBeInTheDocument();
  });

  it("starts the tape buffer empty for the new symbol", () => {
    const withPrints = book(NOW, 0.1);
    (withPrints.data as Record<string, unknown>).trades = [
      { id: "1", t: NOW - 5_000, price: 60000, size: 1, side: "buy" },
    ];
    fn.data = withPrints;
    const { rerender } = render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    openView("Tape");
    expect(screen.getByText(/buffer 1\/500/)).toBeInTheDocument();

    const eth = book(NOW, 0.1);
    (eth.data as Record<string, unknown>).symbol = "ETHUSDT";
    (eth.data as Record<string, unknown>).trades = [];
    fn.data = eth;
    rerender(<MICROPane code="MICRO" symbol="ETHUSDT" />);
    expect(screen.getByText(/buffer 0\/500/)).toBeInTheDocument();
  });
});

describe("MICRO top-of-book imbalance gap", () => {
  it("shows a dash, not +0.0%, when the poll has no top-of-book size", () => {
    const noTob = book(NOW, 0.3);
    delete (noTob.data as Record<string, unknown>).imbalance;
    fn.data = noTob;
    render(<MICROPane code="MICRO" symbol="BTCUSDT" />);
    const kpi = screen.getByRole("region", { name: "MICRO KPI ribbon" });
    expect(within(kpi).getByText("Imbalance (TOB)")).toBeInTheDocument();
    expect(within(kpi).queryByText("+0.0%")).toBeNull();
    expect(within(kpi).getByText("no top-of-book size")).toBeInTheDocument();
  });
});
