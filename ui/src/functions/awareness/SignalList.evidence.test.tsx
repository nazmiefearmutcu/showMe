import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignalList } from "./SignalList";
import type { NewsRow, NewsSignal } from "./news-types";

afterEach(() => cleanup());

function row(id: string, title: string): NewsRow {
  return {
    id,
    title,
    publisher: `Pub ${id}`,
    publisher_tier: 1,
    published_at: "2026-11-28T10:00:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
  } as NewsRow;
}

const meta = {
  velocity_available: true,
  velocity_reason: null,
  as_of: "2026-11-28T10:00:00Z",
  methodology: "Test methodology.",
  wire_items: 4,
};

describe("SignalList evidence", () => {
  it("lists the evidence headlines that are in view and opens the one clicked", () => {
    const onOpen = vi.fn();
    const signal: NewsSignal = {
      kind: "triangulation",
      severity: 80,
      label: "3 publishers",
      title: "Chip rules",
      evidence: ["a", "b", "c", "d"],
      story_id: null,
      published_at: null,
    };
    const rows = [
      row("a", "Alpha"),
      row("b", "Beta"),
      row("c", "Gamma"),
      row("d", "Delta"),
    ];
    render(
      <SignalList
        signals={[signal]}
        meta={meta}
        rows={rows}
        onOpen={onOpen}
        loadedCount={4}
      />,
    );
    const list = screen.getByRole("list", { name: "Evidence stories" });
    expect(list.querySelectorAll("button")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Beta" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }));
    expect(screen.getByText("1 more in this view")).toBeInTheDocument();
  });

  it("says how many evidence stories are not in the current view, never inventing one", () => {
    const signal: NewsSignal = {
      kind: "keyword_spike",
      severity: 60,
      label: "tariff",
      title: null,
      evidence: ["gone-1", "gone-2"],
      story_id: null,
      published_at: null,
    };
    render(
      <SignalList
        signals={[signal]}
        meta={meta}
        rows={[row("x", "Only visible")]}
        onOpen={() => undefined}
        loadedCount={1}
      />,
    );
    expect(screen.getByText("2 evidence stories not in this view.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open story" })).toBeNull();
  });
});
