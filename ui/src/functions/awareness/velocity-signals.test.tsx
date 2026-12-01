import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedBanner } from "./FeedBanner";
import { sortRows } from "./feed-model";
import { StoryRow } from "./StoryRow";
import { SignalList } from "./SignalList";
import { VelocityChip } from "./VelocityChip";
import type { NewsPayload, NewsRow, NewsSignal, SignalsMeta } from "./news-types";
import type { UseFunctionResult } from "@/lib/useFunction";

// Story detail for the StoryRow expander: each test sets what the detail call returns.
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

describe("importance sort: velocity tie-break", () => {
  const at = (id: string, velocity: NewsRow["velocity"], over: Partial<NewsRow> = {}) =>
    row(id, { importance: 70, velocity, ...over });
  const rising = { trend: "rising" as const, recent: 5, prior: 1, window_min: 60 };
  const falling = { trend: "falling" as const, recent: 1, prior: 3, window_min: 60 };
  const stable = { trend: "stable" as const, recent: 2, prior: 2, window_min: 60 };

  it("orders equal importance by net velocity, rising first", () => {
    const rows = [at("fall", falling), at("rise", rising), at("flat", stable)];
    expect(sortRows(rows, "importance").map((r) => r.id)).toEqual(["rise", "flat", "fall"]);
  });

  it("puts a story with unknown velocity last, never as a zero", () => {
    const rows = [at("unknown", null), at("flat", stable), at("fall", falling)];
    expect(sortRows(rows, "importance").map((r) => r.id)).toEqual(["flat", "fall", "unknown"]);
  });

  it("keeps importance ahead of velocity", () => {
    const rows = [at("hot-but-minor", rising, { importance: 60 }), at("major", falling, { importance: 90 })];
    expect(sortRows(rows, "importance").map((r) => r.id)).toEqual(["major", "hot-but-minor"]);
  });

  it("keeps the backend order for rows that tie on importance and velocity", () => {
    const rows = [at("first", stable), at("second", stable), at("third", null)];
    expect(sortRows(rows, "importance").map((r) => r.id)).toEqual(["first", "second", "third"]);
  });

  it("does not change the newest sort", () => {
    const older = at("older", rising, { published_at: "2026-11-29T08:00:00Z" });
    const newer = at("newer", falling, { published_at: "2026-11-29T09:00:00Z" });
    expect(sortRows([older, newer], "newest").map((r) => r.id)).toEqual(["newer", "older"]);
  });
});

describe("StoryRow other-source preview", () => {
  const items = ["one", "two", "three", "four"].map((id) => ({
    id: `item-${id}`,
    title: `Alt headline ${id}`,
    publisher_name: `Pub ${id}`,
    publisher_tier: 2,
    url: `https://news.example/${id}`,
    published_at: "2026-11-29T10:05:00Z",
    quality_label: "standard" as const,
  }));

  function storyRow(): NewsRow {
    return row("lead", {
      story_id: "story-lead",
      story_size: 5,
      title: "Lead headline",
    });
  }

  function setDetail(state: UseFunctionResult<NewsPayload>["state"]) {
    detail.current = {
      state,
      refetch: () => undefined,
      data: state === "ok" ? { data: { status: "ok", rows: [], story: { id: "story-lead", items } } } : undefined,
    };
  }

  afterEach(() => {
    detail.current = { state: "idle", refetch: () => undefined };
  });

  it("shows the first two other-source titles and a show-all control", () => {
    setDetail("ok");
    render(<StoryRow row={storyRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "+4 reports ▾" }));
    expect(screen.getByText("Alt headline one")).toBeTruthy();
    expect(screen.getByText("Alt headline two")).toBeTruthy();
    expect(screen.queryByText("Alt headline three")).toBeNull();
    expect(screen.getByRole("button", { name: "Show all 4 sources" })).toBeTruthy();
  });

  it("reveals the full list on show-all and collapses back to two titles", () => {
    setDetail("ok");
    render(<StoryRow row={storyRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "+4 reports ▾" }));
    fireEvent.click(screen.getByRole("button", { name: "Show all 4 sources" }));
    expect(screen.getByText("Alt headline four")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer sources" }));
    expect(screen.queryByText("Alt headline three")).toBeNull();
  });

  it("resets to the preview when the expander is closed and reopened", () => {
    setDetail("ok");
    render(<StoryRow row={storyRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "+4 reports ▾" }));
    fireEvent.click(screen.getByRole("button", { name: "Show all 4 sources" }));
    fireEvent.click(screen.getByRole("button", { name: "+4 reports ▴" }));
    fireEvent.click(screen.getByRole("button", { name: "+4 reports ▾" }));
    expect(screen.queryByText("Alt headline three")).toBeNull();
  });

  it("shows no show-all control when there are only two other sources", () => {
    detail.current = {
      state: "ok",
      refetch: () => undefined,
      data: { data: { status: "ok", rows: [], story: { id: "story-lead", items: items.slice(0, 2) } } },
    };
    render(<StoryRow row={storyRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "+4 reports ▾" }));
    expect(screen.queryByRole("button", { name: /Show (all|fewer) sources/ })).toBeNull();
    expect(screen.getByText("Alt headline two")).toBeTruthy();
  });
});
