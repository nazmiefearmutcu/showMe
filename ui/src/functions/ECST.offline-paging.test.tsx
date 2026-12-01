/**
 * ECST pane — observation table paging, full-table export and the offline last-good copy.
 *
 * Pins:
 *  - the observation table pages (25 rows a page) and says which page it shows;
 *  - Export CSV writes every observation, not only the visible page;
 *  - a failed request after a successful one shows the last good copy, labelled
 *    offline with its time and a retry, and the provenance line says "cached copy";
 *  - a failure with no earlier copy shows the honest error state, no banner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ECSTPane } from "./ECST";

const downloadCsvMock = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return { ...actual, downloadCsv: downloadCsvMock };
});

interface EnvelopeMock {
  data?: unknown;
  sources?: string[];
  warnings?: string[];
  elapsed_ms?: number;
  fetched_at?: string;
}

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: EnvelopeMock | undefined;
  error?: Error | null;
  refetch: ReturnType<typeof vi.fn>;
}

const mockFn: MockFnState = {
  state: "idle",
  data: undefined,
  error: null,
  refetch: vi.fn(),
};

function setMockFn(next: Partial<MockFnState>) {
  mockFn.state = next.state ?? "idle";
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: mockFn.refetch,
  }),
}));

/* jsdom has no ResizeObserver and no 2D context: the kit chart degrades to its frame. */
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
const originalGetContext = HTMLCanvasElement.prototype.getContext;

const FETCHED_LIVE = "2026-11-28T09:00:00.000Z";
const FETCHED_STORED = "2026-11-27T09:00:00.000Z";

/** Thirty consecutive monthly observations: two table pages (25 and 5 rows). */
function thirtyMonthsEnvelope(fetchedAt: string): EnvelopeMock {
  const rows = Array.from({ length: 30 }, (_, i) => {
    const year = 2024 + Math.floor(i / 12);
    const month = (i % 12) + 1;
    return {
      date: `${year}-${String(month).padStart(2, "0")}-01`,
      value: 100 + i,
      unit: "index",
      frequency: "monthly",
      source_mode: "fred",
    };
  });
  return {
    data: {
      series_id: "CPIAUCSL",
      series_name: "US CPI all urban consumers",
      unit: "index",
      frequency: "monthly",
      source_mode: "fred",
      rows,
      cards: [{ label: "Latest", value: 129 }],
      methodology: "test",
      field_dictionary: {},
    },
    sources: ["fred"],
    warnings: [],
    elapsed_ms: 5,
    fetched_at: fetchedAt,
  };
}

beforeEach(() => {
  downloadCsvMock.mockClear();
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as unknown as typeof originalGetContext;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  mockFn.refetch = vi.fn();
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  vi.unstubAllGlobals();
});

describe("ECST observation table paging", () => {
  it("pages the observations 25 to a page and moves to the next page", () => {
    setMockFn({ state: "ok", data: thirtyMonthsEnvelope(FETCHED_LIVE) });
    render(<ECSTPane code="ECST" />);
    const pager = screen.getByRole("navigation", { name: "Table pages" });
    expect(pager.textContent).toContain("Page 1 / 2");
    fireEvent.click(within(pager).getByRole("button", { name: "Next page" }));
    expect(screen.getByRole("navigation", { name: "Table pages" }).textContent).toContain(
      "Page 2 / 2",
    );
  });

  it("exports every observation, not only the visible page", () => {
    setMockFn({ state: "ok", data: thirtyMonthsEnvelope(FETCHED_LIVE) });
    render(<ECSTPane code="ECST" />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloadCsvMock).toHaveBeenCalledTimes(1);
    const [, header, rows] = downloadCsvMock.mock.calls[0] as unknown as [
      string,
      string[],
      unknown[][],
    ];
    expect(header.length).toBeGreaterThan(0);
    expect(rows).toHaveLength(30);
  });
});

describe("ECST offline last-good copy", () => {
  it("keeps the last good copy on a failed request, labelled offline with a retry", () => {
    setMockFn({ state: "ok", data: thirtyMonthsEnvelope(FETCHED_STORED) });
    const { rerender } = render(<ECSTPane code="ECST" />);
    expect(screen.queryByTestId("ecst-offline-banner")).toBeNull();

    setMockFn({ state: "error", data: undefined, error: new Error("FRED timed out") });
    rerender(<ECSTPane code="ECST" />);

    const banner = screen.getByTestId("ecst-offline-banner");
    expect(banner.textContent).toContain("Offline");
    expect(banner.textContent).toContain("last cached copy");
    expect(screen.getByTestId("ecst-chart")).toBeTruthy();
    expect(screen.queryByText("Series load failed")).toBeNull();

    const provenance = screen.getByTestId("ecst-provenance");
    expect(provenance.textContent).toContain("cached copy");
    expect(provenance.textContent).toContain("fetched 2026-11-27");
  });

  it("shows the live provenance line on a successful request", () => {
    setMockFn({ state: "ok", data: thirtyMonthsEnvelope(FETCHED_LIVE) });
    render(<ECSTPane code="ECST" />);
    expect(screen.queryByTestId("ecst-offline-banner")).toBeNull();
    const provenance = screen.getByTestId("ecst-provenance");
    expect(provenance.textContent).toContain("live");
    expect(provenance.textContent).toContain("Source: fred");
  });

  it("shows the error state with no banner when there is no earlier copy", () => {
    setMockFn({ state: "error", data: undefined, error: new Error("FRED timed out") });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByText("Series load failed")).toBeTruthy();
    expect(screen.queryByTestId("ecst-offline-banner")).toBeNull();
  });
});
