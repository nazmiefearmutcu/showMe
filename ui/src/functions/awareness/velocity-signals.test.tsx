import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedBanner } from "./FeedBanner";
import { SignalList } from "./SignalList";
import { VelocityChip } from "./VelocityChip";
import type { NewsRow, NewsSignal, SignalsMeta } from "./news-types";

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(() => Promise.resolve({ items: [], count: 0 })),
}));

afterEach(() => cleanup());

function row(id: string, overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id,
    title: `Headline ${id}`,
    url: `https://news.example/${id}`,
    publisher: "Reuters",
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
    quality_label: "premium",
    quality_score: 80,
    quality_reasons: [],
    story_id: `story-${id}`,
    story_size: 1,
    is_paywalled: false,
    ...overrides,
  } as NewsRow;
}

const META: SignalsMeta = {
  velocity_available: true,
  velocity_reason: null,
  as_of: "2026-11-29T10:30:00Z",
  methodology: "Velocity compares the last hour with the hour before.",
  wire_items: 42,
};

describe("VelocityChip", () => {
  it("renders nothing when the story has no wire history (never a zero)", () => {
    const { container } = render(<VelocityChip velocity={null} />);
    expect(container.textContent).toBe("");
  });

  it("names the trend and the two counts for screen readers", () => {
    render(
      <VelocityChip velocity={{ trend: "rising", recent: 4, prior: 1, window_min: 60 }} />,
    );
    const chip = screen.getByLabelText(
      /Rising velocity: 4 wire items in the last hour, 1 in the hour before/,
    );
    expect(chip.className).toContain("aw-vel--rising");
    expect(chip.textContent).toContain("4/1");
  });

  it("shows falling and stable with their own classes", () => {
    const { rerender } = render(
      <VelocityChip velocity={{ trend: "falling", recent: 0, prior: 2, window_min: 60 }} />,
    );
    expect(document.querySelector(".aw-vel--falling")).not.toBeNull();
    rerender(
      <VelocityChip velocity={{ trend: "stable", recent: 2, prior: 2, window_min: 60 }} />,
    );
    expect(document.querySelector(".aw-vel--stable")).not.toBeNull();
  });
});

describe("SignalList", () => {
  it("lists ranked signals and opens the row that holds the evidence", () => {
    const onOpen = vi.fn();
    const rows = [row("a"), row("b")];
    const signals: NewsSignal[] = [
      {
        kind: "triangulation",
        severity: 15,
        label: "Same story at 3 sources",
        title: "Headline b",
        evidence: ["b"],
        story_id: "story-b",
        published_at: null,
      },
    ];
    render(
      <SignalList
        signals={signals}
        meta={META}
        rows={rows}
        onOpen={onOpen}
        loadedCount={2}
      />,
    );
    expect(screen.getByText("Triangulation")).toBeTruthy();
    expect(screen.getByText("Same story at 3 sources")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open story" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0][0].id).toBe("b");
  });

  it("does not offer Open when the evidence is outside the current view", () => {
    const signals: NewsSignal[] = [
      {
        kind: "keyword_spike",
        severity: 24,
        label: "'tariff' in 3 stories in the last hour (was 1)",
        title: "tariff",
        evidence: ["gone-1", "gone-2"],
        story_id: null,
        published_at: null,
      },
    ];
    render(
      <SignalList
        signals={signals}
        meta={META}
        rows={[row("a")]}
        onOpen={() => undefined}
        loadedCount={1}
      />,
    );
    expect(screen.queryByRole("button", { name: "Open story" })).toBeNull();
    expect(screen.getByText("2 evidence")).toBeTruthy();
  });

  it("says plainly when there are no signals among the loaded stories", () => {
    render(<SignalList signals={[]} meta={META} rows={[]} loadedCount={7} />);
    expect(
      screen.getByText("No cross-story signals among the 7 loaded stories."),
    ).toBeTruthy();
  });

  it("names why velocity is missing and keeps the other signals", () => {
    render(
      <SignalList
        signals={[]}
        meta={{ ...META, velocity_available: false, velocity_reason: "awareness is down" }}
        rows={[]}
        loadedCount={0}
      />,
    );
    expect(screen.getByRole("note").textContent).toContain(
      "Velocity unavailable: awareness is down.",
    );
  });

  it("discloses the method on demand", () => {
    render(<SignalList signals={[]} meta={META} rows={[]} loadedCount={1} />);
    expect(screen.queryByText(META.methodology, { exact: false })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "How signals are computed" }));
    expect(screen.getByText(META.methodology, { exact: false })).toBeTruthy();
    expect(screen.getByText(/Wire items counted: 42/)).toBeTruthy();
  });
});

describe("FeedBanner open", () => {
  const critical = row("lead", { importance: 91 });

  it("opens the story drawer for the lead when onOpen is given", () => {
    const onOpen = vi.fn();
    render(
      <FeedBanner rows={[critical]} windowLabel="48h window" available onOpen={onOpen} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open story" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "lead" }));
    expect(screen.getByRole("button", { name: "Article" })).toBeTruthy();
  });

  it("keeps the article-only Open when no drawer handler is given", () => {
    render(<FeedBanner rows={[critical]} windowLabel="48h window" available />);
    expect(screen.queryByRole("button", { name: "Open story" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("states that nothing is critical instead of hiding", () => {
    render(
      <FeedBanner
        rows={[row("calm", { importance: 40 })]}
        windowLabel="48h window"
        available
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("No critical stories");
  });
});
