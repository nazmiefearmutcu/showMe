/**
 * OECD pane — behaviour and honesty tests.
 *
 * `useFunction` is mocked: each call is answered from a fixture chosen by its
 * params. The viz kit's chart is replaced by a stub that reports how many
 * series it was given. Storage is cleared before each test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { OECD } from "./OECD";

const h = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  respond: (
    _params: Record<string, unknown>,
  ): { state: string; data?: unknown; error?: unknown } => ({ state: "idle" }),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: null, refetch: () => {} };
    const params = args.params ?? {};
    h.calls.push(params);
    const r = h.respond(params);
    return { state: r.state, data: r.data, error: r.error ?? null, refetch: () => {} };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: {
      series: { id: string; points: { v: number | null }[] }[];
    }) =>
      createElement("div", {
        "data-testid": "oecd-chart",
        "data-count": String(props.series.length),
        "data-ids": props.series.map((s) => s.id).join(","),
      }),
  };
});

const FLOWS = [
  {
    id: "QNA",
    agency: "OECD.SDD.NAD",
    version: "1.1",
    name: "Quarterly national accounts",
  },
  { id: "PRICES_CPI", agency: "OECD.SDD.TPS", version: "4.0", name: "Consumer prices" },
];

const OBS = [
  { date: "2023-01-01", value: 100.5 },
  { date: "2023-04-01", value: null },
  { date: "2023-07-01", value: 101.2 },
];

function dataPayload(params: Record<string, unknown>) {
  const frequency = String(params.frequency ?? "Q");
  const countries = String(params.countries ?? "");
  const exact = String(params.key ?? "");
  const flow = String(params.dataflow ?? "QNA");
  if (!exact && countries === "") {
    return {
      data_state: "input_error",
      reason: `the SDMX key "${frequency}" matches 2 series`,
      next_actions: [
        "Fill more dimensions of the key so that one series remains, or pick a candidate key.",
      ],
      dataflow: flow,
      sdmx_key: frequency,
      candidates: [`${frequency}.USA`, `${frequency}.GBR`],
      series_count: 2,
      series: null,
      rows: [],
      cards: [],
    };
  }
  const sdmxKey =
    exact || [frequency, countries.split(",").join("+")].filter(Boolean).join(".");
  return {
    data_state: "ok",
    dataflow: flow,
    sdmx_key: sdmxKey,
    frequency: frequency === "A" ? "annual" : "quarterly",
    series: {
      title: `Quarterly national accounts (${flow}/${sdmxKey})`,
      unit: "US dollar",
      source: "OECD SDMX (sdmx.oecd.org)",
      observations: OBS,
    },
    rows: OBS,
    cards: [
      {
        key: "latest",
        label: "Latest",
        value: 101.2,
        unit: "US dollar",
        as_of: "2023-07-01",
      },
      { key: "change", label: "Change", value: null, as_of: null },
      { key: "yoy", label: "Change vs year earlier", value: null, pct: null, as_of: null },
    ],
    as_of: "2023-07-01",
    source: "OECD SDMX (sdmx.oecd.org)",
    source_mode: "live",
  };
}

function respond(params: Record<string, unknown>) {
  switch (params.mode) {
    case "search": {
      const q = String(params.query ?? "").toLowerCase();
      const results = FLOWS.filter((row) =>
        `${row.id} ${row.name}`.toLowerCase().includes(q),
      );
      return {
        state: "ok",
        data: {
          data: {
            data_state: results.length ? "ok" : "empty",
            results,
            reason: results.length ? null : `no OECD dataflow matched "${q}"`,
          },
        },
      };
    }
    case "data":
      return { state: "ok", data: { data: dataPayload(params) } };
    default:
      return { state: "idle" };
  }
}

const memo = new Map<string, unknown>();

beforeEach(() => {
  localStorage.clear();
  memo.clear();
  h.calls.length = 0;
  h.respond = (params) => {
    const key = JSON.stringify(params);
    if (!memo.has(key)) memo.set(key, respond(params));
    return memo.get(key) as { state: string; data?: unknown };
  };
});

afterEach(() => {
  cleanup();
});

function dataCalls() {
  return h.calls.filter((p) => p.mode === "data");
}

describe("OECD pane", () => {
  it("draws the observations, shows the SDMX key and the unit, and keeps the gap", async () => {
    render(<OECD code="OECD" />);
    await waitFor(() =>
      expect(screen.getByTestId("oecd-chart")).toHaveAttribute("data-count", "1"),
    );
    expect(screen.getByText("Q.USA", { selector: "code" })).toBeInTheDocument();
    expect(screen.getByText("(US dollar)")).toBeInTheDocument();

    const table = screen.getByRole("table", { name: "OECD observations, newest first" });
    const gapRow = within(table).getByText("2023-04-01").closest("tr") as HTMLElement;
    expect(within(gapRow).getAllByRole("cell")[1]).toHaveTextContent("—");
    expect(screen.getByText("OECD SDMX (sdmx.oecd.org)")).toBeInTheDocument();
  });

  it("changing the frequency rebuilds the SDMX key", async () => {
    render(<OECD code="OECD" />);
    await waitFor(() => expect(screen.getByTestId("oecd-chart")).toBeInTheDocument());
    fireEvent.click(
      within(screen.getByRole("group", { name: "Frequency" })).getByRole("button", {
        name: "Annual",
      }),
    );
    await waitFor(() => expect(dataCalls().some((p) => p.frequency === "A")).toBe(true));
    expect(await screen.findByText("A.USA", { selector: "code" })).toBeInTheDocument();
  });

  it("with no country and an ambiguous key, lists candidate keys and draws only the one chosen", async () => {
    render(<OECD code="OECD" />);
    fireEvent.change(screen.getByLabelText("OECD countries"), { target: { value: "" } });
    expect(await screen.findByText(/matches 2 series/)).toBeInTheDocument();
    expect(screen.queryByTestId("oecd-chart")).toBeNull();

    const candidates = screen.getByRole("list", { name: "Candidate SDMX keys" });
    expect(
      within(candidates).getByRole("button", { name: "Use key Q.GBR" }),
    ).toBeInTheDocument();
    fireEvent.click(within(candidates).getByRole("button", { name: "Use key Q.GBR" }));

    await waitFor(() => expect(dataCalls().some((p) => p.key === "Q.GBR")).toBe(true));
    expect(await screen.findByText("Q.GBR", { selector: "code" })).toBeInTheDocument();
    expect(screen.getByTestId("oecd-chart")).toHaveAttribute("data-count", "1");
  });

  it("searches the dataset catalogue and picks a dataset", async () => {
    render(<OECD code="OECD" />);
    fireEvent.change(screen.getByLabelText("Search OECD datasets"), {
      target: { value: "prices" },
    });
    const list = await screen.findByRole("list", { name: "OECD datasets" });
    await waitFor(() =>
      expect(within(list).queryByRole("button", { name: "Use dataset QNA" })).toBeNull(),
    );
    fireEvent.click(within(list).getByRole("button", { name: "Use dataset PRICES_CPI" }));
    await waitFor(() =>
      expect(dataCalls().some((p) => p.dataflow === "PRICES_CPI")).toBe(true),
    );
    expect(screen.getByLabelText("OECD dataset id")).toHaveValue("PRICES_CPI");
  });

  it("refuses other-dimension text that SDMX cannot use and sends no request for it", async () => {
    render(<OECD code="OECD" />);
    fireEvent.change(screen.getByLabelText("Other SDMX key dimensions"), {
      target: { value: "bad key!" },
    });
    expect(
      await screen.findByText(/Use letters, digits, dots, plus, minus or wildcards/),
    ).toBeInTheDocument();
    expect(dataCalls().some((p) => String(p.rest).includes("bad"))).toBe(false);
  });

  it("refuses a backwards year range", async () => {
    render(<OECD code="OECD" />);
    fireEvent.change(screen.getByLabelText("From year"), { target: { value: "2024" } });
    fireEvent.change(screen.getByLabelText("To year"), { target: { value: "2020" } });
    expect(
      await screen.findByText("The first year is after the last year."),
    ).toBeInTheDocument();
    expect(dataCalls().some((p) => p.start_year === "2024" && p.end_year === "2020")).toBe(
      false,
    );
  });
});
