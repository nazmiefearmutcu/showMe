/**
 * ORDQ pane — queue decisions, typed confirmations, limits editor, kill switch, working orders.
 *
 * useFunction is replaced with a controllable snapshot and the sidecar is a
 * route-keyed fake, so each test drives one branch without a network or a broker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ORDQPane } from "./ORDQ";

interface Snapshot {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; fetched_at?: string } | undefined;
  error?: Error | null;
}

const snapshot = vi.hoisted(() => ({
  current: { state: "idle", data: undefined, error: null } as Snapshot,
}));
const refetchSpy = vi.hoisted(() => vi.fn());
const fetchSpy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: snapshot.current.state,
    data: snapshot.current.data,
    error: snapshot.current.error ?? undefined,
    refetch: refetchSpy,
  }),
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (path: string, init?: RequestInit) => fetchSpy(path, init),
}));

const AS_OF = "2026-11-29T10:00:00+00:00";
const FUTURE = "2026-11-29T10:04:00+00:00";

function queueItem(over: Record<string, unknown> = {}) {
  return {
    id: "q1",
    created_at: "2026-11-29T09:59:00+00:00",
    expires_at: FUTURE,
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
    reference_price: 190.5,
    status: "pending",
    decided_at: null,
    decision_reason: null,
    order_id: null,
    ...over,
  };
}

function payload(over: Record<string, unknown> = {}) {
  return {
    as_of: AS_OF,
    queue: { pending: [queueItem()], recent: [], pending_count: 1 },
    risk_limits: {
      max_order_notional: null,
      max_position_notional: null,
      max_daily_loss: null,
      blocked_symbols: [],
      allowed_order_types: null,
      queue_automated_orders: false,
      queue_expiry_seconds: 300,
      approval_price_tolerance_pct: 1,
    },
    events: [
      { ts: "2026-11-29T09:50:00+00:00", kind: "limits_changed", max_order_notional: null },
    ],
    latency: {
      stats: {},
      recent: [
        {
          ts: AS_OF,
          broker: "paper",
          symbol: "MSFT",
          origin: "manual",
          outcome: "submitted",
          order_id: "o-7",
          round_trip_ms: 41.2,
        },
      ],
      window_hours: 24,
      basis: "broker round-trip only",
    },
    sources: [{ name: "approval_queue", status: "ok" }],
    ...over,
  };
}

function setSnapshot(data: unknown, state: Snapshot["state"] = "ok") {
  snapshot.current = {
    state,
    data: state === "ok" ? { data, fetched_at: AS_OF } : undefined,
    error: null,
  };
}

interface Route {
  match: (path: string, init?: RequestInit) => boolean;
  reply: (path: string, init?: RequestInit) => unknown;
}

function installRoutes(routes: Route[]) {
  fetchSpy.mockImplementation(async (path: string, init?: RequestInit) => {
    const hit = routes.find((r) => r.match(path, init));
    if (!hit) throw new Error(`unexpected sidecar call ${init?.method ?? "GET"} ${path}`);
    return hit.reply(path, init);
  });
}

const CREDS_ROUTE: Route = {
  match: (p) => p === "/api/exchange/credentials",
  reply: () => ({
    records: [{ credential_id: "c2", exchange_id: "alpaca", account_label: "Equity main" }],
  }),
};

const ORDERS_ROUTE: Route = {
  match: (p) => p.startsWith("/api/broker/orders?"),
  reply: (p) => {
    if (p.includes("name=paper")) {
      return {
        broker: "paper",
        rows: [
          {
            order_id: "o-7",
            symbol: "MSFT",
            side: "buy",
            quantity: 2,
            price: 410,
            type: "limit",
            status: "open",
          },
          {
            order_id: "o-9",
            symbol: "TSLA",
            side: "sell",
            quantity: 1,
            price: 250,
            type: "limit",
            status: "open",
          },
        ],
      };
    }
    return { broker: "alpaca:c2", rows: [] };
  },
};

beforeEach(() => {
  fetchSpy.mockReset();
  refetchSpy.mockReset();
  setSnapshot(payload());
  installRoutes([CREDS_ROUTE, ORDERS_ROUTE]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ORDQ pane — approval queue", () => {
  it("shows pending approvals and the pending count", async () => {
    render(<ORDQPane code="ORDQ" />);
    expect(screen.getByRole("table", { name: "Pending approvals" })).toBeTruthy();
    expect(screen.getByText("AAPL")).toBeTruthy();
    expect(screen.getAllByText("1 pending").length).toBeGreaterThan(0);
  });

  it("approves only after the exact account label is typed, then sends the confirmation token", async () => {
    fetchSpy.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/approve"))
        return { item: { status: "approved" }, order: { id: "ord-1" } };
      if (path === "/api/exchange/credentials") return { records: [] };
      if (path.startsWith("/api/broker/orders?")) return { broker: "paper", rows: [] };
      throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    });
    render(<ORDQPane code="ORDQ" />);

    fireEvent.click(screen.getByRole("button", { name: "Approve buy AAPL on paper" }));
    const confirm = screen.getByRole("button", {
      name: "Approve and send",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    const input = screen.getByLabelText("Account label to confirm approval");
    fireEvent.change(input, { target: { value: "PAPER" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "paper" } });
    expect(confirm.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(refetchSpy).toHaveBeenCalled());
    const approveCall = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith("/approve"));
    expect(approveCall?.[0]).toBe("/api/trading/queue/q1/approve");
    expect(JSON.parse(String((approveCall?.[1] as RequestInit).body))).toEqual({
      confirmation_token: "paper",
    });
    expect(screen.getByRole("status").textContent).toMatch(/Approved BUY 3 AAPL on paper/);
  });

  it("keeps approve disabled when the account label is unknown", () => {
    setSnapshot(
      payload({
        queue: {
          pending: [queueItem({ id: "q2", broker: "binance:c9" })],
          recent: [],
          pending_count: 1,
        },
      }),
    );
    render(<ORDQPane code="ORDQ" />);
    const approve = screen.getByRole("button", {
      name: /Approve buy AAPL on binance:c9/,
    }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
  });

  it("rejects only with a reason of at least three characters", async () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("button", { name: "Reject buy AAPL on paper" }));
    const submit = screen.getByRole("button", {
      name: "Reject order",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Reason for rejecting"), {
      target: { value: "ok" },
    });
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Reason for rejecting"), {
      target: { value: "too large for today" },
    });
    expect(submit.disabled).toBe(false);
  });
});

describe("ORDQ pane — honest states", () => {
  it("shows the failure and a retry, never a blank queue, when the snapshot errors", () => {
    snapshot.current = {
      state: "error",
      data: undefined,
      error: new Error("sidecar down"),
    };
    render(<ORDQPane code="ORDQ" />);
    expect(screen.getByText("Order queue unavailable")).toBeTruthy();
    expect(screen.getByText("sidecar down")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Pending approvals" })).toBeNull();
  });

  it("marks unreadable risk limits as a blocking state with blank fields, not zero", () => {
    setSnapshot(
      payload({
        risk_limits: null,
        sources: [{ name: "risk_limits", status: "error", detail: "bad json" }],
      }),
    );
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Risk limits/ }));
    expect(screen.getByText("Risk limits unreadable")).toBeTruthy();
  });

  it("shows the sources footer with a named failing source", () => {
    setSnapshot(
      payload({ sources: [{ name: "approval_queue", status: "error", detail: "boom" }] }),
    );
    render(<ORDQPane code="ORDQ" />);
    expect(screen.getByText(/approval_queue:error/)).toBeTruthy();
  });
});

describe("ORDQ pane — risk limits editor", () => {
  it("blank limits are off and a zero is refused with a message", async () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Risk limits/ }));
    const notional = screen.getByLabelText(/Max order notional/) as HTMLInputElement;
    expect(notional.value).toBe("");
    fireEvent.change(notional, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    expect(
      fetchSpy.mock.calls.some((c) => (c[1] as RequestInit | undefined)?.method === "PUT"),
    ).toBe(false);
    expect(screen.getAllByText(/above 0/).length).toBeGreaterThan(0);
  });

  it("saves the parsed payload with PUT and keeps the typed value", async () => {
    fetchSpy.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/trading/risk-limits" && init?.method === "PUT") {
        return {
          limits: {
            max_order_notional: 1500,
            max_position_notional: null,
            max_daily_loss: null,
            blocked_symbols: ["GME"],
            allowed_order_types: null,
            queue_automated_orders: false,
            queue_expiry_seconds: 300,
            approval_price_tolerance_pct: 1,
          },
        };
      }
      if (path === "/api/exchange/credentials") return { records: [] };
      if (path.startsWith("/api/broker/orders?")) return { broker: "paper", rows: [] };
      throw new Error(`unexpected ${path}`);
    });
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Risk limits/ }));
    fireEvent.change(screen.getByLabelText(/Max order notional/), {
      target: { value: "1500" },
    });
    fireEvent.change(screen.getByLabelText(/Blocked symbols/), {
      target: { value: "gme" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    });
    const put = fetchSpy.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === "PUT",
    );
    expect(put).toBeDefined();
    const body = JSON.parse(String((put?.[1] as RequestInit).body));
    expect(body.max_order_notional).toBe(1500);
    expect(body.blocked_symbols).toEqual(["GME"]);
    expect(body.allowed_order_types).toBeNull();
    expect(await screen.findByText(/Saved\. Blank limits stay off\./)).toBeTruthy();
  });
});

describe("ORDQ pane — kill switch", () => {
  it("stays disabled until KILL and every selected label are typed", async () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "paper (paper)" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Type KILL to confirm") as HTMLInputElement).disabled).toBe(false),
    );
    const run = () =>
      screen.getByRole("button", {
        name: /Run kill switch on 1 account/,
      }) as HTMLButtonElement;
    expect(run().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type KILL to confirm"), {
      target: { value: "KILL" },
    });
    expect(run().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Label for paper"), {
      target: { value: "paper" },
    });
    expect(run().disabled).toBe(false);
  });

  it("posts the typed confirmation and shows the per-account steps", async () => {
    fetchSpy.mockImplementation(async (path: string) => {
      if (path === "/api/trading/kill-switch") {
        return {
          accounts: [
            {
              account: "paper",
              steps: [
                { step: "stop_bots", status: "ok", detail: "stopped 0" },
                { step: "reject_queue", status: "ok", detail: "1 rejected" },
                { step: "cancel_open_orders", status: "failed", detail: "broker timeout" },
                {
                  step: "flatten",
                  status: "skipped",
                  detail: "paper account: no live exposure",
                },
              ],
            },
          ],
          bots: { stopped: [] },
        };
      }
      if (path === "/api/exchange/credentials") return { records: [] };
      if (path.startsWith("/api/broker/orders?")) return { broker: "paper", rows: [] };
      throw new Error(`unexpected ${path}`);
    });
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "paper (paper)" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Type KILL to confirm") as HTMLInputElement).disabled).toBe(false),
    );
    fireEvent.change(screen.getByLabelText("Type KILL to confirm"), {
      target: { value: "KILL" },
    });
    fireEvent.change(screen.getByLabelText("Label for paper"), {
      target: { value: "paper" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Run kill switch on 1 account/ }));
    });
    const call = fetchSpy.mock.calls.find((c) => c[0] === "/api/trading/kill-switch");
    expect(JSON.parse(String((call?.[1] as RequestInit).body))).toEqual({
      accounts: ["paper"],
      confirmation: "KILL",
      account_labels: { paper: "paper" },
      flatten: false,
      stop_bots: true,
    });
    const result = await screen.findByRole("table", {
      name: "Kill switch steps per account",
    });
    expect(within(result).getByText("broker timeout")).toBeTruthy();
    expect(within(result).getByText("cancel_open_orders")).toBeTruthy();
  });

  it("warns before flattening live positions", () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Flatten live positions with market orders" }),
    );
    expect(screen.getByRole("note").textContent).toMatch(
      /market orders to close every open position/,
    );
  });
});

describe("ORDQ pane — working orders", () => {
  it("lists open orders per account with a latency where a sample exists and a dash where none", async () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Working orders/ }));
    const table = await screen.findByRole("table", { name: "Working orders" });
    await waitFor(() => expect(within(table).getByText("MSFT")).toBeTruthy());
    const msftRow = within(table).getByText("MSFT").closest("tr") as HTMLElement;
    expect(within(msftRow).getByText("41 ms")).toBeTruthy();
    const tslaRow = within(table).getByText("TSLA").closest("tr") as HTMLElement;
    expect(within(tslaRow).getByText("—")).toBeTruthy();
  });

  it("cancels only after a second confirmation click", async () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Working orders/ }));
    const table = await screen.findByRole("table", { name: "Working orders" });
    await waitFor(() => expect(within(table).getByText("MSFT")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Cancel MSFT on paper" }));
    expect(
      fetchSpy.mock.calls.some(
        (c) => (c[1] as RequestInit | undefined)?.method === "DELETE",
      ),
    ).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm cancel" }));
    });
    const del = fetchSpy.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === "DELETE",
    );
    expect(del?.[0]).toBe("/api/broker/orders/o-7?name=paper");
  });

  it("names an account whose orders cannot be read instead of showing it as empty", async () => {
    fetchSpy.mockImplementation(async (path: string) => {
      if (path === "/api/exchange/credentials") {
        return {
          records: [
            { credential_id: "c2", exchange_id: "alpaca", account_label: "Equity main" },
          ],
        };
      }
      if (path.includes("name=alpaca%3Ac2")) throw new Error("alpaca offline");
      return { broker: "paper", rows: [] };
    });
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Working orders/ }));
    expect(await screen.findByText(/alpaca:c2: alpaca offline/)).toBeTruthy();
  });
});

describe("ORDQ pane — event log", () => {
  it("lists the safety events the snapshot returned", () => {
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Event log/ }));
    expect(screen.getByRole("table", { name: "Safety events" })).toBeTruthy();
    expect(screen.getByText("limits_changed")).toBeTruthy();
  });
});

describe("ORDQ pane — review fixes", () => {
  it("reports a broker that declines a cancel instead of saying the cancel was sent", async () => {
    installRoutes([
      CREDS_ROUTE,
      {
        match: (p, init) => init?.method === "DELETE" && p.startsWith("/api/broker/orders/"),
        reply: () => ({ broker: "paper", ok: false }),
      },
      ORDERS_ROUTE,
    ]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Working orders/ }));
    const table = await screen.findByRole("table", { name: "Working orders" });
    await waitFor(() => expect(within(table).getByText("MSFT")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Cancel MSFT on paper" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm cancel" }));
    });
    expect(await screen.findByText(/did not confirm the cancel of MSFT/)).toBeTruthy();
    expect(screen.queryByText(/Cancel accepted/)).toBeNull();
  });

  it("shows an unreadable event log as a named state, never as an empty list", () => {
    setSnapshot(payload({ events: null }));
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Event log/ }));
    expect(screen.getByText(/The safety event log cannot be read/)).toBeTruthy();
    expect(screen.queryByText("No safety events")).toBeNull();
  });

  it("names live accounts that could not be listed on the working-orders tab", async () => {
    fetchSpy.mockImplementation(async (path: string) => {
      if (path === "/api/exchange/credentials") throw new Error("vault locked");
      return { broker: "paper", rows: [] };
    });
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Working orders/ }));
    expect(await screen.findByText(/Live accounts could not be listed/)).toBeTruthy();
    expect(screen.getByText(/vault locked/)).toBeTruthy();
  });

  it("prints a very small price in plain decimals, never in exponent notation", async () => {
    installRoutes([
      CREDS_ROUTE,
      {
        match: (p) => p.startsWith("/api/broker/orders?"),
        reply: (p) =>
          p.includes("name=paper")
            ? {
                broker: "paper",
                rows: [
                  {
                    order_id: "o-3",
                    symbol: "PEPE",
                    side: "buy",
                    quantity: 1000000,
                    price: 0.00000012,
                    type: "limit",
                    status: "open",
                  },
                ],
              }
            : { broker: "alpaca:c2", rows: [] },
      },
    ]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Working orders/ }));
    const table = await screen.findByRole("table", { name: "Working orders" });
    await waitFor(() => expect(within(table).getByText("PEPE")).toBeTruthy());
    expect(within(table).getByText("0.00000012")).toBeTruthy();
    expect(within(table).queryByText(/e-/)).toBeNull();
  });
});

const PREVIEW_ROUTE: Route = {
  match: (p) => p.startsWith("/api/trading/kill-switch/preview"),
  reply: (p) => {
    if (p.includes(encodeURIComponent("alpaca:c2"))) {
      return {
        accounts: [
          {
            account: "alpaca:c2",
            paper: false,
            pending_orders: 2,
            positions: 3,
            will_close: 3,
            error: null,
          },
        ],
        positions_to_close: 3,
        bots_to_stop: 1,
        bots_error: null,
        as_of: AS_OF,
      };
    }
    return {
      accounts: [
        {
          account: "paper",
          paper: true,
          pending_orders: 0,
          positions: 2,
          will_close: 0,
          error: null,
        },
      ],
      positions_to_close: 0,
      bots_to_stop: 0,
      bots_error: null,
      as_of: AS_OF,
    };
  },
};

describe("ORDQ pane — kill switch preview", () => {
  it("counts the positions, bots and queued orders before KILL is accepted", async () => {
    installRoutes([CREDS_ROUTE, ORDERS_ROUTE, PREVIEW_ROUTE]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "alpaca:c2" }));
    const status = await screen.findByRole("status", { name: "Kill switch preview" });
    await waitFor(() => expect(status.textContent).toContain("Open positions are left as they are"));
    expect(status.textContent).toContain("1 enabled bot(s) will be stopped.");
    expect(status.textContent).toContain("2 queued order(s) will be rejected.");
    expect(status.textContent).toContain("alpaca:c2: 3 open position(s)");
    expect((screen.getByLabelText("Type KILL to confirm") as HTMLInputElement).disabled).toBe(false);
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Flatten live positions with market orders" }),
    );
    await waitFor(() => expect(status.textContent).toContain("3 open position(s) will be closed at market."));
    expect(status.querySelector("strong")?.textContent).toBe("3");
    const call = fetchSpy.mock.calls.find((c) => String(c[0]).startsWith("/api/trading/kill-switch/preview"));
    expect(call?.[0]).toBe("/api/trading/kill-switch/preview?accounts=alpaca%3Ac2");
  });

  it("keeps KILL locked and the run button disabled while the preview is still counting", async () => {
    installRoutes([
      CREDS_ROUTE,
      ORDERS_ROUTE,
      { match: (p) => p.startsWith("/api/trading/kill-switch/preview"), reply: () => new Promise(() => {}) },
    ]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "paper (paper)" }));
    expect(await screen.findByText(/Counting open positions and enabled bots/)).toBeTruthy();
    expect((screen.getByLabelText("Type KILL to confirm") as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type KILL to confirm"), { target: { value: "KILL" } });
    fireEvent.change(screen.getByLabelText("Label for paper"), { target: { value: "paper" } });
    expect(
      (screen.getByRole("button", { name: /Run kill switch on 1 account/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("says the counts are unknown when the preview fails, and still lets the switch run", async () => {
    installRoutes([
      CREDS_ROUTE,
      ORDERS_ROUTE,
      {
        match: (p) => p.startsWith("/api/trading/kill-switch/preview"),
        reply: () => {
          throw new Error("sidecar down");
        },
      },
    ]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "paper (paper)" }));
    expect(await screen.findByText(/Preview unavailable \(sidecar down\)/)).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByLabelText("Type KILL to confirm") as HTMLInputElement).disabled).toBe(false),
    );
    fireEvent.change(screen.getByLabelText("Type KILL to confirm"), { target: { value: "KILL" } });
    fireEvent.change(screen.getByLabelText("Label for paper"), { target: { value: "paper" } });
    expect(
      (screen.getByRole("button", { name: /Run kill switch on 1 account/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("reports paper positions as never flattened, not as closable", async () => {
    installRoutes([CREDS_ROUTE, ORDERS_ROUTE, PREVIEW_ROUTE]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "paper (paper)" }));
    const status = await screen.findByRole("status", { name: "Kill switch preview" });
    await waitFor(() =>
      expect(within(status).getByText("paper account, 2 position(s) never flattened", { exact: false })).toBeTruthy(),
    );
  });

  it("says the bot count is unknown, not zero, when the bot store cannot be read", async () => {
    const unreadable: Route = {
      match: (p) => p.startsWith("/api/trading/kill-switch/preview"),
      reply: () => ({
        accounts: [
          { account: "paper", paper: true, pending_orders: 0, positions: 0, will_close: 0, error: null },
        ],
        positions_to_close: 0,
        bots_to_stop: null,
        bots_error: "bot store locked",
        as_of: AS_OF,
      }),
    };
    installRoutes([CREDS_ROUTE, ORDERS_ROUTE, unreadable]);
    render(<ORDQPane code="ORDQ" />);
    fireEvent.click(screen.getByRole("tab", { name: /Kill switch/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "paper (paper)" }));
    const status = await screen.findByRole("status", { name: "Kill switch preview" });
    await waitFor(() =>
      expect(status.textContent).toContain("The enabled bots cannot be counted (bot store unreadable)."),
    );
    expect(status.textContent).not.toContain("0 enabled bot(s)");
    expect(status.textContent).toContain("Bot store unreadable: bot store locked");
  });
});
