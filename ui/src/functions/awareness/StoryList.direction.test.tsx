import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryList } from "./StoryList";
import type { NewsRow } from "./news-types";

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({ state: "idle", refetch: () => undefined }),
}));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (selector: (s: { setFocusedTarget: () => void }) => unknown) =>
    selector({ setFocusedTarget: () => undefined }),
}));

function row(id: string, title: string): NewsRow {
  return {
    id,
    title,
    url: `https://news.example/${id}`,
    publisher: "Wire",
    publisher_tier: 2,
    published_at: "2026-11-08T09:14:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 40,
    quality_label: "standard",
    quality_score: 50,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
  } as NewsRow;
}

const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StoryList reading direction", () => {
  const rows = [row("a", "مرحبا بالعالم"), row("b", "Fed holds rates")];

  it("auto sets rtl on the Arabic headline only", () => {
    render(<StoryList rows={rows} code="NI" ariaLabel="News" />);
    const headlines = screen.getAllByRole("button", { name: /مرحبا|Fed holds/ });
    expect(headlines[0]).toHaveAttribute("dir", "rtl");
    expect(headlines[1]).toHaveAttribute("dir", "ltr");
  });

  it("the override forces the whole list and is saved for the pane", () => {
    render(<StoryList rows={rows} code="NI" ariaLabel="News" />);
    fireEvent.click(screen.getByRole("button", { name: "LTR" }));
    const headlines = screen.getAllByRole("button", { name: /مرحبا|Fed holds/ });
    expect(headlines[0]).toHaveAttribute("dir", "ltr");
    expect(store.get("aw.dir.NI")).toBe("ltr");
  });

  it("restores a saved override on the next mount", () => {
    store.set("aw.dir.NI", "rtl");
    render(<StoryList rows={rows} code="NI" ariaLabel="News" />);
    const headlines = screen.getAllByRole("button", { name: /Fed holds|مرحبا/ });
    expect(headlines.every((h) => h.getAttribute("dir") === "rtl")).toBe(true);
  });
});
