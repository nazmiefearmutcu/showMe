import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

const liveState = vi.hoisted(() => ({
  current: {
    state: "idle" as "idle" | "loading" | "ok" | "error" | "refreshing",
    data: undefined as unknown,
    error: undefined as Error | undefined,
  },
  calls: [] as Array<{ code: string; symbol?: string; enabled?: boolean }>,
  refetched: [] as string[],
}));
const fetchQuoteMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; symbol?: string; enabled?: boolean }) => {
    liveState.calls.push(args);
    return {
      state: liveState.current.state,
      data: liveState.current.data,
      error: liveState.current.error,
      refetch: () => {
        liveState.refetched.push(args.code);
      },
    };
  },
}));

vi.mock("@/lib/quotes", () => ({ fetchQuote: fetchQuoteMock }));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    TimeSeriesChart: (props: {
      series: Array<{ points: unknown[] }>;
      source?: string | null;
    }) => (
      <div
        data-testid="ts-stub"
        data-points={props.series[0]?.points.length ?? 0}
        data-source={props.source ?? ""}
      />
    ),
  };
});

import { BlockView, formatNumber, liveSnapshot, sourceLabel } from "./BlockView";
import { createDocument, insertBlock, makeBlock, sequentialIds, type Block } from "./model";

const ids = sequentialIds("v");

function block(
  type: Parameters<typeof makeBlock>[0],
  extra: Record<string, unknown> = {},
): Block {
  return { ...makeBlock(type, ids), ...extra } as Block;
}

function renderBlock(b: Block, onSnapshot = vi.fn()) {
  return { onSnapshot, ...render(<BlockView block={b} onSnapshot={onSnapshot} />) };
}

describe("liveSnapshot turns a function call into a stamped snapshot", () => {
  it("marks an unbound block as unbound and does not claim a source", () => {
    const snap = liveSnapshot({ source: "", bound: false, state: "idle" });
    expect(snap.status).toBe("unbound");
    expect(snap.asOf).toBeNull();
  });

  it("is loading before the first answer", () => {
    expect(liveSnapshot({ source: "DES", bound: true, state: "loading" }).status).toBe(
      "loading",
    );
  });

  it("reports an error with the error message and no rows", () => {
    const snap = liveSnapshot({
      source: "DES",
      bound: true,
      state: "error",
      error: new Error("Provider down"),
    });
    expect(snap).toMatchObject({ status: "error", reason: "Provider down", source: "DES" });
    expect(snap.rows).toBeUndefined();
  });

  it("keeps the as-of stamp the function returned", () => {
    const snap = liveSnapshot({
      source: "ECO",
      bound: true,
      state: "ok",
      data: { data: { rows: [{ a: 1 }] }, fetched_at: "2026-11-29T09:00:00Z" },
    });
    expect(snap.status).toBe("ok");
    expect(snap.asOf).toBe("2026-11-29T09:00:00Z");
    expect(snap.rows).toEqual([{ a: 1 }]);
  });

  it("says the source returned no rows instead of showing zeros", () => {
    const snap = liveSnapshot({
      source: "ECO",
      bound: true,
      state: "ok",
      data: { data: { rows: [] } },
    });
    expect(snap.status).toBe("empty");
    expect(snap.reason).toMatch(/no rows/);
  });

  it("names a field the result does not carry", () => {
    const snap = liveSnapshot({
      source: "HP",
      bound: true,
      state: "ok",
      data: { rows: [{ date: "2026-01-01", close: 1 }] },
      field: "vwap",
      wantSeries: true,
    });
    expect(snap.status).toBe("empty");
    expect(snap.reason).toContain("vwap");
  });

  it("builds points for a chart field", () => {
    const snap = liveSnapshot({
      source: "HP",
      bound: true,
      state: "ok",
      data: {
        rows: [
          { date: "2026-01-01", close: 1 },
          { date: "2026-01-02", close: null },
        ],
      },
      field: "close",
      wantSeries: true,
    });
    expect(snap.status).toBe("ok");
    expect(snap.points?.map((p) => p.v)).toEqual([1, null]);
    expect(snap.values).toEqual([1, null]);
  });

  it("formats the source label as code and symbol", () => {
    expect(sourceLabel("DES", "AAPL")).toBe("DES · AAPL");
    expect(sourceLabel("ECO", "")).toBe("ECO");
    expect(sourceLabel("", "AAPL")).toBe("");
  });
});

describe("static blocks render their content", () => {
  afterEach(() => cleanup());

  it("renders a heading at its level", () => {
    renderBlock(block("heading", { level: 1, text: "Top" }));
    expect(screen.getByRole("heading", { level: 1, name: "Top" })).toBeTruthy();
  });

  it("renders markdown with a safe link and no script", () => {
    const { container } = renderBlock(
      block("text", {
        markdown: "Read [the filing](https://sec.example/a) and [bad](javascript:alert(1))",
      }),
    );
    const link = screen.getByRole("link", { name: "the filing" });
    expect(link.getAttribute("href")).toBe("https://sec.example/a");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
    expect(container.querySelector("script")).toBeNull();
  });

  it("labels a typed stat as entered by the author", () => {
    renderBlock(block("stat", { label: "Target", value: "180", unit: "USD" }));
    expect(screen.getByText("Entered by the author, not from a data source.")).toBeTruthy();
    expect(screen.getByText("180")).toBeTruthy();
  });

  it("shows a refused image as a note instead of an image", () => {
    const { container } = renderBlock(block("image", { src: "", alt: "" }));
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(/Image block: set an https address/)).toBeTruthy();
  });

  it("renders a page break as a separator", () => {
    renderBlock(block("pagebreak"));
    expect(screen.getByRole("separator", { name: "Page break" })).toBeTruthy();
  });

  it("renders an ordered list", () => {
    const { container } = renderBlock(
      block("list", { ordered: true, items: ["one", "two"] }),
    );
    expect(container.querySelector("ol")?.querySelectorAll("li")).toHaveLength(2);
  });
});

describe("live data blocks", () => {
  beforeEach(() => {
    liveState.calls.length = 0;
    liveState.current = { state: "idle", data: undefined, error: undefined };
    fetchQuoteMock.mockReset();
  });
  afterEach(() => cleanup());

  it("does not fetch a table with no function code", () => {
    const onSnapshot = vi.fn();
    renderBlock(block("table", { code: "", symbol: "" }), onSnapshot);
    expect(liveState.calls.at(-1)).toMatchObject({ enabled: false });
    expect(screen.getByText(/Choose a function code/)).toBeTruthy();
    expect(onSnapshot).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: "unbound" }),
    );
  });

  it("fills a bound table from the result and reports its snapshot", () => {
    liveState.current = {
      state: "ok",
      data: {
        data: { rows: [{ name: "Apple", employees: 150000 }] },
        fetched_at: "2026-11-29T09:00:00Z",
      },
      error: undefined,
    };
    const onSnapshot = vi.fn();
    renderBlock(
      block("table", { code: "DES", symbol: "AAPL", title: "Profile" }),
      onSnapshot,
    );
    expect(liveState.calls.at(-1)).toMatchObject({
      code: "DES",
      symbol: "AAPL",
      enabled: true,
    });
    expect(screen.getByText("Apple")).toBeTruthy();
    expect(screen.getByText("Source: DES · AAPL")).toBeTruthy();
    expect(screen.getByText(/As of 2026-11-29 09:00 UTC/)).toBeTruthy();
    expect(onSnapshot).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ status: "ok", source: "DES · AAPL" }),
    );
  });

  it("shows the source's own reason when a table's source fails", () => {
    liveState.current = {
      state: "error",
      data: undefined,
      error: new Error("Provider unavailable. Reconnecting automatically."),
    };
    renderBlock(block("table", { code: "FA", symbol: "MSFT" }));
    expect(screen.getByText(/Unavailable: Provider unavailable/)).toBeTruthy();
  });

  it("draws a chart from the result with its source passed through", () => {
    liveState.current = {
      state: "ok",
      data: {
        rows: [
          { date: "2026-01-01", close: 1 },
          { date: "2026-01-02", close: 2 },
        ],
        fetched_at: "2026-01-03",
      },
      error: undefined,
    };
    renderBlock(
      block("chart", { code: "HP", symbol: "MSFT", field: "close", title: "Price" }),
    );
    const stub = screen.getByTestId("ts-stub");
    expect(stub.getAttribute("data-points")).toBe("2");
    expect(stub.getAttribute("data-source")).toBe("HP · MSFT");
  });

  it("explains a chart whose result has no date column instead of drawing it", () => {
    liveState.current = {
      state: "ok",
      data: { rows: [{ name: "x", value: 2 }] },
      error: undefined,
    };
    renderBlock(block("chart", { code: "XX", symbol: "", field: "" }));
    expect(screen.getByText(/No date or time column/)).toBeTruthy();
  });

  it("refuses to show a market price when the quote endpoint fails", async () => {
    fetchQuoteMock.mockRejectedValue(new Error("quote unavailable for ZZZ"));
    const onSnapshot = vi.fn();
    renderBlock(block("market", { symbol: "ZZZ", label: "Zed" }), onSnapshot);
    await waitFor(() =>
      expect(screen.getByText(/Unavailable: quote unavailable for ZZZ/)).toBeTruthy(),
    );
    expect(onSnapshot).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ status: "error" }),
    );
    expect(screen.queryByLabelText("ZZZ last price")).toBeNull();
  });

  it("shows a live price with its change and quote source", async () => {
    fetchQuoteMock.mockResolvedValue({
      symbol: "BTCUSDT",
      asset_class: "CRYPTO",
      last: 64210.5,
      price: 64210.5,
      previous_close: 63000,
      change_pct: 1.2,
      volume: null,
      bid: null,
      ask: null,
      source: "binance",
      provider_symbol: "BTCUSDT",
      currency: "USDT",
      fetched_at: "2026-11-29T09:00:00Z",
    });
    const onSnapshot = vi.fn();
    await act(async () => {
      renderBlock(block("market", { symbol: "BTCUSDT", label: "" }), onSnapshot);
    });
    await waitFor(() =>
      expect(screen.getByLabelText("BTCUSDT last price").textContent).toBe("64,210.5"),
    );
    expect(screen.getByText("+1.20%")).toBeTruthy();
    expect(onSnapshot).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        status: "ok",
        value: "64,210.5",
        asOf: "2026-11-29T09:00:00Z",
      }),
    );
  });

  it("does not poll a market block without a symbol", () => {
    renderBlock(block("market", { symbol: "" }));
    expect(fetchQuoteMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Set a symbol in the properties panel/)).toBeTruthy();
  });

  it("reports a missing fundamental field instead of filling it", () => {
    liveState.current = {
      state: "ok",
      data: { data: { pe: 22 }, fetched_at: "2026-11-29" },
      error: undefined,
    };
    renderBlock(block("fundamental", { symbol: "AAPL", field: "pb", label: "P/B" }));
    expect(
      screen.getByText(/did not return "pb" for AAPL; nothing is filled in/),
    ).toBeTruthy();
  });

  it("shows a fundamental value with the FA source and as-of", () => {
    liveState.current = {
      state: "ok",
      data: { data: { pb: 4.25 }, fetched_at: "2026-11-29" },
      error: undefined,
    };
    renderBlock(block("fundamental", { symbol: "AAPL", field: "pb", label: "P/B" }));
    expect(screen.getByText("4.25")).toBeTruthy();
    expect(screen.getByText("Source: FA · AAPL")).toBeTruthy();
    expect(screen.getByText(/As of 2026-11-29 00:00 UTC/)).toBeTruthy();
  });

  it("reads P/B from DES key statistics when the block names DES", () => {
    liveState.current = {
      state: "ok",
      data: {
        data: {
          key_stats: {
            as_of: "2026-11-29",
            groups: [
              {
                id: "valuation",
                label: "Valuation",
                items: [{ key: "priceToBook", label: "Price / book", value: 4.25, unit: "x" }],
              },
            ],
          },
        },
      },
      error: undefined,
    };
    renderBlock(
      block("fundamental", { symbol: "AAPL", field: "priceToBook", label: "P/B", source: "DES" }),
    );
    expect(screen.getByText("4.25")).toBeTruthy();
    expect(screen.getByText("Source: DES · AAPL")).toBeTruthy();
    expect(screen.getByText(/As of 2026-11-29 00:00 UTC/)).toBeTruthy();
    expect(liveState.calls[liveState.calls.length - 1]?.code).toBe("DES");
  });

  it("says when DES did not return the P/B key, and never fills in a value", () => {
    liveState.current = {
      state: "ok",
      data: { data: { key_stats: { as_of: "2026-11-29", groups: [] } } },
      error: undefined,
    };
    renderBlock(
      block("fundamental", { symbol: "AAPL", field: "priceToBook", label: "P/B", source: "DES" }),
    );
    expect(
      screen.getByText(/DES did not return "priceToBook" for AAPL; nothing is filled in/),
    ).toBeTruthy();
    expect(document.querySelector(".rpt-stat__value")).toBeNull();
  });
});

describe("a document renders its blocks in order", () => {
  it("keeps block order from the document", () => {
    let doc = createDocument("t");
    doc = insertBlock(doc, block("heading", { text: "First", level: 2 }));
    doc = insertBlock(doc, block("divider"));
    doc = insertBlock(doc, block("callout", { text: "Last", tone: "warning" }));
    const { container } = render(
      <div>
        {doc.blocks.map((b) => (
          <BlockView key={b.id} block={b} onSnapshot={vi.fn()} />
        ))}
      </div>,
    );
    expect(container.querySelectorAll("hr")).toHaveLength(1);
    expect(container.querySelector(".rpt-callout--warning")?.textContent).toBe("Last");
    cleanup();
  });
});

describe("contents block", () => {
  afterEach(() => cleanup());

  it("explains an empty contents block instead of showing a blank box", () => {
    renderBlock(block("toc", { title: "Contents" }));
    expect(screen.getByText(/No headings yet/)).toBeTruthy();
  });

  it("lists the report's headings with their levels", () => {
    const { container } = render(
      <BlockView
        block={block("toc", { title: "Contents" })}
        onSnapshot={vi.fn()}
        outline={[
          { level: 1, text: "Summary" },
          { level: 3, text: "Detail" },
        ]}
      />,
    );
    expect(screen.getByRole("navigation", { name: "Contents" })).toBeTruthy();
    expect(container.querySelectorAll(".rpt-toc__item")).toHaveLength(2);
    expect(container.querySelector(".rpt-toc__item--3")?.textContent).toBe("Detail");
  });
});

describe("review: live numbers never round to zero", () => {
  it("keeps the significant digits of a sub-unit price", () => {
    expect(formatNumber(0.00001234)).toBe("0.00001234");
    expect(formatNumber(0)).toBe("0");
    expect(formatNumber(1234.56789)).toBe("1,234.5679");
    expect(formatNumber(Number.NaN)).toBe("—");
  });
});

describe("report blocks: freshness chip, stale values and Refresh all", () => {
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const quote = (fetched_at: string) => ({
    symbol: "AAPL",
    asset_class: "EQUITY",
    last: 190.5,
    price: 190.5,
    previous_close: 189,
    change_pct: 0.8,
    volume: null,
    bid: null,
    ask: null,
    source: "test",
    provider_symbol: "AAPL",
    currency: "USD",
    fetched_at,
  });

  beforeEach(() => {
    liveState.current = { state: "idle", data: undefined, error: undefined };
    liveState.refetched = [];
    fetchQuoteMock.mockReset();
  });
  afterEach(() => cleanup());

  it("shows a LIVE chip with its age for a table fetched just now", () => {
    liveState.current = {
      state: "ok",
      data: { rows: [{ year: 2026, eps: 1.2 }], fetched_at: minutesAgo(0) },
      error: undefined,
    };
    const { container } = renderBlock(block("table", { code: "ECO", title: "Table" }));
    const chip = container.querySelector("[data-testid='rpt-health'] .pane-health__chip");
    expect(chip?.getAttribute("data-tier")).toBe("live");
    expect(chip?.textContent).toMatch(/LIVE/);
    expect(screen.queryByText(/Not current/)).toBeNull();
  });

  it("marks a table STALE, dims it and says it is not current when its as-of is old", () => {
    liveState.current = {
      state: "ok",
      data: { rows: [{ year: 2026, eps: 1.2 }], fetched_at: minutesAgo(30) },
      error: undefined,
    };
    const { container } = renderBlock(block("table", { code: "ECO", title: "Table" }));
    const chip = container.querySelector("[data-testid='rpt-health'] .pane-health__chip");
    expect(chip?.getAttribute("data-tier")).toBe("stale");
    expect(screen.getByText(/Not current: this value is older/)).toBeTruthy();
    expect(container.querySelector(".rpt-stale")).not.toBeNull();
    expect(screen.getByText(/not current/, { selector: "span" })).toBeTruthy();
  });

  it("marks a fundamental value stale instead of showing it as current", () => {
    liveState.current = {
      state: "ok",
      data: { data: { ratios: { return_on_equity: 0.31 } }, fetched_at: minutesAgo(45) },
      error: undefined,
    };
    const { container } = renderBlock(
      block("fundamental", { symbol: "MSFT", field: "return_on_equity", label: "ROE" }),
    );
    expect(container.querySelector(".rpt-stat__value.rpt-stale")?.textContent).toBe("0.31");
    expect(screen.getByText(/Not current: this value is older/)).toBeTruthy();
  });

  it("shows DEGRADED with the kept value when the latest quote request failed", async () => {
    fetchQuoteMock.mockResolvedValueOnce(quote(minutesAgo(0)));
    const { rerender } = render(
      <BlockView block={block("market", { symbol: "AAPL" })} onSnapshot={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByLabelText("AAPL last price")).toBeTruthy());
    fetchQuoteMock.mockRejectedValueOnce(new Error("feed down"));
    await act(async () => {
      rerender(
        <BlockView
          block={block("market", { symbol: "AAPL" })}
          onSnapshot={vi.fn()}
          refreshKey={1}
        />,
      );
    });
    await waitFor(() => expect(screen.getByText(/refresh failed: feed down/)).toBeTruthy());
    expect(screen.getByLabelText("AAPL last price").textContent).toBe("190.5");
    const chip = document.querySelector(".pane-health__chip");
    expect(chip?.getAttribute("data-tier")).toBe("degraded");
  });

  it("does not call a date-only fundamental stale, and shows its chip as DEGRADED", () => {
    liveState.current = {
      state: "ok",
      data: { data: { ratios: { return_on_equity: 0.31 } }, fetched_at: "2026-11-29" },
      error: undefined,
    };
    const { container } = renderBlock(
      block("fundamental", { symbol: "MSFT", field: "return_on_equity", label: "ROE" }),
    );
    expect(container.querySelector('[data-tier="degraded"]')).not.toBeNull();
    expect(container.querySelector('[data-tier="stale"]')).toBeNull();
    expect(container.querySelector(".rpt-stale")).toBeNull();
    expect(screen.queryByText(/Not current: this value is older/)).toBeNull();
  });

  it("re-runs a bound table call when the report refresh key changes", () => {
    liveState.current = { state: "ok", data: { rows: [{ a: 1 }] }, error: undefined };
    const onSnapshot = vi.fn();
    const { rerender } = render(
      <BlockView
        block={block("table", { code: "ECO" })}
        onSnapshot={onSnapshot}
        refreshKey={0}
      />,
    );
    expect(liveState.refetched).toEqual([]);
    rerender(
      <BlockView
        block={block("table", { code: "ECO" })}
        onSnapshot={onSnapshot}
        refreshKey={1}
      />,
    );
    expect(liveState.refetched).toEqual(["ECO"]);
    rerender(
      <BlockView
        block={block("table", { code: "ECO" })}
        onSnapshot={onSnapshot}
        refreshKey={1}
      />,
    );
    expect(liveState.refetched).toEqual(["ECO"]);
  });

  it("re-reads the quote on Refresh all without clearing the price on screen", async () => {
    fetchQuoteMock.mockResolvedValue(quote(minutesAgo(0)));
    const { rerender } = render(
      <BlockView block={block("market", { symbol: "AAPL" })} onSnapshot={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByLabelText("AAPL last price")).toBeTruthy());
    expect(fetchQuoteMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      rerender(
        <BlockView
          block={block("market", { symbol: "AAPL" })}
          onSnapshot={vi.fn()}
          refreshKey={1}
        />,
      );
    });
    await waitFor(() => expect(fetchQuoteMock).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("AAPL last price").textContent).toBe("190.5");
  });
});
