/**
 * SOSC symbol card. Trimmed from the live SOSC sample (NVDA).
 *  - the composite score (3 decimals), label, "using news · social · insider" and method;
 *  - one card per section with provider and as-of; an unavailable section shows its reason;
 *  - the derived mention label on the apewisdom block;
 *  - the provider strip receives data.dataset_freshness.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { SOSCPane } from "./SOSC";
import { formatUtcStamp } from "./awareness/FearGreedGauge";

const mockFn: {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
} = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error ?? null,
    refetch: vi.fn(),
  }),
}));

const strip = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("./awareness/ProviderHealthStrip", () => ({
  ProviderHealthStrip: (props: Record<string, unknown>) => {
    strip.calls.push(props);
    return null;
  },
}));

const DATASET_FRESHNESS = [
  {
    dataset: "news.feeds",
    status: "fresh",
    status_reported: "fresh",
    reason: null,
    description: "news articles",
    newest_at: "2026-11-29T01:59:43+00:00",
    age_minutes: 2,
    fresh_within_minutes: 60,
    providers: [],
  },
];

function symbolCard() {
  return {
    status: "ok",
    reason: null,
    as_of: "2026-11-29T02:00:23.457297+00:00",
    variants: ["NVDA"],
    composite: {
      score: -0.405,
      label: "bearish",
      used: ["insider", "news", "social"],
      method: "mean of available directional signals in [-1, 1]",
      reason: null,
    },
    sections: {
      news: {
        available: true,
        reason: null,
        provider: "news.feeds",
        as_of: "2026-11-29T02:00:23.457297+00:00",
        data: { entity_id: "NVDA", count: 108, mean: -0.1767941, momentum_z: 0.47393 },
      },
      social: {
        available: true,
        reason: null,
        provider: null,
        as_of: null,
        data: {
          wsb: {
            score: 0,
            comments: 74,
            sentiment: null,
            as_of: "2026-11-27T00:00:00+00:00",
            provider: "sent.tradestie",
          },
          apewisdom: {
            rank: 1,
            mentions: 69,
            mentions_24h_ago: 344,
            mention_change_pct: -79.94,
            as_of: "2026-11-29T01:30:00+00:00",
            provider: "sent.apewisdom",
          },
          signal: 0,
        },
      },
      short_volume: {
        available: true,
        reason: null,
        provider: "sent.finra_shvol",
        as_of: "2026-11-27T21:00:00+00:00",
        data: { ratio: 0.3161, mean_20d: 0.3146, z: null, signal: null },
      },
      positioning: {
        available: false,
        reason: "Awareness did not return this section",
        provider: null,
        as_of: null,
        data: {},
      },
      insider: {
        available: true,
        reason: null,
        provider: "sent.insider_form4",
        as_of: null,
        data: {
          net_shares_90d: -1263501,
          sell_value_usd_90d: 281975480.2,
          transactions: 2,
          signal: -1,
        },
      },
      attention: {
        available: true,
        reason: null,
        provider: "sent.wiki_attention",
        as_of: "2026-11-27T00:00:00+00:00",
        data: { views_7d_avg: 39413, z: 26.97, signal: null },
      },
    },
    available_sections: 5,
    notes: ["providers not collected yet: sent.stocktwits"],
    providers: [],
  };
}

function okPayload() {
  return {
    status: "ok",
    reason: null,
    symbol: "NVDA",
    news: {
      count: 108,
      weighted_mean: -0.2143762,
      positive_share: 0.24,
      negative_share: 0.41,
      momentum_z: 0.47,
      dispersion: 0.595,
      latest_at: "2026-11-29T01:59:00+00:00",
      series: [],
    },
    headlines: [],
    gdelt_tone: [],
    rows: [],
    symbol_card: symbolCard(),
    dataset_freshness: DATASET_FRESHNESS,
    meta: { providers: [], feed_health: {}, generated_at: "2026-11-29T02:00:00Z" },
  };
}

beforeEach(() => {
  mockFn.state = "ok";
  mockFn.data = { data: okPayload() };
  mockFn.error = null;
  strip.calls.length = 0;
});

afterEach(() => {
  cleanup();
});

describe("SOSC symbol card", () => {
  it("shows the composite with its 3-decimal score, label, signals used and method", () => {
    render(<SOSCPane code="SOSC" symbol="NVDA" />);
    expect(screen.getByTestId("sosc-composite").textContent).toContain("−0.405");
    expect(screen.getByTestId("sosc-composite").textContent).toContain("bearish");
    expect(screen.getByTestId("sosc-composite").textContent).toContain(
      "using insider · news · social",
    );
    expect(screen.getByText("mean of available directional signals in [-1, 1]")).toBeTruthy();
  });

  it("renders one card per section with its provider and the scalar values", () => {
    const { container } = render(<SOSCPane code="SOSC" symbol="NVDA" />);
    const cards = container.querySelectorAll("[data-section]");
    expect(cards.length).toBe(6);
    const news = container.querySelector('[data-section="news"]') as HTMLElement;
    expect(news.textContent).toContain("news.feeds");
    expect(news.textContent).toContain("108");
    const insider = container.querySelector('[data-section="insider"]') as HTMLElement;
    expect(insider.textContent).toContain("sent.insider_form4");
    expect(insider.textContent).toContain("-1,263,501");
    expect(insider.textContent).toContain("281,975,480.2");
    expect(insider.textContent).not.toContain("281975000");
  });

  it("shows the symbol card when news count is 0 (quiet coverage)", () => {
    const payload = okPayload();
    payload.news = { ...payload.news, count: 0, series: [] } as typeof payload.news;
    mockFn.data = { data: payload };
    const { container } = render(<SOSCPane code="SOSC" symbol="NVDA" />);
    expect(screen.getByTestId("sosc-composite").textContent).toContain("−0.405");
    expect(container.querySelector('[data-section="insider"]')).not.toBeNull();
    expect(screen.getByText(/No recent coverage/i)).toBeInTheDocument();
  });

  it("shows an unavailable section's reason and no values for it", () => {
    const { container } = render(<SOSCPane code="SOSC" symbol="NVDA" />);
    const positioning = container.querySelector('[data-section="positioning"]') as HTMLElement;
    expect(positioning.textContent).toContain("Awareness did not return this section");
    expect(positioning.querySelector("dl")).toBeNull();
  });

  it("labels the mention change as derived from mentions vs 24 h ago", () => {
    const { container } = render(<SOSCPane code="SOSC" symbol="NVDA" />);
    const social = container.querySelector('[data-section="social"]') as HTMLElement;
    expect(social.textContent).toContain(
      "Mention change (derived, mentions vs 24 h ago)",
    );
    expect(social.textContent).toContain("-79.94");
    // The wsb block keeps its own as-of date (2026-11-27), not the section's.
    const wsb = Array.from(social.querySelectorAll(".aw-symcard__group")).find(
      (g) => g.querySelector("h5")?.textContent === "wsb",
    ) as HTMLElement | undefined;
    expect(wsb).toBeDefined();
    expect(wsb!.textContent).toContain(formatUtcStamp("2026-11-27T00:00:00+00:00"));
    expect(wsb!.textContent).not.toContain(formatUtcStamp("2026-11-29T01:30:00+00:00"));
  });

  it("passes data.dataset_freshness to the provider strip", () => {
    render(<SOSCPane code="SOSC" symbol="NVDA" />);
    const last = strip.calls[strip.calls.length - 1];
    expect(last.datasets).toEqual(DATASET_FRESHNESS);
  });

  it("omits the signals line when composite.used is absent, and shows none only for an empty list", () => {
    const base = okPayload();
    const card = base.symbol_card;
    mockFn.data = {
      data: {
        ...base,
        symbol_card: {
          ...card,
          composite: { score: 0.1, label: "neutral", method: card.composite.method, reason: null },
        },
      },
    };
    const absent = render(<SOSCPane code="SOSC" symbol="NVDA" />);
    expect(absent.getByTestId("sosc-composite").textContent).not.toContain("using");
    expect(absent.getByTestId("sosc-composite").textContent).not.toContain(
      "no directional signal used",
    );
    absent.unmount();

    mockFn.data = {
      data: {
        ...base,
        symbol_card: { ...card, composite: { ...card.composite, used: [] } },
      },
    };
    render(<SOSCPane code="SOSC" symbol="NVDA" />);
    expect(screen.getByTestId("sosc-composite").textContent).toContain(
      "no directional signal used",
    );
  });

  it("formats fractions below 1 at the payload's precision (up to 6 digits) with separators", () => {
    const base = okPayload();
    const card = base.symbol_card;
    mockFn.data = {
      data: {
        ...base,
        symbol_card: {
          ...card,
          sections: {
            ...card.sections,
            news: {
              ...card.sections.news,
              data: { small_ratio: 0.123456789, big_value: 1234567.5 },
            },
          },
        },
      },
    };
    const { container } = render(<SOSCPane code="SOSC" symbol="NVDA" />);
    const news = container.querySelector('[data-section="news"]') as HTMLElement;
    expect(news.textContent).toContain("0.123457");
    expect(news.textContent).toContain("1,234,567.5");
    expect(news.textContent).not.toContain("0.1235");
  });

  it("renders only http(s) headline links as anchors", () => {
    const base = okPayload();
    mockFn.data = {
      data: {
        ...base,
        headlines: [
          {
            title: "Unsafe headline",
            url: "javascript:alert(1)",
            publisher_name: "Pub",
            published_at: "2026-11-27T10:00:00+00:00",
            sentiment: "positive",
            sentiment_score: 0.5,
          },
          {
            title: "Safe headline",
            url: "https://example.com/story",
            publisher_name: "Pub",
            published_at: "2026-11-27T11:00:00+00:00",
            sentiment: "negative",
            sentiment_score: -0.5,
          },
        ],
      },
    };
    render(<SOSCPane code="SOSC" symbol="NVDA" />);
    expect(screen.queryByRole("link", { name: "Unsafe headline" })).toBeNull();
    expect(screen.getByText("Unsafe headline")).toBeTruthy();
    const safe = screen.getByRole("link", { name: "Safe headline" });
    expect(safe.getAttribute("href")).toBe("https://example.com/story");
    expect(safe.getAttribute("target")).toBe("_blank");
    expect(safe.getAttribute("rel")).toBe("noopener noreferrer");
  });
});
