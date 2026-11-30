/**
 * Imported CSV surface: nothing is requested before a file is chosen; a chosen file is sent
 * to SURF custom_csv with its schema; a rejected file names the bad line; a valid file is
 * drawn and badged USER CSV, never LIVE.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ code: string; params: Record<string, unknown>; enabled: boolean }> =
  [];
const state: { current: { state: string; data?: unknown } } = {
  current: { state: "idle" },
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    calls.push({ code: args.code, params: args.params, enabled: args.enabled !== false });
    return { ...state.current, refetch: () => undefined, error: undefined };
  },
}));

const surfaceProbe: { props?: Record<string, unknown> } = {};
vi.mock("@/viz", () => ({
  SurfaceView: (props: Record<string, unknown>) => {
    surfaceProbe.props = props;
    return null;
  },
}));

import { CsvImportedSurface } from "./CsvImportedSurface";

const axes = { xLabel: "Strike", yLabel: "DTE", zLabel: "IV", unit: "%" };

beforeEach(() => {
  calls.length = 0;
  state.current = { state: "idle" };
  surfaceProbe.props = undefined;
});

function chooseFile(text: string, name = "chain.csv") {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([text], name, { type: "text/csv" });
  fireEvent.change(input, { target: { files: [file] } });
}

describe("CsvImportedSurface", () => {
  it("requests nothing until a file is chosen", () => {
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    expect(calls.filter((c) => c.code === "SURF")).toHaveLength(0);
    expect(screen.queryByTestId("ivol-csv-badge")).toBeNull();
  });

  it("sends the file text and the surface schema to SURF custom_csv", async () => {
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    await act(async () => {
      chooseFile("strike,dte,iv\n100,30,0.2\n");
    });
    await waitFor(() => {
      const last = calls[calls.length - 1];
      expect(last?.enabled).toBe(true);
      expect(last?.params).toEqual({
        surface: "custom_csv",
        csv_text: "strike,dte,iv\n100,30,0.2\n",
        schema: "ivol",
      });
    });
  });

  it("names the rejected line numbers and draws nothing", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "input_error",
          reason: "The CSV did not validate.",
          errors: [{ line: 2, message: "z is not a finite number: 'abc'." }],
        },
      },
    };
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    await act(async () => {
      chooseFile("strike,dte,iv\n100,30,abc\n");
    });
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/Line 2: z is not a finite number/)).toBeTruthy();
    expect(surfaceProbe.props).toBeUndefined();
  });

  it("draws a valid import badged USER CSV and states it is not market data", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface_grid: {
            x: [0, 1],
            y: [0],
            x_labels: ["100", "110"],
            y_labels: ["30"],
            z: [[0.2, null]],
          },
          lineage: { fetch_log: [{ source: "user_csv", ok: true, rows: 1 }] },
          errors: [],
        },
      },
    };
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    await act(async () => {
      chooseFile("strike,dte,iv\n100,30,0.2\n", "mine.csv");
    });
    const badge = await screen.findByTestId("ivol-csv-badge");
    expect(badge.textContent).toContain("USER CSV");
    expect(badge.textContent).toContain("not market data");
    expect(badge.textContent).toContain("mine.csv");
    expect(surfaceProbe.props?.source).toBe("USER CSV (imported, not market data)");
    expect(surfaceProbe.props?.asOf).toBeNull();
  });
});

describe("CsvImportedSurface preview", () => {
  it("lists the first 20 parsed rows with their line numbers, labelled with the file name", async () => {
    const preview = Array.from({ length: 20 }, (_, i) => ({
      line: i + 2,
      x: String(100 + i),
      y: "30",
      z: 0.2,
    }));
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface_grid: { x: [0], y: [0], x_labels: ["100"], y_labels: ["30"], z: [[0.2]] },
          lineage: { fetch_log: [{ source: "user_csv", ok: true, rows: 20 }] },
          errors: [],
          preview,
          rows_parsed: 25,
        },
      },
    };
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    await act(async () => {
      chooseFile("strike,dte,iv\n100,30,0.2\n", "chain.csv");
    });
    const block = await screen.findByTestId("ivol-csv-preview");
    expect(block.textContent).toContain("first 20 of 25 parsed row(s) of chain.csv");
    expect(within(block).getAllByRole("row")).toHaveLength(21);
    expect(within(block).getAllByRole("row")[1].textContent).toContain("2");
  });
  it("shows the metrics strip for the imported grid, counting gaps as excluded", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface_grid: {
            x: [0, 1],
            y: [0],
            x_labels: ["100", "110"],
            y_labels: ["30"],
            z: [[0.2, null]],
          },
          lineage: { fetch_log: [{ source: "user_csv", ok: true, rows: 1 }] },
          errors: [],
        },
      },
    };
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    await act(async () => {
      chooseFile("strike,dte,iv\n100,30,0.2\n");
    });
    const strip = await screen.findByTestId("surface-metrics-strip");
    expect(strip).toHaveTextContent("1 / 2");
    expect(strip).toHaveTextContent("1 GAP EXCLUDED");
  });
});

describe("CsvImportedSurface rejected-line count", () => {
  it("states the full number of rejected lines, not only the listed ones", async () => {
    state.current = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface_grid: {
            x: [0],
            y: [0],
            x_labels: ["100"],
            y_labels: ["30"],
            z: [[0.2]],
          },
          lineage: { fetch_log: [{ source: "user_csv", ok: true, rows: 1 }] },
          errors: [
            { line: 3, message: "z is not a finite number: 'abc'." },
            { line: 4, message: "z is not a finite number: 'abc'." },
          ],
          error_count: 75,
        },
      },
    };
    render(
      <CsvImportedSurface schema="ivol" axes={axes} title="Imported" testId="ivol-csv" />,
    );
    await act(async () => {
      chooseFile("strike,dte,iv\n100,30,0.2\n");
    });
    const summary = await screen.findByText(/line\(s\) not imported/);
    expect(summary.textContent).toContain("75 line(s) not imported");
    expect(summary.textContent).toContain("first 2 listed");
  });
});
