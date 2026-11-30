import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedBanner } from "./FeedBanner";
import type { NewsRow } from "./news-types";

function row(id: string, over: Partial<NewsRow> = {}): NewsRow {
  return {
    id,
    title: `Story ${id}`,
    url: `https://news.example/${id}`,
    publisher: "Wire",
    publisher_tier: 2,
    published_at: "2026-11-29T10:00:00Z",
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

describe("FeedBanner dismissal", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("stays dismissed for the same lead story after the pane remounts", () => {
    const rows = [row("lead", { importance: 92, title: "Central bank moves" })];
    const first = render(<FeedBanner rows={rows} windowLabel="24h" available />);
    expect(screen.getByText("Central bank moves")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    first.unmount();

    render(<FeedBanner rows={rows} windowLabel="24h" available />);
    expect(screen.queryByText("Central bank moves")).toBeNull();
  });

  it("comes back when a different story leads", () => {
    const first = render(
      <FeedBanner
        rows={[row("a", { importance: 90, title: "First lead" })]}
        windowLabel="24h"
        available
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    first.unmount();

    render(
      <FeedBanner
        rows={[row("b", { importance: 95, title: "Newer lead" })]}
        windowLabel="24h"
        available
      />,
    );
    expect(screen.getByText("Newer lead")).toBeTruthy();
  });

  it("still dismisses for the render when session storage is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    render(
      <FeedBanner
        rows={[row("x", { importance: 90, title: "Blocked lead" })]}
        windowLabel="24h"
        available
      />,
    );
    expect(screen.getByText("Blocked lead")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Blocked lead")).toBeNull();
  });
});

describe("FeedBanner loading and empty states", () => {
  it("says nothing while no stories are loaded, so no critical claim is made about zero rows", () => {
    const { container } = render(<FeedBanner rows={[]} windowLabel="24h" available />);
    expect(container.textContent).toBe("");
    expect(screen.queryByText(/No critical stories/)).toBeNull();
  });
});

describe("FeedBanner meta line", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
  });

  it("shows no placeholder when the lead has no publisher or time", () => {
    const rows = [row("lead", { importance: 92, publisher: undefined, published_at: undefined })];
    const { container } = render(<FeedBanner rows={rows} windowLabel="24h" available />);
    const meta = container.querySelector(".aw-banner__meta");
    expect(meta).toBeNull();
    expect(container.textContent).not.toContain("--:--");
  });

  it("names the publisher and the UTC time when both are known", () => {
    const rows = [row("lead", { importance: 92, publisher: "Reuters", published_at: "2026-11-29T10:05:00Z" })];
    const { container } = render(<FeedBanner rows={rows} windowLabel="24h" available />);
    expect(container.querySelector(".aw-banner__meta")?.textContent).toMatch(/^Reuters, 10:05 UTC/);
  });
});

