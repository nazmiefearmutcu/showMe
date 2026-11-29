import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryRow } from "./StoryRow";
import { resetMonitorStoreForTests } from "./monitors";
import type { NewsRow } from "./news-types";
import type { UseFunctionResult } from "@/lib/useFunction";

const idle: UseFunctionResult<unknown> = { state: "idle", refetch: () => undefined };
const sidecarFetch = vi.fn();

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));
vi.mock("@/lib/useFunction", () => ({ useFunction: () => idle }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

function makeRow(id: string): NewsRow {
  return {
    id,
    title: `Story ${id}`,
    url: `https://news.example/${id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-29T09:14:00Z",
    summary: null,
    excerpt: null,
    language: "en",
    content_type: "news",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "standard",
    quality_score: 60,
    quality_reasons: [],
    story_id: null,
    story_size: 1,
    is_paywalled: false,
  } as NewsRow;
}

const STATE = {
  monitors: [
    {
      id: "aaaaaaaaaaaa",
      label: "Central banks",
      keywords: ["fed"],
      color: "warn",
      enabled: true,
      created_utc: "2026-11-29T09:00:00+00:00",
      updated_utc: "2026-11-29T09:00:00+00:00",
    },
  ],
  watches: 1,
  hits: {
    hit1: [
      {
        monitor_id: "aaaaaaaaaaaa",
        label: "Central banks",
        color: "warn",
        matched: ["fed"],
        hit_utc: "2026-11-29T10:15:00+00:00",
      },
    ],
  },
  hit_stories: 1,
  window_hours: 24,
  last_scan_utc: null,
  as_of: "2026-11-29T10:17:00+00:00",
  settings: { monitor_hits: true, critical: true, volume_spikes: true, max_age_hours: 1 },
};

describe("StoryRow keyword watch stripe", () => {
  beforeEach(() => {
    sidecarFetch.mockReset();
    sidecarFetch.mockResolvedValue(STATE);
    resetMonitorStoreForTests();
  });
  afterEach(() => cleanup());

  it("gives a matching row a stripe in its watch colour and says so", async () => {
    render(<StoryRow row={makeRow("hit1")} code="TOP" />);
    await waitFor(() =>
      expect(screen.getByRole("article").getAttribute("data-watch-hits")).toBe("1"),
    );
    const article = screen.getByRole("article");
    expect(article.getAttribute("title")).toBe("Watch: Central banks");
    expect(article.style.boxShadow).toContain("var(--warn)");
  });

  it("leaves a row without a match plain", async () => {
    render(<StoryRow row={makeRow("plain")} code="TOP" />);
    await waitFor(() => expect(sidecarFetch).toHaveBeenCalled());
    const article = screen.getByRole("article");
    expect(article.getAttribute("data-watch-hits")).toBe("0");
    expect(article.style.boxShadow).toBe("");
    expect(article.getAttribute("title")).toBeNull();
  });
});
