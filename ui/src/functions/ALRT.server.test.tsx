/**
 * ALRT sidecar copy: the evaluator badge reflects what the server reported,
 * and a save says whether the server armed the rule.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/quotes", () => ({
  fetchQuote: vi.fn(),
}));
vi.mock("@/lib/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/functions")>();
  return { ...actual, runFunction: vi.fn() };
});
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: vi.fn(() => false),
}));
vi.mock("@/lib/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/toast")>();
  return {
    ...actual,
    toast: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/market-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/market-data")>();
  return { ...actual, useLiveQuote: vi.fn() };
});
vi.mock("@/lib/alerts-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/alerts-server")>();
  return {
    ...actual,
    fetchServerAlerts: vi.fn(),
    removeServerAlert: vi.fn(async () => true),
    setServerAlertEnabled: vi.fn(async () => true),
    testFireServerAlert: vi.fn(async () => true),
  };
});

import { ALRTPane, describeSave, evaluatorBadge } from "./ALRT";
import { useLiveQuote } from "@/lib/market-data";
import { clearAlerts } from "@/lib/alerts";
import { fetchServerAlerts } from "@/lib/alerts-server";
import { runFunction } from "@/lib/functions";

const mockedUseLiveQuote = vi.mocked(useLiveQuote);
const mockedFetchServer = vi.mocked(fetchServerAlerts);
const mockedRun = vi.mocked(runFunction);

beforeEach(async () => {
  await clearAlerts();
  mockedUseLiveQuote.mockReset();
  mockedUseLiveQuote.mockReturnValue({ quote: null, loading: false, error: null } as never);
  mockedFetchServer.mockReset();
  mockedRun.mockReset();
});

describe("evaluatorBadge", () => {
  it("reports running only when the server said so", () => {
    expect(evaluatorBadge("running", null).label).toBe("Server evaluator running");
    expect(evaluatorBadge("running", null).tone).toBe("positive");
  });

  it("reports off with a note that alerts do not fire until it starts", () => {
    const badge = evaluatorBadge("not_running", null);
    expect(badge.label).toBe("Server evaluator off");
    expect(badge.tone).toBe("warn");
    expect(badge.note).toMatch(/will not fire until it starts/);
  });

  it("names the read failure instead of claiming a state", () => {
    const badge = evaluatorBadge(null, "sidecar timeout");
    expect(badge.label).toBe("Server status unavailable");
    expect(badge.note).toContain("sidecar timeout");
  });

  it("stays pending before the first read", () => {
    expect(evaluatorBadge(null, null).label).toBe("Server status pending");
  });
});

describe("describeSave", () => {
  it("says the rule is armed only when the server armed it and the evaluator runs", () => {
    const out = describeSave(
      { status: "armed", serverId: "s1", evaluatorStatus: "running" },
      "running",
    );
    expect(out.tone).toBe("positive");
    expect(out.text).toMatch(/Armed on the server/);
  });

  it("warns when the rule is stored but the evaluator is off", () => {
    const out = describeSave(
      { status: "armed", serverId: "s1", evaluatorStatus: "not_running" },
      "not_running",
    );
    expect(out.tone).toBe("warn");
    expect(out.text).toMatch(/will not fire until it starts/);
  });

  it("keeps unwritable rules honest about being pane-only", () => {
    const out = describeSave(
      {
        status: "client_only",
        reason: "this threshold cannot be written as a server condition",
      },
      "running",
    );
    expect(out.tone).toBe("warn");
    expect(out.text).toMatch(/Not armed on the server/);
  });

  it("names a refused sync as pane-only", () => {
    const out = describeSave({ status: "error", reason: "unknown symbol" }, "running");
    expect(out.text).toBe("Saved in this pane only: unknown symbol.");
  });
});

describe("ALRTPane server badge", () => {
  it("shows the running state read from the server list", async () => {
    mockedFetchServer.mockResolvedValue({
      evaluatorStatus: "running",
      evaluatorNote: null,
      rows: [],
    });
    render(<ALRTPane code="ALRT" symbol="" />);
    await waitFor(() => expect(screen.getByText("Server evaluator running")).toBeTruthy());
    expect(
      screen.getByText(/fire while showMe runs, even with this pane closed/),
    ).toBeTruthy();
  });

  it("shows off with the not-armed note when the evaluator is not running", async () => {
    mockedFetchServer.mockResolvedValue({
      evaluatorStatus: "not_running",
      evaluatorNote: null,
      rows: [],
    });
    render(<ALRTPane code="ALRT" symbol="" />);
    await waitFor(() => expect(screen.getByText("Server evaluator off")).toBeTruthy());
    expect(screen.getByTestId("alrt-server-note").textContent).toMatch(
      /will not fire until it starts/,
    );
  });

  it("does not claim a state when the server list cannot be read", async () => {
    mockedFetchServer.mockRejectedValue(new Error("sidecar offline"));
    render(<ALRTPane code="ALRT" symbol="" />);
    await waitFor(() => expect(screen.getByText("Server status unavailable")).toBeTruthy());
    expect(screen.queryByText("Server evaluator running")).toBeNull();
  });

  it("reports the save outcome after a rule is added", async () => {
    mockedFetchServer.mockResolvedValue({
      evaluatorStatus: "running",
      evaluatorNote: null,
      rows: [],
    });
    mockedRun.mockResolvedValue({
      data: { id: "srv-1", evaluator_status: "running", armed: true },
      status: "ok",
    } as never);
    render(<ALRTPane code="ALRT" symbol="AAPL" />);
    await waitFor(() => expect(screen.getByText("Server evaluator running")).toBeTruthy());
    const threshold = document.querySelector("input[type=number]") as HTMLInputElement;
    fireEvent.change(threshold, { target: { value: "200" } });
    fireEvent.submit(threshold.closest("form") as HTMLFormElement);
    await waitFor(() =>
      expect(screen.getByTestId("alrt-save-note").textContent).toMatch(
        /Armed on the server/,
      ),
    );
    // One add reaches the server even though the backfill effect also sees the new row.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const adds = mockedRun.mock.calls.filter(
      (c) =>
        (c[1] as { params?: { action?: string } } | undefined)?.params?.action === "add",
    );
    expect(adds).toHaveLength(1);
  });
});
