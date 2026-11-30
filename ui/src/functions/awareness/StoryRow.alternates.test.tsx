/**
 * The StoryRow expander lists alternate headlines: other publishers' items for the same story, never the
 * lead story itself (the row already shows it). Two are previewed; "Show all" reveals the rest.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoryRow } from "./StoryRow";
import type { NewsRow } from "./news-types";
import type { UseFunctionResult } from "@/lib/useFunction";

const detail = vi.hoisted(() => ({
  current: { state: "idle", refetch: () => undefined } as unknown,
}));
vi.mock("@/lib/useFunction", () => ({ useFunction: () => detail.current }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(() => Promise.resolve({ items: [], count: 0 })),
}));

afterEach(() => {
  cleanup();
  detail.current = { state: "idle", refetch: () => undefined };
});

const LEAD_ID = "lead";

function leadRow(): NewsRow {
  return {
    id: LEAD_ID,
    title: "Lead headline",
    url: "https://news.example/lead",
    publisher: "Lead Wire",
    publisher_tier: 1,
    published_at: "2026-11-29T10:00:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 60,
    quality_label: "standard",
    quality_score: 60,
    quality_reasons: [],
    story_id: "story-1",
    story_size: 4,
    is_paywalled: false,
  } as NewsRow;
}

function storyItem(id: string, title: string) {
  return {
    id,
    title,
    publisher_name: `Pub ${id}`,
    publisher_tier: 2,
    url: `https://news.example/${id}`,
    published_at: "2026-11-29T10:05:00Z",
    quality_label: "standard" as const,
  };
}

function setDetail(items: unknown[]) {
  detail.current = {
    state: "ok",
    refetch: () => undefined,
    data: { data: { status: "ok", rows: [], story: { id: "story-1", items } } },
  } as UseFunctionResult<unknown>;
}

describe("StoryRow alternate headlines", () => {
  it("never lists the lead story as an alternate, so the preview shows two other headlines", () => {
    setDetail([
      storyItem(LEAD_ID, "Lead headline"),
      storyItem("a", "Alternate one"),
      storyItem("b", "Alternate two"),
      storyItem("c", "Alternate three"),
    ]);
    render(<StoryRow row={leadRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "+3 sources ▾" }));
    const group = screen.getByRole("group", { name: /Other sources for Lead headline/ });
    expect(group.querySelectorAll(".aw-corro__title")).toHaveLength(2);
    expect(screen.getByText("Alternate one")).toBeTruthy();
    expect(screen.getByText("Alternate two")).toBeTruthy();
    expect(screen.queryByText("Alternate three")).toBeNull();
    // The lead appears once, in the row headline, and not again in the expander.
    expect(group.textContent).not.toContain("Lead headline");
    expect(screen.getByRole("button", { name: "Show all 3 sources" })).toBeTruthy();
  });

  it("says no other sources came back when the story holds only the lead", () => {
    setDetail([storyItem(LEAD_ID, "Lead headline")]);
    render(<StoryRow row={leadRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "+3 sources ▾" }));
    expect(screen.getByText("No other sources returned for this story.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show (all|fewer) sources/ })).toBeNull();
  });
});
