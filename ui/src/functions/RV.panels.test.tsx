/**
 * RV pane — implied price and sentiment composite panels.
 *
 * Both panels read backend fields (rv.py `implied_price`, `sentiment`). The tests pin
 * that the implied price is shown with its peer set, that a skipped multiple is named,
 * and that a sentiment composite below the headline minimum says so instead of scoring.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RVPane } from "./RV";

interface MockFnState {
  state: "ok" | "loading";
  data?: { data?: unknown } | undefined;
}

const mockFn: MockFnState = { state: "ok", data: undefined };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

function row(symbol: string, pe: number, isTarget: boolean) {
  return {
    symbol,
    marketCap: 1e12,
    pe,
    pb: 4,
    ps: 5,
    ev_ebitda: 12,
    roe: 0.2,
    roa: 0.1,
    debt_equity: 0.5,
    div_yield: 0.01,
    rank_pe: 1,
    percentile_pe: 50,
    is_target: isTarget,
    source_mode: "live_yfinance",
  };
}

function payload(sentiment: unknown) {
  return {
    status: "ok",
    rows: [
      row("AAPL", 25, true),
      row("MSFT", 20, false),
      row("GOOG", 30, false),
      row("AMZN", 40, false),
    ],
    peers: ["MSFT", "GOOG", "AMZN"],
    peer_source: "user_input",
    peer_median_pe: 30,
    implied_price: {
      price: 100,
      currency: "USD",
      items: [
        {
          multiple: "P/E",
          key: "pe",
          implied_price: 120,
          inputs: { target_multiple: 25, peer_median: 30 },
        },
      ],
      skipped: [
        {
          multiple: "EV/EBITDA",
          reason: "enterprise value, market cap or share count missing",
        },
      ],
      average: 120,
      low: 120,
      high: 120,
      upside_pct: 20,
      peer_set: ["MSFT", "GOOG", "AMZN"],
      method: "implied price = price x peer median / target multiple",
    },
    sentiment,
  };
}

function sentiment(status: "ok" | "insufficient_coverage", count: number) {
  return {
    status,
    reason:
      status === "ok"
        ? null
        : `Only ${count} scored headline(s); at least 5 are needed for a composite.`,
    score: status === "ok" ? 0.44 : null,
    label: status === "ok" ? "bullish" : null,
    confidence_pct: status === "ok" ? 45 : null,
    headline_count: count,
    min_headlines: 5,
    components: [
      {
        key: "news",
        label: "Headline tone (Awareness FinBERT)",
        value: 0.4,
        base_weight: 0.5,
        effective_weight: 0.56,
        source: "Awareness headlines (weighted_mean, 6 items)",
        reason: null,
      },
      {
        key: "social",
        label: "Social mention change (attention)",
        value: null,
        base_weight: 0.1,
        effective_weight: null,
        source: "ApeWisdom mention change",
        reason: "Ticker is not on the ApeWisdom ranked list",
      },
    ],
    tally: { bullish: 3, neutral: 1, bearish: 2 },
    headlines: [],
    as_of: "2026-11-28T10:00:00+00:00",
    notes: [],
    weights_note: "score = sum(effective_weight x value)",
    return_21d_pct: 4.2,
  };
}

afterEach(() => {
  cleanup();
});

describe("RV implied price panel", () => {
  it("shows the implied price, the peer set and the multiple that was not computed", () => {
    mockFn.state = "ok";
    mockFn.data = { data: payload(sentiment("ok", 6)) };
    render(<RVPane code="RV" symbol="AAPL" />);

    const ribbon = screen.getByLabelText("RV implied price ribbon");
    expect(ribbon.textContent).toContain("$120.00");
    expect(ribbon.textContent).toContain("+20.0%");

    const panel = screen.getByLabelText("RV valuation panels");
    expect(panel.textContent).toContain("Peer set: MSFT, GOOG, AMZN");
    expect(panel.textContent).toContain("Not computed: EV/EBITDA");
  });

  it("labels the implied prices with the target's quote currency, not a hard-coded dollar sign", () => {
    mockFn.state = "ok";
    const tryPayload = payload(sentiment("ok", 6));
    tryPayload.implied_price.currency = "TRY";
    mockFn.data = { data: tryPayload };
    render(<RVPane code="RV" symbol="AAPL" />);
    const ribbon = screen.getByLabelText("RV implied price ribbon");
    expect(ribbon.textContent).toContain("TRY 120.00");
    expect(ribbon.textContent).not.toContain("$120.00");
  });

  it("shows a bare number when the provider returned no currency", () => {
    mockFn.state = "ok";
    const noCcy = payload(sentiment("ok", 6));
    noCcy.implied_price.currency = null as never;
    mockFn.data = { data: noCcy };
    render(<RVPane code="RV" symbol="AAPL" />);
    const ribbon = screen.getByLabelText("RV implied price ribbon");
    expect(ribbon.textContent).toContain("120.00");
    expect(ribbon.textContent).not.toContain("$");
  });

  it("explains the absence when no price is available", () => {
    mockFn.state = "ok";
    const empty = payload(sentiment("ok", 6));
    empty.implied_price = { price: null, items: [], skipped: [], average: null } as never;
    mockFn.data = { data: empty };
    render(<RVPane code="RV" symbol="AAPL" />);
    expect(screen.getByText("Implied price unavailable")).toBeTruthy();
  });
});

describe("RV sentiment panel", () => {
  it("switches to the sentiment view and shows the tally and weights", () => {
    mockFn.state = "ok";
    mockFn.data = { data: payload(sentiment("ok", 6)) };
    render(<RVPane code="RV" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "Sentiment" }));
    const ribbon = screen.getByLabelText("RV sentiment ribbon");
    expect(ribbon.textContent).toContain("+0.44");
    expect(ribbon.textContent).toContain("BULLISH · CONFIDENCE 45%");
    expect(ribbon.textContent).toContain("3 / 1 / 2");
    expect(
      screen.getByLabelText("RV sentiment components and weights").textContent,
    ).toContain("Ticker is not on the ApeWisdom ranked list");
  });

  it("shows the scoring tier for each scored headline, or not reported when absent", () => {
    mockFn.state = "ok";
    const withTiers = { ...sentiment("ok", 6), headlines: [
      {
        id: "h1",
        title: "Chip maker beats estimates",
        publisher_name: "Reuters",
        published_at: "2026-11-28T09:00:00+00:00",
        sentiment: "positive",
        sentiment_score: 0.4,
        scoring_tier: "Tier 1 · FinBERT",
      },
      {
        id: "h2",
        title: "Supplier warns on demand",
        publisher_name: "Bloomberg",
        published_at: "2026-11-28T08:00:00+00:00",
        sentiment: "negative",
        sentiment_score: -0.3,
        scoring_tier: null,
      },
    ] };
    mockFn.data = { data: payload(withTiers) };
    render(<RVPane code="RV" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "Sentiment" }));
    const grid = screen.getByLabelText("RV scored headlines");
    expect(grid.textContent).toContain("Scoring model");
    expect(grid.textContent).toContain("Tier 1 · FinBERT");
    expect(grid.textContent).toContain("not reported");
  });

  it("states insufficient coverage instead of a composite score", () => {
    mockFn.state = "ok";
    mockFn.data = { data: payload(sentiment("insufficient_coverage", 2)) };
    render(<RVPane code="RV" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "Sentiment" }));
    const ribbon = screen.getByLabelText("RV sentiment ribbon");
    expect(ribbon.textContent).toContain("INSUFFICIENT COVERAGE");
    expect(screen.getByText(/Only 2 scored headline\(s\)/)).toBeTruthy();
  });
});

describe("RV sentiment unscored headlines", () => {
  it("shows an unlabelled headline as not scored and counts it apart from neutral", () => {
    mockFn.state = "ok";
    const base = sentiment("ok", 6);
    mockFn.data = {
      data: payload({
        ...base,
        unscored: 1,
        headlines: [
          {
            id: "h9",
            title: "Untagged headline",
            publisher_name: "Wire",
            published_at: "2026-11-28T07:00:00+00:00",
            sentiment: null,
            sentiment_score: null,
            scoring_tier: null,
          },
        ],
      }),
    };
    render(<RVPane code="RV" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("button", { name: "Sentiment" }));
    const headlines = screen.getByLabelText("RV scored headlines");
    expect(headlines.textContent).toContain("not scored");
    expect(headlines.textContent).not.toContain("neutral");
    expect(screen.getByLabelText("RV sentiment ribbon").textContent).toContain("1 UNSCORED");
  });
});
