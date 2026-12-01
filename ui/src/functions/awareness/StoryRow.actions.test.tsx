import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryRow } from "./StoryRow";
import type { Bookmarks } from "./bookmarks";
import type { NewsRow } from "./news-types";
import type { UseFunctionResult } from "@/lib/useFunction";
import type { NewsPayload } from "./news-types";

const saveTextFileMock = vi.fn((_filename: string, _text: string) => true);
const idle: UseFunctionResult<NewsPayload> = { state: "idle", refetch: () => undefined };

vi.mock("@/lib/useFunction", () => ({ useFunction: () => idle }));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));
vi.mock("./article-actions", async (orig) => ({
  ...(await orig<typeof import("./article-actions")>()),
  saveTextFile: (...args: [string, string]) => saveTextFileMock(...args),
}));

function makeRow(overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id: "n1",
    title: "Chip export rules tighten",
    url: "https://news.example/chips",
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

function stubBookmarks(over: Partial<Bookmarks> = {}): Bookmarks {
  return {
    loaded: true,
    error: null,
    count: 0,
    items: [],
    isSaved: () => false,
    toggle: vi.fn(async () => true),
    ...over,
  } as Bookmarks;
}

describe("StoryRow row actions", () => {
  beforeEach(() => {
    saveTextFileMock.mockClear();
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn(async () => undefined) },
    });
  });
  afterEach(() => cleanup());

  it("copies the headline from the row without opening the drawer", () => {
    const onOpenDrawer = vi.fn();
    render(<StoryRow row={makeRow()} code="TOP" onOpenDrawer={onOpenDrawer} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy headline" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("Chip export rules tighten");
    expect(onOpenDrawer).not.toHaveBeenCalled();
  });

  it("saves the story as Markdown under a slug of its headline", () => {
    render(<StoryRow row={makeRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "Save as Markdown" }));
    expect(saveTextFileMock).toHaveBeenCalledTimes(1);
    const [filename, text] = saveTextFileMock.mock.calls[0];
    expect(filename).toBe("chip-export-rules-tighten.md");
    expect(text.startsWith("# Chip export rules tighten")).toBe(true);
  });

  it("uses its own reading list when the pane passes none (one Bookmark control per row)", () => {
    render(<StoryRow row={makeRow()} code="CN" />);
    expect(screen.getAllByRole("button", { name: /ookmark/ })).toHaveLength(1);
  });

  it("bookmarks the row through the shared reading list and reflects the saved state", () => {
    const bookmarks = stubBookmarks();
    render(<StoryRow row={makeRow()} code="TOP" bookmarks={bookmarks} />);
    fireEvent.click(screen.getByRole("button", { name: "Bookmark story" }));
    expect(bookmarks.toggle).toHaveBeenCalledWith(expect.objectContaining({ id: "n1" }));
  });

  it("shows the saved state as pressed", () => {
    render(
      <StoryRow
        row={makeRow()}
        code="TOP"
        bookmarks={stubBookmarks({ isSaved: () => true })}
      />,
    );
    const button = screen.getByRole("button", { name: "Remove bookmark" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  it("disables Bookmark for a story without a safe web link", () => {
    render(
      <StoryRow
        row={makeRow({ url: "javascript:alert(1)", link: null })}
        code="TOP"
        bookmarks={stubBookmarks()}
      />,
    );
    const button = screen.getByRole("button", { name: "Bookmark story" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
