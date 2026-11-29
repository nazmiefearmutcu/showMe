/**
 * AKSH pane — render contract and honesty tests.
 *
 * useFunction is mocked: the catalogue query (empty endpoint) and the endpoint query are
 * told apart by their params. Pinned here: the catalogue drives the list, parameters follow
 * the chosen endpoint, a run sends the entered values, provider and input states carry their
 * reasons with no invented rows, gaps are dashes, the request can be copied as Python, and
 * there is no manual refresh control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AKSHPane } from "./AKSH";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data: unknown };
  error?: Error | null;
}

const mock: { catalogue: MockState; main: MockState } = {
  catalogue: { state: "idle" },
  main: { state: "idle" },
};
const calls: Record<string, unknown>[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    calls.push(args.params ?? {});
    const which = args.params && args.params.endpoint === "" ? "catalogue" : "main";
    const m = mock[which];
    return { state: m.state, data: m.data, error: m.error ?? null, refetch: vi.fn() };
  },
}));

const CATALOGUE = [
  {
    id: "em_kline_daily",
    provider: "Eastmoney",
    title: "Daily K-line",
    description: "Daily bars for one market code.",
    columns: [
      { key: "date", label: "Date" },
      { key: "close", label: "Close" },
    ],
    params: [
      {
        name: "secid",
        label: "Market code",
        kind: "text",
        default: "1.000001",
        help: "",
        required: true,
      },
      {
        name: "start",
        label: "Start",
        kind: "date",
        default: "2026-01-01",
        help: "YYYY-MM-DD",
        required: false,
      },
    ],
    ttl_s: 900,
  },
  {
    id: "sina_quote_us",
    provider: "Sina",
    title: "US stock quote line",
    description: "Quote line for a US stock.",
    columns: [{ key: "price", label: "Last" }],
    params: [
      {
        name: "symbol",
        label: "Symbol",
        kind: "text",
        default: "gb_aapl",
        help: "",
        required: true,
      },
    ],
    ttl_s: 30,
  },
];

const OK_ANSWER = {
  status: "ok",
  reason: null,
  source: "Eastmoney and Sina public endpoints (keyless)",
  as_of: "2026-11-27",
  fetched_at: "2026-11-29T10:00:00+00:00",
  endpoint: {
    id: "em_kline_daily",
    provider: "Eastmoney",
    title: "Daily K-line",
    description: "",
  },
  columns: [
    { key: "date", label: "Date" },
    { key: "close", label: "Close" },
  ],
  rows: [
    { date: "2026-11-26", close: 3476.88 },
    { date: "2026-11-27", close: null },
  ],
  row_count: 2,
  request: {
    method: "GET",
    url: "https://push2his.eastmoney.com/api/qt/stock/kline/get",
    params: { secid: "1.000001", klt: 101 },
    headers: { Referer: "https://finance.sina.com.cn" },
  },
  catalogue: [],
};

function setCatalogue(data: unknown) {
  mock.catalogue = { state: "ok", data: { data } };
}

function setMain(state: MockState["state"], data?: unknown, error: Error | null = null) {
  mock.main = { state, data: data === undefined ? undefined : { data }, error };
}

function lastEndpointCall(): Record<string, unknown> | undefined {
  return [...calls].reverse().find((c) => c.endpoint !== "");
}

beforeEach(() => {
  mock.catalogue = { state: "idle" };
  mock.main = { state: "idle" };
  calls.length = 0;
  setCatalogue({ catalogue: CATALOGUE });
  setMain("ok", OK_ANSWER);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AKSH pane — catalogue and parameters", () => {
  it("lists the catalogue grouped by provider", () => {
    render(<AKSHPane code="AKSH" />);
    expect(screen.getByRole("button", { name: "Daily K-line" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "US stock quote line" })).toBeTruthy();
    expect(screen.getAllByText("Eastmoney").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Sina").length).toBeGreaterThan(0);
  });

  it("filters the endpoint list by title, id or provider", () => {
    render(<AKSHPane code="AKSH" />);
    fireEvent.change(screen.getByRole("textbox", { name: "Filter endpoints" }), {
      target: { value: "sina" },
    });
    expect(screen.queryByRole("button", { name: "Daily K-line" })).toBeNull();
    expect(screen.getByRole("button", { name: "US stock quote line" })).toBeTruthy();
  });

  it("shows the parameter inputs of the chosen endpoint", () => {
    render(<AKSHPane code="AKSH" />);
    expect(screen.getByLabelText("Market code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "US stock quote line" }));
    expect(screen.getByLabelText("Symbol")).toBeTruthy();
    expect(screen.queryByLabelText("Market code")).toBeNull();
  });

  it("runs the query with the values entered in the form", () => {
    render(<AKSHPane code="AKSH" />);
    fireEvent.change(screen.getByLabelText("Market code"), {
      target: { value: "116.00700" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run query" }));
    expect(lastEndpointCall()).toMatchObject({
      endpoint: "em_kline_daily",
      secid: "116.00700",
    });
  });

  it("keeps form values per endpoint when switching", () => {
    render(<AKSHPane code="AKSH" />);
    fireEvent.change(screen.getByLabelText("Market code"), {
      target: { value: "105.AAPL" },
    });
    fireEvent.click(screen.getByRole("button", { name: "US stock quote line" }));
    fireEvent.click(screen.getByRole("button", { name: "Daily K-line" }));
    expect((screen.getByLabelText("Market code") as HTMLInputElement).value).toBe(
      "105.AAPL",
    );
  });
});

describe("AKSH pane — answers and states", () => {
  it("renders rows in the endpoint's columns and shows a missing value as a dash", () => {
    render(<AKSHPane code="AKSH" />);
    expect(screen.getByText("3,476.88")).toBeTruthy();
    expect(screen.getByLabelText("Endpoint answer")).toBeTruthy();
    const row = screen
      .getAllByText("2026-11-27")
      .map((el) => el.closest("tr"))
      .find((tr) => tr !== null);
    expect(row?.textContent).toContain("—");
  });

  it("shows a provider failure with its reason and no rows", () => {
    setMain("ok", {
      status: "provider_unavailable",
      reason: "Eastmoney did not answer (HTTP 503).",
      rows: [],
      endpoint: null,
      columns: [],
    });
    render(<AKSHPane code="AKSH" />);
    expect(screen.getByText("Provider unavailable")).toBeTruthy();
    expect(screen.getByText("Eastmoney did not answer (HTTP 503).")).toBeTruthy();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("shows a rejected parameter with the reason", () => {
    setMain("ok", {
      status: "input_error",
      reason: "Start must be YYYY-MM-DD, got '2026-1-1'.",
      rows: [],
      columns: [],
    });
    render(<AKSHPane code="AKSH" />);
    expect(screen.getByText("Check the input")).toBeTruthy();
    expect(screen.getByText("Start must be YYYY-MM-DD, got '2026-1-1'.")).toBeTruthy();
  });

  it("states an empty answer as no rows, not as zero", () => {
    setMain("ok", {
      status: "no_data",
      reason: "Provider message: 报表配置不存在",
      rows: [],
      columns: [],
    });
    render(<AKSHPane code="AKSH" />);
    expect(screen.getByText("No rows")).toBeTruthy();
  });

  it("shows the request that was sent", () => {
    render(<AKSHPane code="AKSH" />);
    expect(
      screen.getByText(/https:\/\/push2his\.eastmoney\.com\/api\/qt\/stock\/kline\/get/),
    ).toBeTruthy();
  });

  it("copies the same request as a Python snippet", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(<AKSHPane code="AKSH" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy as Python" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
    const snippet = String(writeText.mock.calls[0]?.[0]);
    expect(snippet).toContain("import httpx");
    expect(snippet).toContain("https://push2his.eastmoney.com/api/qt/stock/kline/get");
    expect(snippet).toContain('"secid": "1.000001"');
  });

  it("shows no manual refresh control", () => {
    render(<AKSHPane code="AKSH" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});
