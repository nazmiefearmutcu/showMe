import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  quoteTopic,
  recordTopicPublish,
  resetDataHubInspector,
  setTopicSubscribers,
} from "@/lib/datahub-inspector";
import { DataHubInspector } from "./datahub-inspector";

beforeEach(() => {
  resetDataHubInspector();
});

afterEach(() => {
  cleanup();
  resetDataHubInspector();
});

const backend = {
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
  ],
  websocket: [
    {
      topic: "/ws/market-map",
      subscribers: 0,
      publish_count: 0,
      last_publish_age_ms: null,
      last_refresh_age_ms: 7_000,
      error_count: 2,
      last_error: "rejected: Origin not in allowlist",
      last_error_age_ms: 7_000,
    },
  ],
};

describe("DataHubInspector unified topic table", () => {
  it("lists client, stream and websocket rows with their origin", () => {
    setTopicSubscribers(quoteTopic("AAPL"), 1);
    render(<DataHubInspector backend={backend} />);

    expect(screen.getByText("quote:AAPL")).toBeInTheDocument();
    expect(screen.getByText("BTCUSDT")).toBeInTheDocument();
    expect(screen.getByText("/ws/market-map")).toBeInTheDocument();
    expect(screen.getByText("Client")).toBeInTheDocument();
    expect(screen.getByText("Stream")).toBeInTheDocument();
    expect(screen.getByText("WebSocket")).toBeInTheDocument();
    // The source detail shows beside the stream symbol.
    expect(screen.getByText("binance · last 60000")).toBeInTheDocument();
  });

  it("shows the websocket last refresh and the error age next to the last error", () => {
    render(<DataHubInspector backend={backend} />);

    expect(screen.getByTestId("ws-last-error-/ws/market-map")).toHaveTextContent(
      "rejected: Origin not in allowlist · 7s ago",
    );
    // The websocket row has a refresh age; the stream channel does not report one, so it is a gap.
    const refreshCells = screen
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.querySelectorAll("td")[5]?.textContent ?? "");
    expect(refreshCells.some((text) => text.includes("7s ago"))).toBe(true);
    expect(refreshCells.some((text) => text === "—")).toBe(true);
  });

  it("filters across origins by topic name", () => {
    setTopicSubscribers(quoteTopic("AAPL"), 1);
    render(<DataHubInspector backend={backend} />);

    fireEvent.change(screen.getByLabelText("Filter topics"), { target: { value: "ws/" } });
    expect(screen.queryByText("BTCUSDT")).toBeNull();
    expect(screen.queryByText("quote:AAPL")).toBeNull();
    expect(screen.getByText("/ws/market-map")).toBeInTheDocument();
  });

  it("sorts by the Errors column numerically", () => {
    recordTopicPublish(quoteTopic("AAPL"));
    render(<DataHubInspector backend={backend} />);

    fireEvent.click(screen.getByRole("button", { name: "Sort by Errors" }));
    const firstRow = screen.getAllByRole("row")[1];
    expect(firstRow?.textContent).toContain("/ws/market-map");
    expect(
      screen.getByRole("columnheader", { name: /Errors/ }).getAttribute("aria-sort"),
    ).toBe("descending");
  });

  it("says so when the backend does not report websocket endpoints", () => {
    render(<DataHubInspector backend={{ channels: [], websocket: undefined }} />);
    expect(screen.getByTestId("ws-topics-unavailable")).toBeInTheDocument();
    expect(screen.getByText("no active stream channels")).toBeInTheDocument();
  });

  it("names every source and an as-of time when backend rows are present", () => {
    render(<DataHubInspector backend={backend} />);
    expect(
      screen.getByText(/stream hub and websocket registry \(GET \/api\/stream\/stats\)/),
    ).toBeInTheDocument();
    expect(screen.getByText(/As of \d\d:\d\d:\d\d UTC/)).toBeInTheDocument();
  });
});

describe("DataHubInspector backend poll state", () => {
  it("says the backend rows come from the last good poll when a poll failed", () => {
    render(
      <DataHubInspector
        backend={{ ...backend, fetchedAtMs: Date.now() - 4_000, error: "HTTP 503" }}
      />,
    );
    const alert = screen.getByTestId("backend-poll-error");
    expect(alert.textContent).toContain("HTTP 503");
    expect(alert.textContent).toContain("last good poll");
  });

  it("states when the backend ages were measured", () => {
    render(<DataHubInspector backend={{ ...backend, fetchedAtMs: Date.now() }} />);
    expect(screen.queryByTestId("backend-poll-error")).toBeNull();
    expect(screen.getByText(/Backend ages are measured from its poll at \d\d:\d\d:\d\d UTC/)).toBeInTheDocument();
  });
});
