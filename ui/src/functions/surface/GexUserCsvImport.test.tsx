/**
 * GEX user CSV import: nothing is requested before a file is chosen; a chosen file goes to
 * the GEX handler as user_csv_text; a valid ladder is drawn and badged USER CSV; a rejected
 * file names the bad lines; an oversized file is refused without a request.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ code: string; params: Record<string, unknown>; enabled: boolean }> =
  [];
const state: { current: { state: string; data?: unknown; error?: Error | null } } = {
  current: { state: "idle" },
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    calls.push({ code: args.code, params: args.params, enabled: args.enabled !== false });
    return {
      ...state.current,
      refetch: () => undefined,
      error: state.current.error ?? undefined,
    };
  },
}));

const chartProbe: { props?: Record<string, unknown> } = {};
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    BarChart: (props: Record<string, unknown>) => {
      chartProbe.props = props;
      return null;
    },
  };
});

import { GexUserCsvImport } from "./GexUserCsvImport";

beforeEach(() => {
  calls.length = 0;
  state.current = { state: "idle" };
  chartProbe.props = undefined;
});

function chooseFile(text: string, name = "ladder.csv") {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([text], name, { type: "text/csv" });
  fireEvent.change(input, { target: { files: [file] } });
}

describe("GexUserCsvImport", () => {
  it("requests nothing until a file is chosen", () => {
    render(<GexUserCsvImport testId="gex-csv" />);
    expect(calls.filter((c) => c.code === "GEX")).toHaveLength(0);
    expect(screen.queryByTestId("gex-csv-badge")).toBeNull();
  });

  it("sends the file text to GEX as user_csv_text", async () => {
    render(<GexUserCsvImport testId="gex-csv" />);
    await act(async () => {
      chooseFile("strike,gex\n100,10\n");
    });
    await waitFor(() => {
      const last = calls[calls.length - 1];
      expect(last?.code).toBe("GEX");
      expect(last?.enabled).toBe(true);
      expect(last?.params).toEqual({ user_csv_text: "strike,gex\n100,10\n" });
    });
  });

  it("draws a valid ladder as a bar chart badged USER CSV, never LIVE", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          rows: [
            { strike: 100, gex: 10, cumulative_gex: 10 },
            { strike: 110, gex: -4, cumulative_gex: 6 },
          ],
          summary: { net_gex: 6, n_strikes: 2 },
          errors: [],
          preview: [{ strike: 100, gex: 10, cumulative_gex: 10 }],
        },
      },
    };
    render(<GexUserCsvImport testId="gex-csv" />);
    await act(async () => {
      chooseFile("strike,gex\n100,10\n110,-4\n");
    });
    expect(await screen.findByTestId("gex-csv-badge")).toHaveTextContent(/USER CSV/);
    expect(screen.getByTestId("gex-csv-badge")).toHaveTextContent(/not market data/);
    expect(screen.queryByText(/LIVE/)).toBeNull();
    expect(chartProbe.props?.categories).toEqual(["100", "110"]);
    const series = chartProbe.props?.series as Array<{ values: Array<number | null> }>;
    expect(series[0]?.values).toEqual([10, -4]);
    expect(chartProbe.props?.source).toBe("USER CSV (imported, not market data)");
    expect(screen.getByText("6")).toBeInTheDocument();
  });

  it("states that gamma flip and walls are not derived from a strike file", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          rows: [{ strike: 100, gex: 1, cumulative_gex: 1 }],
          summary: { net_gex: 1, n_strikes: 1 },
          errors: [],
        },
      },
    };
    render(<GexUserCsvImport testId="gex-csv" />);
    await act(async () => {
      chooseFile("strike,gex\n100,1\n");
    });
    await screen.findByTestId("gex-csv-badge");
    const note = String(chartProbe.props?.note ?? "");
    expect(note).toMatch(/Gamma flip and walls need the option chain/);
  });

  it("names rejected lines by number and draws no chart when nothing validates", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "input_error",
          reason: "No strike in the file has a usable GEX value.",
          rows: [],
          errors: [{ line: 2, message: "gex is not a finite number: 'abc'." }],
        },
      },
    };
    render(<GexUserCsvImport testId="gex-csv" />);
    await act(async () => {
      chooseFile("strike,gex\n100,abc\n");
    });
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText(/No strike in the file has a usable GEX value/),
    ).toBeTruthy();
    expect(within(alert).getByText(/Line 2: gex is not a finite number/)).toBeTruthy();
    expect(chartProbe.props).toBeUndefined();
  });

  it("names the missing columns from the backend reason", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "input_error",
          reason: "Missing column(s): gex. The GEX ladder needs: strike, gex.",
          rows: [],
          errors: [{ line: 1, message: "Missing column(s): gex." }],
        },
      },
    };
    render(<GexUserCsvImport testId="gex-csv" />);
    await act(async () => {
      chooseFile("strike,volume\n100,5\n");
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      /Missing column\(s\): gex\. The GEX ladder needs: strike, gex\./,
    );
  });

  it("refuses an oversized file without requesting anything", async () => {
    render(<GexUserCsvImport testId="gex-csv" />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "huge.csv", { type: "text/csv" });
    Object.defineProperty(file, "size", { value: 3 * 1024 * 1024 });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/limit is 2 MB/);
    expect(calls.filter((c) => c.code === "GEX")).toHaveLength(0);
  });
});
