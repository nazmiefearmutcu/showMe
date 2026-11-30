import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FeedRowsPanel, feedRowsStateText } from "./FeedRowsPanel";
import type { FeedRowsBlock, SourceItem } from "./news-sources";

afterEach(() => {
  cleanup();
});

function item(title: string, label: "DEF" | "USR" = "USR"): SourceItem {
  return {
    title,
    link: `https://feeds.example/${encodeURIComponent(title)}`,
    summary: null,
    published_at: "2026-11-30T09:00:00+00:00",
    feed: "Local Desk",
    provenance: {
      kind: label === "USR" ? "user" : "builtin",
      label,
      source_id: "s1",
      source_name: "Local Desk",
      url: "https://feeds.example/rss.xml",
    },
  };
}

function block(extra: Partial<FeedRowsBlock> = {}): FeedRowsBlock {
  return {
    status: "ok",
    rows: [],
    count: 0,
    sources: [],
    as_of: "2026-11-30T10:00:00+00:00",
    note: "Feed items from your enabled sources, newest first. They are not ranked.",
    ...extra,
  };
}

describe("FeedRowsPanel", () => {
  it("lists feed items with their provenance and source name, newest first as the backend sends them", () => {
    render(
      <FeedRowsPanel
        block={block({
          rows: [item("Oil slips on supply"), item("Fed holds rates", "DEF")],
          count: 2,
        })}
      />,
    );
    expect(screen.getByRole("link", { name: "Oil slips on supply" })).toHaveAttribute(
      "href",
      expect.stringContaining("https://feeds.example/"),
    );
    expect(screen.getByText("USR")).toBeInTheDocument();
    expect(screen.getByText("DEF")).toBeInTheDocument();
    const titles = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(titles[0]).toContain("Oil slips on supply");
  });

  it("states that the items are not ranked and show no quality or importance", () => {
    render(<FeedRowsPanel block={block({ rows: [item("Oil slips")], count: 1 })} />);
    expect(screen.getByRole("note")).toHaveTextContent("not ranked");
    expect(screen.queryByText(/importance/i)).toBeNull();
    expect(screen.queryByText(/quality/i)).toBeNull();
  });

  it("says when no feed is enabled, and how to turn one on", () => {
    render(<FeedRowsPanel block={block({ status: "none_enabled", note: "" })} />);
    expect(screen.getByRole("note")).toHaveTextContent("No feed is enabled");
  });

  it("names the failing feeds when the enabled feeds return nothing", () => {
    render(
      <FeedRowsPanel
        block={block({
          status: "empty",
          sources: [
            {
              source_id: "a",
              name: "Desk A",
              provenance: "USR",
              ok: false,
              error: "HTTP 404",
              items: null,
              fetched_utc: null,
              cached: false,
            },
            {
              source_id: "b",
              name: "Desk B",
              provenance: "DEF",
              ok: true,
              error: null,
              items: 0,
              fetched_utc: null,
              cached: false,
            },
          ],
        })}
      />,
    );
    expect(screen.getByRole("note")).toHaveTextContent("Desk A (HTTP 404)");
    expect(screen.getByRole("note")).toHaveTextContent("1 of 2 feed(s) did not answer");
  });

  it("says the feeds are still loading when the block timed out, never that they are empty", () => {
    render(<FeedRowsPanel block={block({ status: "timed_out", rows: [] })} />);
    expect(screen.getByRole("note")).toHaveTextContent("still loading");
    expect(screen.getByRole("note")).not.toHaveTextContent("returned no items");
  });

  it("shows a not-loaded line when the pane has no block yet", () => {
    render(<FeedRowsPanel block={null} />);
    expect(screen.getByRole("status")).toHaveTextContent("have not loaded yet");
  });

  it("maps every status to a plain sentence", () => {
    expect(
      feedRowsStateText(
        block({ status: "error", note: "Enabled feeds could not be read: boom" }),
      ),
    ).toBe("Enabled feeds could not be read: boom");
    expect(feedRowsStateText(block({ status: "disabled" }))).toContain("not loaded");
  });

  it("says no item matches the search text, rather than showing an ok block with no rows", () => {
    const note = "No enabled-feed item matches “oil”.";
    render(<FeedRowsPanel block={block({ status: "no_match", rows: [], count: 0, note })} />);
    expect(screen.getByRole("note")).toHaveTextContent(note);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("note")).not.toHaveTextContent("newest first");
  });
});
