import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AwarenessUnavailable } from "./AwarenessUnavailable";
import { ProviderHealthStrip } from "./ProviderHealthStrip";

const NOW = Date.parse("2026-11-08T12:00:00Z");

describe("ProviderHealthStrip", () => {
  it("warns when a provider has never collected data", () => {
    render(<ProviderHealthStrip providers={[{ provider: "econ.test", status: "never" }]} />);
    expect(screen.getByRole("status")).toHaveTextContent("econ.test not collected yet");
    expect(screen.getByRole("status").className).toContain("aw-health--warn");
  });
  it("shows feed counts and the last update when everything is fresh", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        feedHealth={{ ok: 84, degraded: 0, down: 0 }}
        providers={[{ provider: "news.feeds", status: "ok", last_ok_at: "2026-11-08T11:58:00Z" }]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("84 feeds fresh");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Most recent successful fetch of any provider 11:58 UTC",
    );
  });

  it("switches to the warn variant and names the failing provider with its own last good fetch", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        providers={[
          { provider: "econ.nasdaq", status: "ok", last_ok_at: "2026-11-08T11:30:00Z" },
          { provider: "econ.forexfactory", status: "down", last_error: "429 rate limited", last_ok_at: "2026-11-08T11:00:00Z" },
        ]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip.className).toContain("aw-health--warn");
    expect(strip).toHaveTextContent("econ.forexfactory failing: 429 rate limited (last good 11:00 UTC, 60 min ago)");
    expect(strip).not.toHaveTextContent("11:30");
  });

  it("does not show a global fresh timestamp for a failing provider with no successful fetch", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        providers={[
          { provider: "corp.nasdaq", status: "down", last_ok_at: "2026-11-07T12:55:00Z" },
          { provider: "corp.kap", status: "ok", last_ok_at: "2026-11-08T11:59:00Z" },
        ]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip).toHaveTextContent("corp.nasdaq failing (last good 12:55 UTC, 1385 min ago)");
    expect(strip).not.toHaveTextContent("11:59");
  });

  it("says when the failing provider never had a successful fetch", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        providers={[
          { provider: "econ.forexfactory", status: "down", last_error: "429" },
          { provider: "news.feeds", status: "ok", last_ok_at: "2026-11-08T11:59:00Z" },
        ]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("econ.forexfactory failing: 429 (no successful fetch on record)");
  });
});

describe("ProviderHealthStrip relied providers", () => {
  const YAHOO_DOWN = { provider: "corp.yahoo", status: "down" as const, last_error: "429 no usable crumb" };
  const NASDAQ_DOWN = { provider: "corp.nasdaq", status: "down" as const, last_ok_at: "2026-11-08T10:00:00Z" };
  const ZACKS_OK = { provider: "corp.zacks", status: "ok" as const, last_ok_at: "2026-11-08T11:58:00Z" };

  it("a down provider that backs no row is a muted coverage note, not the warning", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        providers={[ZACKS_OK, YAHOO_DOWN]}
        relied={[
          { provider: "corp.zacks", backs_rows: true },
          { provider: "corp.yahoo", backs_rows: false },
        ]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip.className).not.toContain("aw-health--warn");
    expect(screen.getByTestId("aw-health-coverage")).toHaveTextContent("corp.yahoo is down; no row here comes from it");
  });

  it("a provider the function does not rely on never warns", () => {
    render(<ProviderHealthStrip nowMs={NOW} providers={[ZACKS_OK, YAHOO_DOWN]} relied={[{ provider: "corp.zacks", backs_rows: true }]} />);
    expect(screen.getByRole("status").className).not.toContain("aw-health--warn");
  });

  it("a down relied provider that backs rows still warns", () => {
    render(
      <ProviderHealthStrip nowMs={NOW} providers={[NASDAQ_DOWN, ZACKS_OK]} relied={[{ provider: "corp.nasdaq", backs_rows: true }]} />,
    );
    const strip = screen.getByRole("status");
    expect(strip.className).toContain("aw-health--warn");
    expect(strip).toHaveTextContent("corp.nasdaq failing");
  });
});

describe("ProviderHealthStrip long errors", () => {
  it("caps a long provider error to one short line and keeps the full text in the title", () => {
    const long = `FetchError: ERR https://api.example.org/doc: all queries failed: ${"429 rate limited; ".repeat(20)}`;
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        providers={[{ provider: "sent.gdelt_tone", status: "degraded", last_error: long, last_ok_at: "2026-11-08T11:00:00Z" }]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip.textContent!.length).toBeLessThan(260);
    expect(strip).toHaveTextContent("…");
    expect(strip.querySelector("[title]")?.getAttribute("title")).toBe(long);
  });
});

describe("ProviderHealthStrip datasets", () => {
  it("lists fresh datasets with the age of their newest row", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        datasets={[{ dataset: "news", status: "fresh", newest_at: "2026-11-08T11:56:00Z" }]}
        providers={[{ provider: "news.feeds", status: "ok", last_ok_at: "2026-11-08T11:58:00Z" }]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip.className).not.toContain("aw-health--warn");
    expect(screen.getByTestId("aw-health-datasets")).toHaveTextContent("news fresh (newest 4 min ago)");
  });

  it("warns with the dataset's own reason and newest row when a dataset is stale, even if every provider is ok", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        datasets={[
          { dataset: "econ", status: "stale", reason: "no new rows for 6 h", newest_at: "2026-11-08T06:00:00Z" },
          { dataset: "corp", status: "fresh", newest_at: "2026-11-08T11:00:00Z" },
        ]}
        providers={[{ provider: "econ.mql5", status: "ok", last_ok_at: "2026-11-08T11:58:00Z" }]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip.className).toContain("aw-health--warn");
    expect(screen.getByTestId("aw-health-dataset")).toHaveTextContent(
      "econ data stale: no new rows for 6 h (newest 06:00 UTC, 360 min ago)",
    );
  });

  it("shows both the dataset problem and the failing provider", () => {
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        datasets={[{ dataset: "corp", status: "down", reason: "all corporate providers failing" }]}
        providers={[{ provider: "corp.yahoo", status: "down", last_error: "429" }]}
      />,
    );
    const strip = screen.getByRole("status");
    expect(strip).toHaveTextContent("corp data down: all corporate providers failing");
    expect(strip).toHaveTextContent("corp.yahoo failing: 429 (no successful fetch on record)");
  });
});

describe("ProviderHealthStrip news language models", () => {
  const FRESH_NEWS = { dataset: "news", status: "fresh", newest_at: "2026-11-08T11:56:00Z" };
  const DEGRADED = {
    pipeline: "ready",
    sentiment: { requested: "auto", active: "lexicon:aw-fin-1", fallback: true, fallback_reason: "OSError: no network" },
    learned: { state: "unavailable", error: "OSError: no network" },
    degraded: true,
    reasons: [
      { code: "sentiment_fallback", message: "sentiment from lexicon fallback: FinBERT not loaded (OSError: no network)" },
      { code: "learned_unavailable", message: "learned relevance models unavailable: OSError: no network" },
    ],
  };

  it("warns with Awareness's own message when the models are degraded, even if the news is fresh", () => {
    render(<ProviderHealthStrip nowMs={NOW} datasets={[{ ...FRESH_NEWS, nlp: DEGRADED }]} />);
    const strip = screen.getByRole("status");
    expect(strip.className).toContain("aw-health--warn");
    expect(screen.getByTestId("aw-health-nlp")).toHaveTextContent(
      "sentiment from lexicon fallback: FinBERT not loaded (OSError: no network) (+1 more)",
    );
    expect(screen.getByTestId("aw-health-nlp").getAttribute("title")).toContain("learned relevance models unavailable");
  });

  it("shows a muted loading note while the models load on a first run", () => {
    const building = { pipeline: "building", sentiment: { active: null, fallback: false }, learned: { state: "not_loaded" }, degraded: false, reasons: [] };
    render(<ProviderHealthStrip nowMs={NOW} datasets={[{ ...FRESH_NEWS, nlp: building }]} />);
    const strip = screen.getByRole("status");
    expect(strip.className).not.toContain("aw-health--warn");
    expect(screen.getByTestId("aw-health-nlp-loading")).toHaveTextContent(
      "News language models are loading; sentiment and relevance scores follow",
    );
  });

  it("keeps the loading note next to a stale-dataset warning", () => {
    const building = { pipeline: "building", degraded: false, reasons: [] };
    render(
      <ProviderHealthStrip
        nowMs={NOW}
        datasets={[{ dataset: "news", status: "stale", reason: "no new rows for 3 h", nlp: building }]}
      />,
    );
    expect(screen.getByRole("status").className).toContain("aw-health--warn");
    expect(screen.getByTestId("aw-health-dataset")).toHaveTextContent("news data stale");
    expect(screen.getByTestId("aw-health-nlp-loading")).toBeInTheDocument();
  });

  it("says nothing about the models when they are ready or not reported", () => {
    const ready = { pipeline: "ready", sentiment: { active: "finbert:ProsusAI/finbert", fallback: false }, learned: { state: "ready" }, degraded: false, reasons: [] };
    const { unmount } = render(<ProviderHealthStrip nowMs={NOW} datasets={[{ ...FRESH_NEWS, nlp: ready }]} />);
    expect(screen.queryByTestId("aw-health-nlp")).toBeNull();
    expect(screen.queryByTestId("aw-health-nlp-loading")).toBeNull();
    unmount();
    render(<ProviderHealthStrip nowMs={NOW} datasets={[{ ...FRESH_NEWS, nlp: null }]} />);
    expect(screen.getByRole("status").className).not.toContain("aw-health--warn");
  });
});

describe("AwarenessUnavailable", () => {
  it("renders the verbatim reason, never rows, and retries", () => {
    const retry = vi.fn();
    render(<AwarenessUnavailable reason="awareness service is not running at http://127.0.0.1:8086" onRetry={retry} subject="news" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Awareness service is not running");
    expect(screen.getByText(/127\.0\.0\.1:8086/)).toBeInTheDocument();
    screen.getByRole("button", { name: "Retry" }).click();
    expect(retry).toHaveBeenCalledOnce();
  });
});
