import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApprovalQueueTile, KillSwitchTile, WorkingOrdersTile } from "./TradeDeskTiles";
import { __resetTradeDeskForTests } from "./trade-desk-store";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("@/lib/sidecar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sidecar")>()),
  sidecarFetch: (path: string, init?: RequestInit) => fetchMock(path, init),
}));

type Handler = (path: string, init?: RequestInit) => unknown;

/** Routes by `METHOD /path` (query stripped). A handler that throws becomes a failed read. */
function routes(table: Record<string, Handler>): void {
  fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path.split("?")[0]}`;
    const handler = table[key];
    if (!handler) throw new Error(`unexpected ${key}`);
    return handler(path, init);
  });
}

const CREDS = {
  records: [{ id: "c1", exchange_id: "binance", account_label: "Main" }],
};

const PENDING = {
  items: [
    {
      id: "q1",
      created_at: "2026-11-29T10:00:00+00:00",
      expires_at: new Date(Date.now() + 120_000).toISOString(),
      broker: "paper",
      origin: "bot",
      symbol: "AAPL",
      side: "buy",
      quantity: 3,
      order_type: "market",
      time_in_force: "day",
      limit_price: null,
      stop_price: null,
      notes: "",
      reference_price: 190,
      status: "pending",
      decided_at: null,
      decision_reason: null,
      order_id: null,
    },
  ],
  count: 1,
};

function baseRoutes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /api/trading/queue": () => PENDING,
    "GET /api/exchange/credentials": () => CREDS,
    "GET /api/broker/orders": () => ({ broker: "paper", rows: [] }),
    ...extra,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
  __resetTradeDeskForTests();
});

describe("ApprovalQueueTile", () => {
  it("lists pending orders and approves only after the account label is typed", async () => {
    routes(
      baseRoutes({
        "POST /api/trading/queue/q1/approve": () => ({ item: {}, order: {} }),
      }),
    );
    render(<ApprovalQueueTile />);

    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve AAPL from paper" }));

    const confirm = screen.getByRole("button", {
      name: "Confirm approve",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/to approve/i), { target: { value: "wrong" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/to approve/i), { target: { value: "paper" } });
    expect(confirm.disabled).toBe(false);

    fireEvent.click(confirm);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/trading/queue/q1/approve",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ confirmation_token: "paper" }),
        }),
      ),
    );
  });

  it("requires a reason of at least three characters to reject", async () => {
    routes(baseRoutes({ "POST /api/trading/queue/q1/reject": () => ({ item: {} }) }));
    render(<ApprovalQueueTile />);
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Reject AAPL from paper" }));
    const confirm = screen.getByRole("button", {
      name: "Confirm reject",
    }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText(/Reason for rejecting/i), {
      target: { value: "no" },
    });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Reason for rejecting/i), {
      target: { value: "too large" },
    });
    expect(confirm.disabled).toBe(false);
  });

  it("names a failed queue read instead of showing an empty queue", async () => {
    routes(
      baseRoutes({
        "GET /api/trading/queue": () => {
          throw new Error("store unreadable");
        },
      }),
    );
    render(<ApprovalQueueTile />);
    await waitFor(() =>
      expect(screen.getByText("Approval queue unavailable")).toBeTruthy(),
    );
    expect(screen.queryByText("Nothing waiting")).toBeNull();
    expect(screen.getByText(/store unreadable/)).toBeTruthy();
  });
});

describe("KillSwitchTile", () => {
  it("stays disabled until KILL and the account label are typed, and names unknown counts", async () => {
    routes(
      baseRoutes({
        "GET /api/broker/positions": () => {
          throw new Error("broker offline");
        },
        "POST /api/trading/kill-switch": () => ({ accounts: [] }),
      }),
    );
    render(<KillSwitchTile />);
    await waitFor(() => expect(screen.getByText("Accounts to stop")).toBeTruthy());

    fireEvent.click(screen.getByRole("checkbox", { name: /paper/ }));
    await waitFor(() =>
      expect(screen.getByTestId("kill-preview").textContent).toContain("positions unknown"),
    );

    const run = screen.getByRole("button", {
      name: /Run kill switch on 1 account/,
    }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type the label of paper"), {
      target: { value: "paper" },
    });
    expect(run.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type KILL/), { target: { value: "KILL" } });
    expect(run.disabled).toBe(false);
  });

  it("posts the typed confirmation and the account labels", async () => {
    routes(
      baseRoutes({
        "GET /api/broker/positions": () => ({ broker: "paper", rows: [] }),
        "POST /api/trading/kill-switch": () => ({
          accounts: [
            { account: "paper", steps: [{ step: "cancel_open_orders", status: "ok" }] },
          ],
        }),
      }),
    );
    render(<KillSwitchTile />);
    await waitFor(() => expect(screen.getByText("Accounts to stop")).toBeTruthy());
    fireEvent.click(screen.getByRole("checkbox", { name: /paper/ }));
    fireEvent.change(screen.getByLabelText("Type the label of paper"), {
      target: { value: "paper" },
    });
    fireEvent.change(screen.getByLabelText(/Type KILL/), { target: { value: "KILL" } });
    fireEvent.click(screen.getByRole("button", { name: /Run kill switch on 1 account/ }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/trading/kill-switch",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            accounts: ["paper"],
            confirmation: "KILL",
            account_labels: { paper: "paper" },
            flatten: false,
            stop_bots: true,
          }),
        }),
      ),
    );
    await waitFor(() => expect(screen.getByLabelText("Kill switch result")).toBeTruthy());
    expect(screen.getByLabelText("Kill switch result").textContent).toContain(
      "Cancel open orders: ok",
    );
  });
});

describe("WorkingOrdersTile", () => {
  it("cancels an order only after the second click", async () => {
    routes(
      baseRoutes({
        "GET /api/broker/orders": (path) =>
          path.includes("name=paper")
            ? {
                broker: "paper",
                rows: [
                  { order_id: "o1", symbol: "MSFT", side: "buy", quantity: 2, price: 100 },
                ],
              }
            : { broker: "x", rows: [] },
        "DELETE /api/broker/orders/o1": () => ({ ok: true }),
      }),
    );
    render(<WorkingOrdersTile />);
    await waitFor(() => expect(screen.getByText("MSFT")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Cancel MSFT on paper" }));
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancel MSFT on paper" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/broker/orders/o1?name=paper",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
  });

  it("names an account whose order read failed rather than reporting none", async () => {
    routes(
      baseRoutes({
        "GET /api/broker/orders": () => {
          throw new Error("broker timeout");
        },
      }),
    );
    render(<WorkingOrdersTile />);
    await waitFor(() =>
      expect(screen.getByText(/Unavailable: .*paper \(broker timeout\)/)).toBeTruthy(),
    );
    expect(screen.queryByText("No working orders")).toBeNull();
  });
});

describe("WorkingOrdersTile review fixes", () => {
  it("cancels through the account name, not the adapter display name", async () => {
    routes(
      baseRoutes({
        "GET /api/exchange/credentials": () => CREDS,
        "GET /api/broker/orders": (path) =>
          path.includes("name=binance%3Ac1")
            ? {
                // The adapter reports its own display name, which is not a registry key.
                broker: "ccxt:binance",
                rows: [{ order_id: "o9", symbol: "BTC/USDT", side: "buy", quantity: 1 }],
              }
            : { broker: "paper", rows: [] },
        "DELETE /api/broker/orders/o9": () => ({ ok: true }),
      }),
    );
    render(<WorkingOrdersTile />);
    await waitFor(() => expect(screen.getByText("BTC/USDT")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Cancel BTC/USDT on ccxt:binance" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancel BTC/USDT on ccxt:binance" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/broker/orders/o9?name=binance%3Ac1",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
  });

  it("never reports no orders while the saved accounts are unreadable", async () => {
    routes(
      baseRoutes({
        "GET /api/exchange/credentials": () => {
          throw new Error("credential store locked");
        },
      }),
    );
    render(<WorkingOrdersTile />);
    await waitFor(() =>
      expect(screen.getByText(/Saved accounts unavailable.*credential store locked/)).toBeTruthy(),
    );
    expect(screen.queryByText("No working orders")).toBeNull();
    expect(screen.queryByText(/Every account reports no open orders/)).toBeNull();
  });

  it("says when a full page of orders may hide more", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      order_id: `p${i}`,
      symbol: "SPY",
      side: "buy",
      quantity: 1,
    }));
    routes(baseRoutes({ "GET /api/broker/orders": () => ({ broker: "paper", rows }) }));
    render(<WorkingOrdersTile />);
    await waitFor(() => expect(screen.getByText(/Showing the first 100 open orders/)).toBeTruthy());
  });
});

describe("KillSwitchTile truncated order count", () => {
  it("shows open orders unknown when the broker returned a full page", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ order_id: `k${i}` }));
    routes(
      baseRoutes({
        "GET /api/exchange/credentials": () => ({ records: [] }),
        "GET /api/broker/orders": () => ({ broker: "paper", rows }),
        "GET /api/broker/positions": () => ({ broker: "paper", rows: [] }),
      }),
    );
    render(<KillSwitchTile />);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /paper/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("checkbox", { name: /paper/ }));
    await waitFor(() =>
      expect(screen.getByTestId("kill-preview").textContent).toContain("open orders unknown"),
    );
    expect(screen.getByTestId("kill-preview").textContent).not.toContain("100 open orders");
  });
});
