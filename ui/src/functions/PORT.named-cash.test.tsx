/**
 * Cash ledger of a named portfolio: balances per currency, recording a movement,
 * the browser-side checks that run before a request, and deleting a row.
 * The sidecar is faked in memory; nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  entries: [] as {
    id: number;
    date: string;
    currency: string;
    kind: string;
    amount: number;
    signed_amount: number;
    notes: string;
    created: number;
  }[],
  calls: [] as { method: string; path: string; body: Record<string, unknown> | null }[],
  confirm: true,
  failNext: null as string | null,
}));

function balances(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of api.entries) out[e.currency] = (out[e.currency] ?? 0) + e.signed_amount;
  return out;
}

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : null;
    api.calls.push({ method, path, body });
    if (api.failNext) {
      const message = api.failNext;
      api.failNext = null;
      throw new Error(message);
    }
    if (path.endsWith("/cash") && method === "GET")
      return { entries: api.entries, balances: balances() };
    if (path.endsWith("/cash") && method === "POST") {
      const sign = ["withdrawal", "fee"].includes(String(body?.kind)) ? -1 : 1;
      api.entries = [
        ...api.entries,
        {
          id: api.entries.length + 1,
          date: String(body?.date),
          currency: String(body?.currency),
          kind: String(body?.kind),
          amount: Number(body?.amount),
          signed_amount: sign * Number(body?.amount),
          notes: String(body?.notes ?? ""),
          created: 1,
        },
      ];
      return { entries: api.entries, balances: balances() };
    }
    if (method === "DELETE" && path.includes("/cash/")) {
      const id = Number(path.split("/").pop());
      api.entries = api.entries.filter((e) => e.id !== id);
      return { entries: api.entries, balances: balances() };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  },
  waitForSidecarReady: async () => "http://127.0.0.1:1",
  loadSidecarAuthToken: async () => null,
}));

vi.mock("@/lib/confirm", () => ({
  confirmAction: vi.fn(async () => api.confirm),
}));

import { NamedCashPanel } from "./PORT.named-cash";
import { cashInputProblem } from "./PORT.named-portfolios-model";

const TODAY = new Date().toISOString().slice(0, 10);

beforeEach(() => {
  api.entries = [];
  api.calls = [];
  api.confirm = true;
  api.failNext = null;
});

afterEach(() => {
  cleanup();
});

describe("cashInputProblem", () => {
  const base = {
    date: "2024-01-02",
    currency: "USD",
    kind: "deposit" as const,
    amount: 10,
    notes: "",
  };

  it("accepts a well-formed entry", () => {
    expect(cashInputProblem(base, TODAY)).toBeNull();
  });

  it("refuses a missing or future date, a bad currency, a non-positive amount and long notes", () => {
    expect(cashInputProblem({ ...base, date: "" }, TODAY)).toMatch(/YYYY-MM-DD/);
    expect(cashInputProblem({ ...base, date: "2999-01-01" }, TODAY)).toMatch(/future/);
    expect(cashInputProblem({ ...base, currency: "DOLLARS" }, TODAY)).toMatch(
      /three-letter/,
    );
    expect(cashInputProblem({ ...base, amount: 0 }, TODAY)).toMatch(/positive/);
    expect(cashInputProblem({ ...base, amount: Number.NaN }, TODAY)).toMatch(/positive/);
    expect(cashInputProblem({ ...base, notes: "x".repeat(281) }, TODAY)).toMatch(/280/);
  });
});

describe("NamedCashPanel", () => {
  it("says no cash is recorded and keeps total equity unknown when the ledger is empty", async () => {
    render(<NamedCashPanel portfolioId="p1" baseCcy="USD" />);
    expect(await screen.findByText(/No cash recorded/)).toBeTruthy();
    expect(screen.getByText("No cash entries yet.")).toBeTruthy();
  });

  it("shows the signed balance per currency and records a withdrawal as an outflow", async () => {
    api.entries = [
      {
        id: 1,
        date: "2024-01-02",
        currency: "USD",
        kind: "deposit",
        amount: 1000,
        signed_amount: 1000,
        notes: "",
        created: 1,
      },
    ];
    const onChanged = vi.fn();
    render(<NamedCashPanel portfolioId="p1" baseCcy="USD" onChanged={onChanged} />);
    expect(await screen.findByText("USD 1,000.00")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Cash kind"), {
      target: { value: "withdrawal" },
    });
    fireEvent.change(screen.getByLabelText("Cash date"), {
      target: { value: "2024-02-01" },
    });
    fireEvent.change(screen.getByLabelText("Cash amount"), { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Record cash" }));

    await waitFor(() => expect(screen.getByText("USD 750.00")).toBeTruthy());
    const post = api.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({
      date: "2024-02-01",
      currency: "USD",
      kind: "withdrawal",
      amount: 250,
      notes: "",
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("refuses an invalid entry before any request is sent", async () => {
    render(<NamedCashPanel portfolioId="p1" baseCcy="USD" />);
    await screen.findByText(/No cash recorded/);
    fireEvent.change(screen.getByLabelText("Cash amount"), { target: { value: "-4" } });
    fireEvent.click(screen.getByRole("button", { name: "Record cash" }));
    expect(await screen.findByText(/Amount must be a positive number/)).toBeTruthy();
    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("shows the server's refusal instead of a fake success", async () => {
    render(<NamedCashPanel portfolioId="p1" baseCcy="USD" />);
    await screen.findByText(/No cash recorded/);
    api.failNext = "portfolio not found";
    fireEvent.change(screen.getByLabelText("Cash amount"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Record cash" }));
    expect(await screen.findByText("portfolio not found")).toBeTruthy();
    expect(screen.queryByText(/Recorded deposit/)).toBeNull();
  });

  it("deletes a row only after confirmation", async () => {
    api.entries = [
      {
        id: 7,
        date: "2024-01-02",
        currency: "USD",
        kind: "fee",
        amount: 5,
        signed_amount: -5,
        notes: "wire",
        created: 1,
      },
    ];
    api.confirm = false;
    render(<NamedCashPanel portfolioId="p1" baseCcy="USD" />);
    const del = await screen.findByRole("button", { name: "Delete fee on 2024-01-02" });
    fireEvent.click(del);
    await waitFor(() => expect(api.calls.some((c) => c.method === "DELETE")).toBe(false));

    api.confirm = true;
    fireEvent.click(del);
    await waitFor(() => expect(api.calls.some((c) => c.method === "DELETE")).toBe(true));
    expect(await screen.findByText("No cash entries yet.")).toBeTruthy();
  });
});
