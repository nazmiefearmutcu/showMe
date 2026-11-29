/**
 * EQS pane — screener workflow: saved screens, criteria builder, local result
 * filter, paging, multi-select to watchlist, and CSV export with provenance.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";


// Daily closes come from the GP candle path; keep the screener tests off the
// network. Trend assertions live in ScreenerTrendCell.test.tsx.
vi.mock("@/lib/useDailyTrend", () => ({ useDailyTrends: () => ({}) }));

const runFunctionMock = vi.fn();
vi.mock("@/lib/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/functions")>();
  return {
    ...actual,
    runFunction: (...args: unknown[]) => runFunctionMock(...args),
  };
});
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/lib/watchlist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/watchlist")>();
  return {
    ...actual,
    addSymbol: vi.fn(async () => []),
    isWatched: vi.fn(() => false),
  };
});
vi.mock("@/design-system/grid-csv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/grid-csv")>();
  return { ...actual, downloadGridCsv: vi.fn(() => true) };
});

import * as watchlist from "@/lib/watchlist";
import * as gridCsv from "@/design-system/grid-csv";
import { EQSPane } from "./EQS";

function okResult() {
  return {
    code: "EQS",
    data: {
      rows: [
        {
          symbol: "AAPL",
          name: "Apple Inc.",
          sector: "Information Technology",
          pe: 31.2,
          marketCap: 3e12,
        },
        {
          symbol: "XOM",
          name: "Exxon Mobil",
          sector: "Energy",
          pe: 12.5,
          marketCap: 4.5e11,
        },
      ],
    },
    metadata: {
      matched: 2,
      scanned: 500,
      universe: "SP500",
      data_mode: "delayed_reference",
    },
    sources: ["yfinance"],
    elapsed_ms: 42,
  };
}

function runQuery() {
  fireEvent.click(screen.getByRole("button", { name: /^run$/i }));
}

beforeEach(() => {
  localStorage.clear();
  runFunctionMock.mockReset();
  runFunctionMock.mockResolvedValue(okResult());
  vi.mocked(watchlist.addSymbol).mockClear();
  vi.mocked(gridCsv.downloadGridCsv).mockClear();
});

afterEach(() => {
  cleanup();
});

describe("EQS pane — saved screens", () => {
  it("saves the current query, asks before replacing, and deletes", async () => {
    render(<EQSPane code="EQS" />);
    fireEvent.change(screen.getByLabelText("Screen name"), { target: { value: "Cheap" } });
    fireEvent.click(screen.getByRole("button", { name: "Save screen" }));
    expect(await screen.findByText('Saved "Cheap".')).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run Cheap" })).toBeInTheDocument();

    // Saving the same name again must ask first, not overwrite silently.
    fireEvent.change(screen.getByLabelText("Screen name"), { target: { value: "cheap" } });
    fireEvent.click(screen.getByRole("button", { name: "Save screen" }));
    expect(screen.getByText(/already exists\. Replace it\?/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(screen.getAllByRole("button", { name: /^Run cheap$/i })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /^Delete saved screen cheap$/i }));
    expect(screen.queryByRole("button", { name: /^Run cheap$/i })).toBeNull();
  });

  it("runs a saved screen and shows the change in matches since the previous run", async () => {
    const { unmount } = render(<EQSPane code="EQS" />);
    fireEvent.change(screen.getByLabelText("Screen name"), {
      target: { value: "Energy names" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save screen" }));
    await screen.findByText('Saved "Energy names".');
    unmount();

    // Second mount reads the persisted screen from storage.
    render(<EQSPane code="EQS" />);
    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      metadata: { matched: 2, scanned: 500, universe: "SP500" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Energy names" }));
    await screen.findByTestId("eqs-provenance-line");
    expect(await screen.findByText(/last 2 matched/)).toBeInTheDocument();

    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      metadata: { matched: 5, scanned: 500, universe: "SP500" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Energy names" }));
    expect(await screen.findByText(/\+3 since previous run/)).toBeInTheDocument();
  });
});

describe("EQS pane — failed saved-screen runs", () => {
  it("does not record a DSL error as a zero-match run", async () => {
    render(<EQSPane code="EQS" />);
    fireEvent.change(screen.getByLabelText("Screen name"), { target: { value: "Broken" } });
    fireEvent.click(screen.getByRole("button", { name: "Save screen" }));
    await screen.findByText('Saved "Broken".');

    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      data: { status: "dsl_parse_error", rows: [], error: "unexpected token" },
      metadata: { matched: 0, scanned: 0 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Broken" }));
    await screen.findByText("DSL parse error");
    expect(screen.getByText("not run yet")).toBeInTheDocument();
    expect(screen.queryByText(/last 0 matched/)).toBeNull();
  });
});

describe("EQS pane — criteria builder", () => {
  it("compiles a sector row to DSL and copies it into the query on request", () => {
    render(<EQSPane code="EQS" />);
    fireEvent.click(screen.getByRole("button", { name: "Add criterion" }));
    fireEvent.change(screen.getByLabelText("Criterion 1 field"), {
      target: { value: "sector" },
    });
    fireEvent.change(screen.getByLabelText("Criterion 1 value"), {
      target: { value: "Energy" },
    });

    expect(screen.getByTestId("eqs-generated-dsl")).toHaveTextContent('sector = "Energy"');
    fireEvent.click(screen.getByRole("button", { name: "Use in query" }));
    expect(screen.getByRole("textbox", { name: "EQS DSL query" })).toHaveValue(
      'sector = "Energy"',
    );
  });

  it("names the invalid row and refuses to produce DSL for it", () => {
    render(<EQSPane code="EQS" />);
    fireEvent.click(screen.getByRole("button", { name: "Add criterion" }));
    fireEvent.change(screen.getByLabelText("Criterion 1 field"), {
      target: { value: "pe" },
    });
    fireEvent.change(screen.getByLabelText("Criterion 1 value"), {
      target: { value: "cheap" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/"cheap" is not a number/);
    expect(screen.getByRole("button", { name: "Use in query" })).toBeDisabled();
  });
});

describe("EQS pane — results toolbar", () => {
  it("filters returned rows locally without a new query", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    fireEvent.change(screen.getByLabelText("Filter results"), {
      target: { value: "exxon" },
    });
    expect(screen.getByText("1 of 2 rows match")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Select AAPL" })).toBeNull();
    expect(runFunctionMock).toHaveBeenCalledTimes(1);
  });

  it("clears the filter on Escape", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    const box = screen.getByLabelText("Filter results");
    fireEvent.change(box, { target: { value: "exxon" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.getByRole("checkbox", { name: "Select AAPL" })).toBeInTheDocument();
  });

  it("shows the source and the time the result was received (no provider as-of is returned)", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    const line = await screen.findByTestId("eqs-provenance-line");
    expect(line).toHaveTextContent("Source YFINANCE");
    expect(line).toHaveTextContent(/received \d{2}:\d{2}:\d{2} UTC/);
    expect(line).not.toHaveTextContent(/as of/);
  });

  it("pages the result set with a total and bounds", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ symbol: `S${i}`, pe: i }));
    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      data: { rows: many },
      metadata: { matched: 30, scanned: 30 },
    });
    render(<EQSPane code="EQS" />);
    runQuery();
    const pager = await screen.findByTestId("eqs-pager");
    expect(pager).toHaveTextContent("1–25 of 30 · page 1 / 2");
    fireEvent.click(within(pager).getByRole("button", { name: "Next" }));
    expect(pager).toHaveTextContent("26–30 of 30 · page 2 / 2");
  });
});

describe("EQS pane — selection and export", () => {
  it("adds selected symbols to the watchlist, skipping ones already watched", async () => {
    vi.mocked(watchlist.isWatched).mockImplementation((s: string) => s === "XOM");
    try {
      render(<EQSPane code="EQS" />);
      runQuery();
      fireEvent.click(await screen.findByRole("checkbox", { name: "Select AAPL" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Select XOM" }));
      fireEvent.click(screen.getByRole("button", { name: "Add to watchlist" }));

      await waitFor(() => expect(watchlist.addSymbol).toHaveBeenCalledTimes(1));
      expect(vi.mocked(watchlist.addSymbol).mock.calls.map((c) => c[0])).toEqual(["AAPL"]);
      expect(
        await screen.findByText("Added 1 to watchlist, 1 already watched."),
      ).toBeInTheDocument();
    } finally {
      vi.mocked(watchlist.isWatched).mockImplementation(() => false);
    }
  });

  it("exports the visible rows as CSV with a provenance header", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));

    expect(gridCsv.downloadGridCsv).toHaveBeenCalledTimes(1);
    const [filename, csv] = vi.mocked(gridCsv.downloadGridCsv).mock.calls[0];
    expect(filename).toMatch(/^eqs-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(csv).toMatch(
      /^# showMe EQS export\n# Screen: sector = "Technology" AND marketCap > 50000000000\n/,
    );
    expect(csv).toContain("# Universe: SP500");
    expect(csv).toContain("# Data source: yfinance");
    expect(csv).toContain("AAPL");
  });
});

describe("EQS pane — universe pickers", () => {
  it("lists the region values the last scan reported and adds a region row to the DSL", async () => {
    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      metadata: {
        matched: 2,
        scanned: 500,
        facets: { country: ["France", "United States"], exchange: ["NYSE"], sector: [] },
      },
    });
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    const region = screen.getByLabelText("Region filter");
    expect(within(region).getByRole("option", { name: "France" })).toBeInTheDocument();
    fireEvent.change(region, { target: { value: "France" } });
    expect(screen.getByTestId("eqs-generated-dsl")).toHaveTextContent('country = "France"');
    expect(screen.getByLabelText("Criterion 1 field")).toHaveValue("country");
    fireEvent.change(screen.getByLabelText("Region filter"), { target: { value: "" } });
    expect(screen.queryByLabelText("Criterion 1 field")).toBeNull();
  });

  it("asks for a scan before listing regions and exchanges", () => {
    render(<EQSPane code="EQS" />);
    const region = screen.getByLabelText("Region filter");
    expect(within(region).getByRole("option", { name: "Any region" })).toBeInTheDocument();
    expect(screen.getAllByText("run a screen to list values")).toHaveLength(2);
  });

  it("keeps the sector picker on the fixed sector list", () => {
    render(<EQSPane code="EQS" />);
    fireEvent.change(screen.getByLabelText("Sector filter"), { target: { value: "Energy" } });
    expect(screen.getByTestId("eqs-generated-dsl")).toHaveTextContent('sector = "Energy"');
  });
});

describe("EQS pane — provider as-of and truncation", () => {
  it("shows the provider as-of and cache age next to the received time", async () => {
    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      metadata: {
        matched: 2,
        scanned: 500,
        as_of: "2026-11-29T14:02:11+00:00",
        as_of_newest: "2026-11-29T14:02:11+00:00",
        cache_age_s: 42,
        as_of_rows: 2,
      },
    });
    render(<EQSPane code="EQS" />);
    runQuery();
    const line = await screen.findByTestId("eqs-provenance-line");
    expect(line).toHaveTextContent(/received \d{2}:\d{2}:\d{2} UTC/);
    expect(line).toHaveTextContent("provider as of 14:02:11 UTC");
    expect(line).toHaveTextContent("cache age 42s");
  });

  it("says when the matched set is larger than the rows returned", async () => {
    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      metadata: { matched: 120, scanned: 500 },
    });
    render(<EQSPane code="EQS" />);
    runQuery();
    const note = await screen.findByTestId("eqs-truncation-note");
    expect(note).toHaveTextContent("Showing the first 2 of 120 matches");
  });

  it("does not show a truncation note when every match was returned", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    expect(screen.queryByTestId("eqs-truncation-note")).toBeNull();
  });

  it("shows no provider as-of for modeled template rows", async () => {
    runFunctionMock.mockResolvedValueOnce({
      ...okResult(),
      metadata: {
        matched: 2,
        scanned: 2,
        template: true,
        as_of: "2026-11-29T14:02:11+00:00",
        cache_age_s: 5,
      },
    });
    render(<EQSPane code="EQS" />);
    runQuery();
    const line = await screen.findByTestId("eqs-provenance-line");
    expect(line).not.toHaveTextContent("provider as of");
  });
});
