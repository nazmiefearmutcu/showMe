/**
 * CRVF dated-view note names the publisher whose observation dates the rows carry:
 * FRED for US, the official publisher (ECB, MoF, Bank of Canada) for EA, JP and CA.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CRVFPane } from "./CRVF";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number; warnings?: string[] };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error ?? null,
    refetch: vi.fn(),
  }),
}));

beforeEach(() => {
  mockFn.state = "idle";
  mockFn.data = undefined;
});

afterEach(() => {
  cleanup();
});

function datedPayload(sourceMode: string, sourceLabel: string, country: string) {
  mockFn.state = "ok";
  mockFn.data = {
    data: {
      rows: [
        {
          country,
          tenor: "10Y",
          tenor_years: 10,
          yield: 2.7,
          as_of: "2026-06-10",
        },
      ],
      curve: [
        {
          country,
          tenor: "10Y",
          tenor_years: 10,
          yield: 2.7,
          as_of: "2026-06-10",
        },
      ],
      summary: {
        country,
        tenors: 1,
        source_mode: sourceMode,
        source_label: sourceLabel,
        as_of: "2026-06-10",
        snapshot_anchor: "2026-06-10",
      },
      date_range: {
        applied: true,
        anchor_date: "2026-06-10",
        comparison_date: null,
        warnings: [],
      },
      curves: [],
      compare_status: [],
    },
    sources: [sourceMode === "fred" ? "fred" : "ecb_aaa"],
    warnings: [],
  };
}

describe("CRVF dated view note names its own publisher", () => {
  it("names the ECB observation date for a dated euro-area view, never FRED", () => {
    datedPayload(
      "sovereign_official",
      "Euro area AAA (ECB): ECB AAA government spot curve (Svensson)",
      "EA",
    );
    render(<CRVFPane code="CRVF" symbol="EA10Y" />);
    const note = screen.getByTestId("crvf-date-note");
    expect(note.textContent).toContain(
      "ECB AAA government spot curve (Svensson) observation date",
    );
    expect(note.textContent).not.toContain("FRED");
  });

  it("keeps the FRED wording for a dated US view", () => {
    datedPayload("fred", "FRED DGS* Treasury curve", "US");
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    const note = screen.getByTestId("crvf-date-note");
    expect(note.textContent).toContain("FRED observation date");
  });
});
