import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoryRow } from "./StoryRow";
import type { NewsRow } from "./news-types";
import type { UseFunctionResult } from "@/lib/useFunction";
import type { NewsPayload } from "./news-types";

const idle: UseFunctionResult<NewsPayload> = { state: "idle", refetch: () => undefined };

vi.mock("@/lib/useFunction", () => ({ useFunction: () => idle }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

function makeRow(overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id: "g1",
    title: "Port strike widens",
    url: "https://news.example/port",
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-08T09:14:00Z",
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
    ...overrides,
  } as NewsRow;
}

describe("StoryRow geo dot", () => {
  afterEach(() => cleanup());

  it("names the placed country on the dot", () => {
    render(<StoryRow row={makeRow({ countries: ["DE"] })} code="TOP" />);
    expect(screen.getByRole("img", { name: "Located: Germany" })).toBeInTheDocument();
  });

  it("marks a coordinate-only story as located at coordinates", () => {
    render(<StoryRow row={makeRow({ lat: 51.5, lon: -0.1 })} code="TOP" />);
    expect(screen.getByRole("img", { name: "Located at coordinates" })).toBeInTheDocument();
  });

  it("shows no dot for a story the feed does not place", () => {
    render(<StoryRow row={makeRow()} code="TOP" />);
    expect(screen.queryByRole("img", { name: /Located/ })).toBeNull();
  });
});
