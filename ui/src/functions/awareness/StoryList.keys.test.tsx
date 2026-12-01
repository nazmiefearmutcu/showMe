import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UseFunctionResult } from "@/lib/useFunction";
import type { Bookmarks } from "./bookmarks";
import type { NewsPayload, NewsRow } from "./news-types";
import { StoryList } from "./StoryList";

const idle: UseFunctionResult<NewsPayload> = { state: "idle", refetch: () => undefined };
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
    publisher: "Wire",
    publisher_tier: 1,
    published_at: "2026-11-08T09:14:00Z",
    summary: null,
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
  } as unknown as NewsRow;
}

function stub(loaded: boolean): Bookmarks & { toggle: ReturnType<typeof vi.fn> } {
  return {
    loaded,
    error: null,
    count: 0,
    items: [],
    isSaved: () => false,
    toggle: vi.fn(async () => true),
  };
}

afterEach(() => cleanup());

describe("StoryList b key", () => {
  it("bookmarks the focused row once the reading list has loaded", () => {
    const bookmarks = stub(true);
    const { container } = render(
      <StoryList
        rows={[makeRow("a"), makeRow("b")]}
        code="TOP"
        ariaLabel="test"
        bookmarks={bookmarks}
      />,
    );
    const row = container.querySelector<HTMLElement>('[data-row-index="1"]');
    expect(row).not.toBeNull();
    fireEvent.keyDown(row as HTMLElement, { key: "b" });
    expect(bookmarks.toggle).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }));
  });

  it("does not toggle before the reading list is loaded, so a saved story is not added twice", () => {
    const bookmarks = stub(false);
    const { container } = render(
      <StoryList rows={[makeRow("a")]} code="TOP" ariaLabel="test" bookmarks={bookmarks} />,
    );
    const row = container.querySelector<HTMLElement>('[data-row-index="0"]');
    fireEvent.keyDown(row as HTMLElement, { key: "b" });
    expect(bookmarks.toggle).not.toHaveBeenCalled();
  });

  it("ignores b when the pane has no reading list", () => {
    const { container } = render(
      <StoryList rows={[makeRow("a")]} code="CN" ariaLabel="test" />,
    );
    const row = container.querySelector<HTMLElement>('[data-row-index="0"]');
    expect(() => fireEvent.keyDown(row as HTMLElement, { key: "b" })).not.toThrow();
  });
});
