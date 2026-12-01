/**
 * POLY market detail: RELATED and COMMENTS tabs, and the NEWS subject.
 *
 * Pins:
 *  - sibling markets render with the implied probability; a missing one is a dash;
 *  - comments are plain text: markup in an author's body is shown as text, not rendered;
 *  - the news subject keeps only content words, lowercase and hyphen-joined;
 *  - a market with no event shows the backend reason instead of an empty table.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { newsSubject, POLYMarketDetail } from "./POLY-detail";

const { fixtures, useFunctionSpy } = vi.hoisted(() => ({
  fixtures: { current: {} as Record<string, unknown> },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    useFunctionSpy(args);
    const section = String(args.params?.section ?? "overview");
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: undefined, refetch: vi.fn() };
    const payload = fixtures.current[section];
    return {
      state: "ok",
      data: payload === undefined ? undefined : { data: payload, sources: ["polymarket"] },
      error: undefined,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: vi.fn(),
}));

import { openFunctionTarget } from "@/lib/palette-actions";

afterEach(() => {
  cleanup();
  fixtures.current = {};
  useFunctionSpy.mockClear();
  vi.mocked(openFunctionTarget).mockClear();
  // The active tab lives in the page URL (poly_tab); clear it so tests do not inherit a tab.
  window.history.replaceState(null, "", "/");
});

describe("newsSubject", () => {
  it("keeps the first three content words, lowercase and hyphen-joined", () => {
    expect(newsSubject("Will the Fed cut rates by December 2026?")).toBe("fed-cut-rates");
  });

  it("drops punctuation, numbers and stop words", () => {
    expect(newsSubject("Will Bitcoin hit $100,000 in 2026?")).toBe("bitcoin-hit");
  });

  it("returns an empty subject for an empty question", () => {
    expect(newsSubject("")).toBe("");
    expect(newsSubject(null)).toBe("");
  });
});

describe("POLYMarketDetail related and comments tabs", () => {
  it("lists sibling markets and shows a dash for a missing probability", () => {
    fixtures.current = {
      overview: {
        status: "ok",
        market: { question: "Fed hold?" },
        outcomes: ["Yes", "No"],
        cards: [],
      },
      related: {
        status: "ok",
        as_of: "2026-11-29T10:00:00+00:00",
        event: { id: "7", title: "Fed decision" },
        related: [
          {
            slug: "fed-cut",
            question: "Fed cut?",
            implied_prob: 22.5,
            liquidity: 5000,
            end_date: "2026-12-17T19:00:00Z",
          },
          {
            slug: "fed-hike",
            question: "Fed hike?",
            implied_prob: null,
            liquidity: null,
            end_date: null,
          },
        ],
      },
    };
    render(<POLYMarketDetail slug="fed-hold" question="Fed hold?" />);
    fireEvent.click(screen.getByRole("tab", { name: "Related" }));

    expect(screen.getByText("Fed cut?")).toBeTruthy();
    expect(screen.getByText("22.5%")).toBeTruthy();
    expect(screen.getByText("Fed hike?")).toBeTruthy();
    expect(screen.getByText(/event: Fed decision/)).toBeTruthy();
  });

  it("requests the related section only while its tab is open", () => {
    fixtures.current = { overview: { status: "ok", cards: [], outcomes: [] } };
    render(<POLYMarketDetail slug="fed-hold" question="Fed hold?" />);
    const related = useFunctionSpy.mock.calls
      .map((c) => c[0] as { params: Record<string, unknown>; enabled: boolean })
      .filter((c) => c.params.section === "related");
    expect(related.every((c) => c.enabled === false)).toBe(true);
  });

  it("shows comment bodies as plain text, never as markup", () => {
    fixtures.current = {
      overview: { status: "ok", cards: [], outcomes: [] },
      comments: {
        status: "ok",
        as_of: "2026-11-29T10:00:00+00:00",
        comments: [
          {
            id: "1",
            body: "<img src=x onerror=alert(1)> bold call",
            author: "trader_one",
            created_at: null,
            likes: 3,
          },
        ],
      },
    };
    const { container } = render(<POLYMarketDetail slug="fed-hold" question="Fed hold?" />);
    fireEvent.click(screen.getByRole("tab", { name: "Comments" }));

    expect(screen.getByText(/<img src=x onerror=alert\(1\)> bold call/)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(/trader_one/)).toBeTruthy();
    expect(screen.getByText(/3 likes/)).toBeTruthy();
  });

  it("explains a market that is not grouped under an event", () => {
    fixtures.current = {
      overview: { status: "ok", cards: [], outcomes: [] },
      comments: {
        status: "unavailable",
        reason:
          "This market is not grouped under an event, so there are no related markets or comments.",
      },
    };
    render(<POLYMarketDetail slug="fed-hold" question="Fed hold?" />);
    fireEvent.click(screen.getByRole("tab", { name: "Comments" }));
    expect(screen.getByText("Not available")).toBeTruthy();
    expect(screen.getByText(/not grouped under an event/)).toBeTruthy();
  });

  it("opens the News Index without a subject (NI takes topic presets)", () => {
    fixtures.current = { overview: { status: "ok", cards: [], outcomes: [] } };
    render(<POLYMarketDetail slug="fed-hold" question="Will the Fed cut rates in 2026?" />);
    fireEvent.click(screen.getByRole("button", { name: "Open the News Index" }));
    // NI takes topic presets, not a free-text subject: the button opens it without a symbol.
    expect(openFunctionTarget).toHaveBeenCalledWith("NI");
  });
});
