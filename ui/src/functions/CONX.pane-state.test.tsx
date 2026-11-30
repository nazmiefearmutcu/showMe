/**
 * CONX pane — the category filter is per-pane state. A category remembered from
 * an earlier catalogue that no longer exists falls back to "All categories", so
 * the select and the list never disagree.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CONXPane } from "./CONX";
import { PaneRestoreKeyContext, paneStateKey } from "@/lib/workspace";

const catalogRows = [
  {
    id: "crypto/coingecko",
    name: "coingecko",
    category: "crypto",
    origin: "data_sources",
    key_required: false,
    key_env: null,
    key_present: null,
    rate_limit: "1 req/s",
    supported_kinds: ["QUOTE"],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: true,
    endpoints: [
      {
        id: "simple_price",
        label: "Simple price",
        doc: "Spot price.",
        params: {},
        needs_key: false,
      },
    ],
    status: "not_observed",
  },
  {
    id: "macro/fred",
    name: "fred",
    category: "macro",
    origin: "data_sources",
    key_required: true,
    key_env: "FRED_API_KEY",
    key_present: false,
    rate_limit: null,
    supported_kinds: ["ECON_SERIES"],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: true,
    endpoints: [
      {
        id: "series_observations",
        label: "Series",
        doc: "Observations.",
        params: {},
        needs_key: true,
      },
    ],
    status: "no_key",
  },
];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    const action = String(args.params?.action ?? "");
    if (args.enabled === false || action !== "catalogue") {
      return { state: "idle", data: undefined, error: undefined, refetch: vi.fn() };
    }
    return {
      state: "ok",
      data: {
        data: {
          status: "ok",
          as_of: "2026-11-29T10:00:00+00:00",
          counts: {
            total: 2,
            ready: 0,
            no_key: 1,
            error: 0,
            not_observed: 1,
            keyless: 1,
            probe: 2,
          },
          rows: catalogRows,
          groups: [],
          import_errors: [],
        },
      },
      error: undefined,
      refetch: vi.fn(),
    };
  },
}));

const KEY = "r-aaaaaaaa11111111";

function renderPane() {
  return render(
    <PaneRestoreKeyContext.Provider value={KEY}>
      <CONXPane code="CONX" />
    </PaneRestoreKeyContext.Provider>,
  );
}

beforeEach(() => localStorage.clear());

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("CONX pane per-pane category state", () => {
  it("restores a saved category that is still offered", () => {
    localStorage.setItem(paneStateKey(KEY, "category"), JSON.stringify("macro"));
    renderPane();
    expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("macro");
    expect(screen.queryByLabelText("Test fred")).not.toBeNull();
    expect(screen.queryByLabelText("Test coingecko")).toBeNull();
  });

  it("falls back to all categories when the saved category no longer exists", () => {
    localStorage.setItem(paneStateKey(KEY, "category"), JSON.stringify("retired-category"));
    renderPane();
    expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("all");
    expect(screen.queryByLabelText("Test fred")).not.toBeNull();
    expect(screen.queryByLabelText("Test coingecko")).not.toBeNull();
  });
});
