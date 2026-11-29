/**
 * BRIEF article summaries are AI or feed text, so they go through the themed
 * Markdown renderer: emphasis and code render, raw HTML stays literal text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { BRIEFPane } from "./BRIEF";

const state: { data?: unknown } = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "ok",
    data: state.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

function payloadWithSummary(summary: string) {
  /* The hook hands the pane its payload directly (sources, asOf, data). */
  return {
    sources: ["rss"],
    asOf: "2026-09-07T00:52:36+00:00",
    data: {
      status: "ok",
      articles: [
        {
          title: "Apple dips",
          link: "https://www.nasdaq.com/articles/apple-dip",
          url: null,
          summary,
          published_at: "2026-09-04T21:45:03+00:00",
          source: "rss",
          feed: "AAPL Feed",
          matched_symbol: "AAPL",
          section: "watchlist",
          severity: "low",
        },
      ],
      watchlist: ["AAPL"],
      article_count: 1,
      cards: [{ key: "article_count", label: "Stories", value: 1 }],
    },
  };
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  state.data = undefined;
});

describe("BRIEF summary rendering", () => {
  it("renders emphasis and code in the summary through Markdown", () => {
    state.data = payloadWithSummary("Apple **settled** at `$319.97`.");
    render(<BRIEFPane code="BRIEF" />);
    const summary = screen.getByTestId("brief-summary");
    expect(summary.querySelector("strong")?.textContent).toBe("settled");
    expect(summary.querySelector("code")?.textContent).toBe("$319.97");
  });

  it("keeps raw HTML in a summary as literal text", () => {
    state.data = payloadWithSummary("<img src=x onerror=alert(1)> plain");
    const { container } = render(<BRIEFPane code="BRIEF" />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("brief-summary").textContent).toContain("<img src=x");
  });

  it("renders no summary block when the summary is empty", () => {
    state.data = payloadWithSummary("");
    render(<BRIEFPane code="BRIEF" />);
    expect(screen.queryByTestId("brief-summary")).toBeNull();
  });
});
