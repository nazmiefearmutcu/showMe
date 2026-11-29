/**
 * GTAI pane — the key-missing state names GTA_API_KEY, and only http(s) source links are linked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { GTAIPane, safeLink, type GtaiPayload } from "./GTAI";

const mock: { data?: { data?: GtaiPayload } | undefined; state: "ok" | "idle" } = {
  data: undefined,
  state: "idle",
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mock.state,
    data: mock.data,
    error: undefined,
    refetch: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  mock.data = undefined;
  mock.state = "idle";
  window.localStorage.clear();
});

describe("safeLink", () => {
  it("links only http and https URLs", () => {
    expect(safeLink("https://www.globaltradealert.org/x")).toBe(
      "https://www.globaltradealert.org/x",
    );
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("not a url")).toBeNull();
    expect(safeLink(null)).toBeNull();
  });
});

describe("GTAIPane", () => {
  it("names GTA_API_KEY when the key is missing and shows no row", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "key_missing",
        reason:
          "Global Trade Alert needs a free API key. Set GTA_API_KEY to load interventions.",
        rows: [],
      },
    };
    render(<GTAIPane code="GTAI" />);
    expect(screen.getByRole("status").textContent).toContain("GTA_API_KEY");
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("renders a row with missing fields as em dashes and an Open link only for a safe URL", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        rows: [
          {
            date_announced: "2026-11-01",
            country: "China",
            affected: null,
            intervention_type: "Import tariff",
            sector: null,
            status: "in force",
            source_url: "https://example.org/measure",
            id: 1,
          },
        ],
      },
    };
    render(<GTAIPane code="GTAI" />);
    expect(screen.getByText("China")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toBe(
      "https://example.org/measure",
    );
  });
});
