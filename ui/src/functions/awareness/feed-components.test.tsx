/**
 * Feed chrome components: critical banner, headline ticker, feed summary, priority chip,
 * article Markdown actions. Network and the viz canvas are mocked; the components' own
 * rules are what is under test.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const useFunctionMock = vi.fn();
vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/useVisibilityTick", () => ({ useVisibilityTick: () => 0 }));
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const React = await import("react");
  return {
    ...actual,
    WorldMap: (p: { markers?: unknown[] }) =>
      React.createElement("div", { "data-testid": "world-map" }, `${p.markers?.length ?? 0} markers`),
    BarChart: (p: {
      mode?: string;
      series: { label: string; values: (number | null)[] }[];
    }) =>
      React.createElement(
        "div",
        { "data-testid": "bar-chart", "data-mode": p.mode },
        p.series.map((s) => `${s.label} ${s.values[0]}`).join(", "),
      ),
  };
});
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

import { FeedBanner } from "./FeedBanner";
import { PriorityChip } from "./PriorityChip";
import { FeedSummary } from "./FeedSummary";
import { TickerStrip, tickerItems, useCriticalTicker } from "./TickerStrip";
import { articleMarkdown, markdownFilename } from "./article-actions";
import type { NewsRow } from "./news-types";

afterEach(() => {
  cleanup();
  useFunctionMock.mockReset();
});

const NOW = "2026-11-29T10:00:00Z";

function row(over: Partial<NewsRow> & { id: string }): NewsRow {
  return {
    title: `Headline ${over.id}`,
    url: `https://news.example/${over.id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: NOW,
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 40,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    ...over,
  } as NewsRow;
}

describe("FeedBanner", () => {
  it("states plainly when nothing is critical", () => {
    render(
      <FeedBanner
        rows={[row({ id: "a", importance: 60 })]}
        windowLabel="48h window"
        available
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "No critical stories among the 1 loaded for 48h window.",
    );
  });

  it("names the count and the lead critical headline, and dismisses for the session", () => {
    render(
      <FeedBanner
        rows={[
          row({ id: "a", importance: 90, title: "Fed cuts rates" }),
          row({ id: "b", importance: 86 }),
        ]}
        windowLabel="24h"
        available
      />,
    );
    expect(screen.getByText("2 stories at importance 85+")).toBeTruthy();
    expect(screen.getByText("Fed cuts rates")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Fed cuts rates")).toBeNull();
  });

  it("names the missing provider instead of hiding when the provider is unavailable", () => {
    render(
      <FeedBanner
        rows={[row({ id: "a", importance: 99 })]}
        windowLabel="24h"
        available={false}
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/news provider is not answering/);
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });
});

describe("PriorityChip", () => {
  it("labels Critical, High and Routine", () => {
    const { rerender } = render(<PriorityChip importance={90} />);
    expect(screen.getByText("Critical")).toBeTruthy();
    rerender(<PriorityChip importance={72} />);
    expect(screen.getByText("High")).toBeTruthy();
    rerender(<PriorityChip importance={40} />);
    expect(screen.getByText("Routine")).toBeTruthy();
  });

  it("labels a story with no score Unscored, not Routine", () => {
    render(<PriorityChip importance={null} />);
    expect(screen.getByText("Unscored")).toBeTruthy();
    expect(screen.queryByText("Routine")).toBeNull();
  });
});

describe("tickerItems", () => {
  it("keeps only critical rows with a publisher and a parseable time", () => {
    const out = tickerItems([
      row({ id: "ok", importance: 88 }),
      row({ id: "no-pub", importance: 91, publisher: "  " }),
      row({ id: "no-time", importance: 91, published_at: "later" }),
      row({ id: "low", importance: 60 }),
    ]);
    expect(out.map((r) => r.id)).toEqual(["ok"]);
  });
});

function TickerHarness() {
  const ticker = useCriticalTicker();
  return <TickerStrip {...ticker} />;
}

describe("TickerStrip", () => {
  it("shows the critical headlines from NALRT and a loading line before data", () => {
    useFunctionMock.mockReturnValueOnce({
      state: "loading",
      data: undefined,
      refetch: () => {},
    });
    const { rerender } = render(<TickerHarness />);
    expect(screen.getByText("Loading critical headlines")).toBeTruthy();

    useFunctionMock.mockReturnValue({
      state: "ok",
      data: { data: { rows: [row({ id: "c1", importance: 92, title: "Oil spikes" })] } },
      refetch: () => {},
    });
    rerender(<TickerHarness />);
    expect(screen.getAllByText("Oil spikes").length).toBeGreaterThan(0);
    // The importance floor is sent to the server so the row limit is spent on critical stories.
    expect(useFunctionMock.mock.calls.at(-1)?.[0]).toEqual({
      code: "NALRT",
      params: { min_importance: 85, limit: 50 },
    });
  });

  it("hides the duplicate run from assistive tech and from the tab order", () => {
    useFunctionMock.mockReturnValue({
      state: "ok",
      data: { data: { rows: [row({ id: "c2", importance: 90, title: "Gold rallies" })] } },
      refetch: () => {},
    });
    const { container } = render(<TickerHarness />);
    const dup = container.querySelector(".aw-ticker__dup");
    expect(dup?.getAttribute("aria-hidden")).toBe("true");
    expect(dup?.querySelector("button")?.getAttribute("tabindex")).toBe("-1");
  });

  it("says when no critical headlines exist in the window", () => {
    useFunctionMock.mockReturnValue({
      state: "ok",
      data: { data: { rows: [] } },
      refetch: () => {},
    });
    render(<TickerHarness />);
    expect(screen.getByText("No critical headlines in the last 6 hours.")).toBeTruthy();
  });
});

describe("FeedSummary", () => {
  const rows = [
    row({
      id: "1",
      sentiment: "positive",
      sentiment_score: 0.6,
      entities: [{ type: "org", id: "fed", name: "Federal Reserve" }],
    }),
    row({ id: "2", sentiment: "negative", sentiment_score: -0.2 }),
  ];

  it("is collapsed by default and hides the share until five stories are scored", () => {
    render(
      <FeedSummary
        rows={rows}
        windowLabel="48h window"
        holdingCounts={{}}
        heldSymbolCount={0}
        heldSourceNote="No positions."
        activeEntity={null}
        onEntity={() => undefined}
      />,
    );
    const toggle = screen.getByRole("button", { name: /Feed summary/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByText(/Needs 5 scored stories; 2 scored/)).toBeTruthy();
    expect(screen.queryByTestId("bar-chart")).toBeNull();
  });

  it("draws the share as a stacked kit bar once enough stories are scored, and filters by entity", () => {
    const onEntity = vi.fn();
    const many = [
      ...rows,
      ...[3, 4, 5].map((i) =>
        row({ id: String(i), sentiment: "neutral", sentiment_score: 0 }),
      ),
    ];
    render(
      <FeedSummary
        rows={many}
        windowLabel="48h window"
        holdingCounts={{ AAPL: 2 }}
        heldSymbolCount={3}
        heldSourceNote=""
        activeEntity={null}
        onEntity={onEntity}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Feed summary/ }));
    const chart = screen.getByTestId("bar-chart");
    expect(chart.getAttribute("data-mode")).toBe("stacked");
    expect(chart.textContent).toContain("Positive 1");
    expect(chart.textContent).toContain("Neutral 3");
    expect(screen.getByText("Mean tone +0.08")).toBeTruthy();
    expect(screen.getByText(/AAPL 2/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Federal Reserve/ }));
    expect(onEntity).toHaveBeenCalledWith("fed", "Federal Reserve");
  });
});

describe("article Markdown actions", () => {
  it("builds a filename slug and Markdown from the row, leaving out unsafe or missing fields", () => {
    const r = row({
      id: "x",
      title: "Fed, Oil & Gold: a Q4 look!",
      excerpt: "Short body.",
    });
    expect(markdownFilename(r)).toBe("fed-oil-gold-a-q4-look.md");
    const md = articleMarkdown(r);
    expect(md.startsWith("# Fed, Oil & Gold: a Q4 look!\n")).toBe(true);
    expect(md).toContain("- Publisher: Reuters");
    expect(md).toContain("- Source: https://news.example/x");
    expect(md).toContain("Short body.");

    const unsafe = articleMarkdown(
      row({ id: "y", url: "javascript:alert(1)", summary: null, excerpt: null }),
    );
    expect(unsafe).not.toContain("Source:");
    expect(unsafe).not.toContain("javascript");
  });
});
