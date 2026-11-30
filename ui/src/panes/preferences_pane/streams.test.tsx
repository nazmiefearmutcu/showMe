import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

const fetchStreamStatsMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return { ...actual, fetchStreamStats: fetchStreamStatsMock };
});

import { StreamsSection } from "./streams";

beforeEach(() => {
  fetchStreamStatsMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("StreamsSection backend topic diagnostics", () => {
  it("shows publishes, last publish, errors, last error and a PaneHealth state per topic", async () => {
    fetchStreamStatsMock.mockResolvedValue({
      channels: [
        {
          symbol: "BTCUSDT",
          subscribers: 2,
          last_price: 60000,
          source: "binance",
          status: "live",
          publish_count: 1500,
          last_tick_age_ms: 800,
          error_count: 0,
          last_error: null,
        },
        {
          symbol: "ETHUSDT",
          subscribers: 1,
          last_price: null,
          source: null,
          status: "reconnecting",
          publish_count: 12,
          last_tick_age_ms: 90_000,
          error_count: 3,
          last_error: "socket reset by peer",
        },
        // An older payload without the new fields: gaps, never zeros, and never LIVE.
        { symbol: "SOLUSDT", subscribers: 1, last_price: null, source: null },
      ],
    });
    render(<StreamsSection />);

    expect(await screen.findByText("1,500")).toBeInTheDocument();
    expect(screen.getByTestId("stream-state-BTCUSDT")).toHaveTextContent("LIVE");
    expect(screen.getByTestId("stream-state-ETHUSDT")).toHaveTextContent("DEGRADED");
    expect(screen.getByTestId("stream-state-SOLUSDT")).toHaveTextContent("DEGRADED");
    expect(screen.getByTestId("stream-last-publish-BTCUSDT")).toHaveTextContent("<1s ago");
    expect(screen.getByTestId("stream-last-publish-ETHUSDT")).toHaveTextContent("1m ago");
    expect(screen.getByTestId("stream-last-publish-SOLUSDT")).toHaveTextContent("never");
    expect(screen.getByTestId("stream-last-error-ETHUSDT")).toHaveTextContent(
      "socket reset by peer",
    );
    // SOL has no publish or error counter yet: both cells are gaps, not zeros.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
  });

  it("reports the empty state when there are no channels", async () => {
    fetchStreamStatsMock.mockResolvedValue({ channels: [] });
    render(<StreamsSection />);
    await waitFor(() =>
      expect(screen.getByText("no active stream channels")).toBeInTheDocument(),
    );
  });
});
