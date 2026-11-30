/**
 * NSIG — news signals pane. The backend derives every number; these tests pin the
 * honest states (warming, unavailable, empty), the tab views and the source footer.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));

import { NSIGPane, type NSIGPayload } from "./NSIG";

const AS_OF = "2026-11-29T10:00:00+00:00";

function payload(overrides: Partial<NSIGPayload> = {}): NSIGPayload {
  return {
    status: "ok",
    as_of: AS_OF,
    window_hours: 24,
    lookback_hours: 168,
    stories_scanned: 40,
    stories_in_window: 12,
    undated_stories: 0,
    older_stories: 3,
    coverage_truncated: false,
    coverage_note: null,
    trending: {
      rows: [
        {
          symbol: "NVDA",
          mentions: 5,
          previous_mentions: 2,
          change: 3,
          bullish: 3,
          bearish: 1,
          mean_tone: 0.31,
          score: 6.5,
          latest_headline: {
            id: "a1",
            title: "Nvidia guides higher",
            url: "https://news.example/a1",
            publisher: "Reuters",
            published_at: AS_OF,
          },
        },
      ],
      previous_window: true,
      note: null,
    },
    spikes: {
      status: "warming",
      samples: 9,
      required_samples: 24,
      baseline_hours: 9,
      spikes: 0,
      rows: [],
      spark_hours: 48,
      note: "Collecting baseline",
    },
    signals: {
      rows: [
        {
          kind: "co_coverage",
          title: "AAPL and MSFT covered together",
          symbols: ["AAPL", "MSFT"],
          stories: 2,
          strength: 1,
          severity: "medium",
          evidence: [{ id: "p1", title: "Pair story", url: "https://news.example/p1" }],
        },
      ],
    },
    geography: {
      rows: [{ iso2: "US", stories: 4, mean_tone: -0.1 }],
      geocoded_stories: 8,
      total_stories: 12,
      geocoded_share: 0.667,
    },
    markets: {
      status: "ok",
      rows: [
        {
          keyword: "NVDA",
          question: "Will Nvidia close above 200?",
          implied_yes_pct: 62.5,
          volume: 120000,
          liquidity: 9000,
          end_date: "2027-01-31T00:00:00Z",
          slug: "nvda-200",
          source: "polymarket",
        },
      ],
      keywords: ["NVDA"],
      reason: null,
      note: "Market-implied odds from Polymarket public markets, not a forecast of record.",
    },
    rows: [],
    count: 1,
    ...overrides,
  };
}

function mockFunction(data: NSIGPayload | undefined, extra: Record<string, unknown> = {}) {
  useFunctionMock.mockReturnValue({
    state: data ? "ok" : "loading",
    data: data ? { code: "NSIG", status: data.status, data, metadata: {} } : undefined,
    error: undefined,
    refetch: vi.fn(),
    ...extra,
  });
}

beforeEach(() => {
  useFunctionMock.mockReset();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("NSIGPane", () => {
  it("shows a loading state before any payload arrives", () => {
    mockFunction(undefined);
    render(<NSIGPane code="NSIG" />);
    expect(screen.getByText("Loading signals")).toBeTruthy();
  });

  it("renders the trending board from the backend rows and names its source and as-of", () => {
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    expect(screen.getByText("NVDA")).toBeTruthy();
    expect(screen.getByText("+3")).toBeTruthy();
    expect(screen.getByText("+0.31")).toBeTruthy();
    expect(screen.getByText(/Source: Awareness story leads/)).toBeTruthy();
    expect(screen.getByText(/As of/)).toBeTruthy();
  });

  it("builds the trending board from the window stories with the shared aggregator", () => {
    mockFunction(
      payload({
        window_stories: [
          {
            id: "s1",
            title: "Nvidia guides higher",
            url: "https://news.example/s1",
            publisher: "Reuters",
            published_at: AS_OF,
            symbols: ["NVDA", "AMD"],
            sentiment: "positive",
            sentiment_score: 0.6,
          },
          {
            id: "s2",
            title: "Chip stocks dip",
            url: "https://news.example/s2",
            publisher: "Bloomberg",
            published_at: "2026-11-29T09:00:00+00:00",
            symbols: ["NVDA"],
            sentiment: "negative",
            sentiment_score: 0.2,
          },
          {
            id: "s3",
            title: "Unscored note",
            url: null,
            publisher: null,
            published_at: "2026-11-29T08:00:00+00:00",
            symbols: ["NVDA"],
            sentiment: "neutral",
            sentiment_score: null,
          },
        ],
        previous_counts: { NVDA: 1 },
      }),
    );
    render(<NSIGPane code="NSIG" />);
    const nvdaRow = screen.getByText("NVDA").closest("tr");
    expect(nvdaRow).not.toBeNull();
    // NVDA: three stories, change +2 against the previous count of 1, mean tone (0.6 - 0.2) / 2.
    expect(nvdaRow?.textContent).toContain("+2");
    expect(nvdaRow?.textContent).toContain("+0.20");
    expect(nvdaRow?.textContent).toContain("Nvidia guides higher");
    expect(screen.getByText(/A missing score is left out/)).toBeTruthy();
  });

  it("shows the change as a gap when the payload reports no previous counts", () => {
    mockFunction(
      payload({
        window_stories: [
          {
            id: "s1",
            title: "Only story",
            url: null,
            publisher: null,
            published_at: AS_OF,
            symbols: ["ARM"],
            sentiment: "positive",
            sentiment_score: 0.5,
          },
        ],
      }),
    );
    render(<NSIGPane code="NSIG" />);
    const armRow = screen.getByText("ARM").closest("tr");
    expect(armRow?.textContent).toContain("—");
    expect(screen.getByText(/Change is not reported for this window/)).toBeTruthy();
  });

  it("requests the selected window and the 200-story scan", () => {
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    const last = useFunctionMock.mock.calls.at(-1)?.[0] as {
      code: string;
      params: Record<string, unknown>;
    };
    expect(last.code).toBe("NSIG");
    expect(last.params).toEqual({ hours: 24, limit: 200 });
  });

  it("reports the spike baseline as warming instead of judging a spike", () => {
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Volume spikes" }));
    expect(screen.getByText("Collecting baseline")).toBeTruthy();
    expect(screen.getByText(/9 of 24 hours with stories/)).toBeTruthy();
    expect(
      screen.queryByRole("grid", { name: "Category volume against baseline" }),
    ).toBeNull();
  });

  it("shows a spike row with its z-score once the baseline is complete", () => {
    const spiking = payload({
      spikes: {
        status: "ok",
        samples: 30,
        required_samples: 24,
        baseline_hours: 30,
        spikes: 1,
        spark_hours: 48,
        rows: [
          {
            topic: "macro",
            last_hour: 12,
            baseline_mean: 1,
            baseline_std: 0,
            z_score: 11,
            spike: true,
            sparkline: [1, 2, 12],
          },
        ],
      },
    });
    mockFunction(spiking);
    render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Volume spikes" }));
    expect(screen.getByText("Spike")).toBeTruthy();
    expect(screen.getByText("11.00")).toBeTruthy();
  });

  it("lists cross-story signals with their evidence link", () => {
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Signals" }));
    const link = screen.getByRole("link", { name: "AAPL and MSFT covered together" });
    expect(link.getAttribute("href")).toBe("https://news.example/p1");
    expect(screen.getByText("100%")).toBeTruthy();
  });

  it("discloses the geocoded share on the geography tab", () => {
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Geography" }));
    expect(screen.getByText(/Geocoded 8 of 12 stories \(67%\)/)).toBeTruthy();
  });

  it("shows market-implied odds labelled as not a forecast", () => {
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Markets" }));
    expect(screen.getByText("62.5%")).toBeTruthy();
    expect(screen.getByText(/not a forecast of record/)).toBeTruthy();
  });

  it("names the missing provider state when Polymarket is down", () => {
    mockFunction(
      payload({
        markets: {
          status: "provider_unavailable",
          rows: [],
          keywords: ["NVDA"],
          reason: "NVDA: gamma down",
          note: "Market-implied odds from Polymarket public markets, not a forecast of record.",
        },
      }),
    );
    render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Markets" }));
    expect(screen.getByText("Prediction markets unavailable")).toBeTruthy();
    expect(screen.getByText("NVDA: gamma down")).toBeTruthy();
  });

  it("shows the empty window state instead of zeroed panels", () => {
    mockFunction(
      payload({
        status: "empty",
        stories_in_window: 0,
        trending: { rows: [], previous_window: true, note: null },
      }),
    );
    render(<NSIGPane code="NSIG" />);
    expect(screen.getByText("No stories in this window")).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("uses the awareness unavailable state when the provider is down", () => {
    mockFunction(
      payload({
        status: "provider_unavailable",
        reason: "awareness unreachable",
        trending: { rows: [], previous_window: true, note: null },
      }),
    );
    render(<NSIGPane code="NSIG" />);
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("states that a truncated scan gives lower bounds in the footer", () => {
    mockFunction(
      payload({ coverage_truncated: true, coverage_note: "Story limit reached" }),
    );
    render(<NSIGPane code="NSIG" />);
    expect(screen.getByText(/Story limit reached: counts are lower bounds/)).toBeTruthy();
  });

  it("persists the chosen view across mounts", () => {
    mockFunction(payload());
    const { unmount } = render(<NSIGPane code="NSIG" />);
    fireEvent.click(screen.getByRole("tab", { name: "Geography" }));
    unmount();
    mockFunction(payload());
    render(<NSIGPane code="NSIG" />);
    expect(screen.getByRole("tab", { name: "Geography", selected: true })).toBeTruthy();
  });
});
