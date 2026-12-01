import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportanceMeter } from "./ImportanceMeter";
import { QualityPill } from "./QualityPill";
import { SentimentChip } from "./SentimentChip";
import { StoryDrawer } from "./StoryDrawer";
import { StoryList } from "./StoryList";
import { StoryRow, openArticle, safeArticleUrl } from "./StoryRow";
import { TierBadge } from "./TierBadge";
import { EntityChip } from "./EntityChip";
import { NewsFrame } from "./NewsFrame";
import { SubstanceBadge } from "./SubstanceBadge";
import {
  hhmmUtc,
  hourLabel,
  independentLabel,
  parseQualityReason,
  relevanceTag,
  reportsLabel,
  resolveNewsBody,
  rowCorroborationLabel,
  signedValue,
  whyShownParts,
} from "./format";
import type { NewsRow, NewsPayload } from "./news-types";
import type { DatasetFreshness } from "./types";
import type { FunctionCallResult } from "@/lib/functions";
import type { UseFunctionResult } from "@/lib/useFunction";

const useFunctionMock = vi.fn();
const setFocusedTargetMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (
    selector: (s: { setFocusedTarget: typeof setFocusedTargetMock }) => unknown,
  ) => selector({ setFocusedTarget: setFocusedTargetMock }),
}));

const idle: UseFunctionResult<NewsPayload> = { state: "idle", refetch: () => undefined };

function makeRow(overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id: "n1",
    title: "Chip export rules tighten for Nvidia",
    url: "https://news.example/chips",
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-08T09:14:00Z",
    summary: "Regulators expanded restrictions.",
    excerpt: null,
    language: "en",
    content_type: "news",
    symbols: ["NVDA"],
    countries: ["US"],
    topics: ["export_controls"],
    asset_classes: ["equity"],
    entities: [{ type: "equity", id: "NVDA", name: "NVIDIA", confidence: 0.91 }],
    sentiment: "negative",
    sentiment_score: -0.42,
    sentiment_confidence: 0.93,
    sentiment_model: "ProsusAI/finbert",
    entity_sentiment: {
      NVDA: { label: "negative", score: -0.5, confidence: 0.8, model: "ProsusAI/finbert" },
    },
    importance: 86,
    quality_label: "premium",
    quality_score: 88,
    quality_reasons: ["tier2:+10", "depth_body300:+12", "corroboration:-4"],
    story_id: "s1",
    story_size: 3,
    is_paywalled: false,
    ...overrides,
  } as NewsRow;
}

beforeEach(() => {
  useFunctionMock.mockReset();
  useFunctionMock.mockReturnValue(idle);
  setFocusedTargetMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("format helpers", () => {
  it("uses a real minus sign and explicit plus for signed values", () => {
    expect(signedValue(-0.42)).toBe("−0.42");
    expect(signedValue(0.71)).toBe("+0.71");
    expect(signedValue(0)).toBe("0.00");
  });

  it("formats UTC HH:MM and tolerates bad input", () => {
    expect(hhmmUtc("2026-11-08T09:04:00Z")).toBe("09:04");
    expect(hhmmUtc("nope")).toBe("--:--");
    expect(hhmmUtc(null)).toBe("--:--");
  });

  it("parses quality reasons into labels and points, keeping unknown names raw", () => {
    expect(parseQualityReason("tier2:+10")).toMatchObject({
      name: "tier2",
      points: 10,
      label: "Tier 2 publisher",
    });
    expect(parseQualityReason("mystery:-3")).toMatchObject({
      name: "mystery",
      points: -3,
      label: "mystery",
    });
    expect(parseQualityReason("plain")).toMatchObject({ points: null, label: "plain" });
  });

  it("names windows compactly", () => {
    expect(hourLabel(6)).toBe("6h");
    expect(hourLabel(72)).toBe("3d");
  });
});

describe("TierBadge", () => {
  it("shows the tier with a descriptive title", () => {
    render(<TierBadge tier={1} />);
    const badge = screen.getByLabelText("Tier 1");
    expect(badge).toHaveTextContent("T1");
    expect(badge).toHaveAttribute("title", "Tier 1: wire or official source");
  });
});

describe("SentimentChip", () => {
  it("uses glyph and sign per threshold, never colour alone", () => {
    const { rerender, container } = render(
      <SentimentChip score={0.71} model="ProsusAI/finbert" confidence={0.93} />,
    );
    expect(container.querySelector(".aw-sent--pos")).not.toBeNull();
    expect(screen.getByText("+0.71")).toBeInTheDocument();
    rerender(<SentimentChip score={-0.42} model="lexicon (aw-fin-1)" />);
    expect(container.querySelector(".aw-sent--neg")).not.toBeNull();
    expect(screen.getByText("−0.42")).toBeInTheDocument();
    rerender(<SentimentChip score={0.05} />);
    expect(container.querySelector(".aw-sent--neu")).not.toBeNull();
  });

  it("puts the model name in the tooltip", () => {
    render(
      <SentimentChip
        score={0.71}
        model="ProsusAI/finbert"
        confidence={0.93}
        label="Positive"
      />,
    );
    const title = screen.getByLabelText(/ProsusAI\/finbert/).getAttribute("title") ?? "";
    expect(title).toBe(
      "Positive +0.71 on a −1 to +1 scale (neutral band ±0.15), scored by ProsusAI/finbert, confidence 0.93",
    );
  });

  it("calls a score inside the neutral band Neutral when no label is given", () => {
    const { container } = render(<SentimentChip score={0.05} />);
    const chip = container.querySelector(".aw-sent--neu") as HTMLElement;
    expect(chip.getAttribute("title")).toBe(
      "Neutral +0.05 on a −1 to +1 scale (neutral band ±0.15), scored by unknown model",
    );
  });

  it("renders nothing when the score is missing (no default value)", () => {
    const { container } = render(<SentimentChip score={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ImportanceMeter", () => {
  it("fills ceil(importance/25) bars and marks >= 70 as hot", () => {
    const { container } = render(<ImportanceMeter importance={86} />);
    expect(container.querySelectorAll(".aw-imp__bar--on")).toHaveLength(4);
    expect(container.querySelector(".aw-imp--hot")).not.toBeNull();
    expect(screen.getByLabelText("Importance 86 of 100")).toBeInTheDocument();
  });

  it("is not hot below 70", () => {
    const { container } = render(<ImportanceMeter importance={40} />);
    expect(container.querySelectorAll(".aw-imp__bar--on")).toHaveLength(2);
    expect(container.querySelector(".aw-imp--hot")).toBeNull();
  });
});

describe("EntityChip", () => {
  it("calls back when interactive and stays a span otherwise", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <EntityChip kind="symbol" label="NVDA" onClick={onClick} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "symbol NVDA" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<EntityChip kind="country" label="US" />);
    expect(screen.queryByRole("button", { name: "country US" })).toBeNull();
    expect(screen.getByText("US")).toBeInTheDocument();
  });

  it("shows topics with underscores as words", () => {
    render(<EntityChip kind="topic" label="export_controls" />);
    expect(screen.getByText("export controls")).toBeInTheDocument();
  });
});

describe("QualityPill", () => {
  it("opens the reasons popover, moves focus in, and Esc returns focus to the ? button", () => {
    render(
      <QualityPill
        label="premium"
        score={88}
        reasons={["tier2:+10", "corroboration:-4"]}
      />,
    );
    const why = screen.getByRole("button", { name: "Why premium: show quality reasons" });
    fireEvent.click(why);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Tier 2 publisher")).toBeInTheDocument();
    expect(within(dialog).getByText("−4")).toBeInTheDocument();
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(why).toHaveFocus();
  });
});

describe("StoryRow", () => {
  it("says 'ago' once in the row time (the relative label already carries it)", () => {
    const { container } = render(<StoryRow row={makeRow()} code="TOP" />);
    const time = container.querySelector(".aw-row__time")?.textContent ?? "";
    expect(time).not.toMatch(/ago\s+ago/);
    expect(time).toMatch(/UTC/);
  });

  it("shows publisher, tier, UTC time and the open-link button without hiding them", () => {
    render(<StoryRow row={makeRow()} code="TOP" />);
    expect(screen.getByText("Reuters")).toBeInTheDocument();
    expect(screen.getByLabelText("Tier 1")).toBeInTheDocument();
    expect(screen.getByText("09:14 UTC")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open article at Reuters" }),
    ).toBeInTheDocument();
  });

  it("labels the article with publisher, relative time and title", () => {
    render(<StoryRow row={makeRow()} code="TOP" />);
    const article = screen.getByRole("article");
    expect(article.getAttribute("aria-label")).toMatch(
      /^Reuters, (?:just now|\d+ \w+ ago): Chip export rules tighten for Nvidia$/,
    );
  });

  it("opens the article externally from the headline", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<StoryRow row={makeRow()} code="TOP" />);
    fireEvent.click(
      screen.getByRole("button", { name: "Chip export rules tighten for Nvidia" }),
    );
    expect(open).toHaveBeenCalledWith(
      "https://news.example/chips",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });

  it("marks paywalled rows with an accessible label", () => {
    render(<StoryRow row={makeRow({ is_paywalled: true })} code="TOP" />);
    expect(screen.getByRole("img", { name: "Paywalled at source" })).toBeInTheDocument();
  });

  it("shows +N sources and fetches the story only when expanded", () => {
    render(<StoryRow row={makeRow()} code="TOP" symbol="NVDA" />);
    const more = screen.getByRole("button", { name: /\+2 reports/ });
    expect(more).toHaveAttribute("aria-expanded", "false");
    const lastCallBefore = useFunctionMock.mock.calls.at(-1)?.[0];
    // The detail call is keyed by the row id (the lead item), not the story hash "s1".
    expect(lastCallBefore).toMatchObject({ enabled: false, params: { story_id: "n1" } });
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: {
        data: {
          status: "ok",
          story: {
            id: "s1",
            items: [
              {
                id: "i2",
                title: "Second outlet on the same story",
                publisher_name: "Bloomberg",
                publisher_tier: 2,
                url: "https://bbg.example/x",
                published_at: "2026-11-08T09:20:00Z",
              },
            ],
          },
        },
      },
    });
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Second outlet on the same story")).toBeInTheDocument();
    expect(screen.getByText("Bloomberg")).toBeInTheDocument();
    const lastCallAfter = useFunctionMock.mock.calls.at(-1)?.[0];
    expect(lastCallAfter).toMatchObject({ enabled: true, code: "TOP", symbol: "NVDA" });
  });

  it("omits the expander when the story has one source", () => {
    render(<StoryRow row={makeRow({ story_size: 1 })} code="TOP" />);
    expect(screen.queryByRole("button", { name: /reports/ })).toBeNull();
  });

  it("sends DES navigation for an equity chip", () => {
    render(<StoryRow row={makeRow()} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: "symbol NVDA" }));
    expect(setFocusedTargetMock).toHaveBeenCalledWith("DES", "NVDA");
  });

  it("shows the content-type badge only for non-news types", () => {
    const { rerender } = render(
      <StoryRow row={makeRow({ content_type: "analysis" })} code="TOP" />,
    );
    expect(screen.getByText("analysis")).toBeInTheDocument();
    rerender(<StoryRow row={makeRow({ content_type: "news" })} code="TOP" />);
    expect(screen.queryByText("news")).toBeNull();
  });
});

describe("StoryList and StoryDrawer", () => {
  it("opens the drawer on row click and closes it with Escape", () => {
    render(
      <StoryList
        rows={[makeRow(), makeRow({ id: "n2", title: "Second story" })]}
        code="TOP"
        ariaLabel="Stories"
      />,
    );
    fireEvent.click(screen.getByRole("article", { name: /Second story/ }));
    const dialog = screen.getByRole("dialog", { name: "Story" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Story" })).toBeNull();
  });

  it("the drawer shows lead item, quality reasons and entity sentiment", () => {
    render(
      <StoryDrawer
        row={makeRow()}
        code="TOP"
        hasPrev={false}
        hasNext={false}
        onPrev={() => undefined}
        onNext={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("Lead")).toBeInTheDocument();
    expect(screen.getByText("Tier 2 publisher")).toBeInTheDocument();
    expect(screen.getAllByLabelText(/ProsusAI\/finbert/)).toHaveLength(2);
    expect(screen.getByText("3 reports, first seen 09:14 UTC")).toBeInTheDocument();
  });

  it("j and k move focus between rows", () => {
    render(
      <StoryList
        rows={[makeRow(), makeRow({ id: "n2", title: "Second story" })]}
        code="TOP"
        ariaLabel="Stories"
      />,
    );
    const first = screen.getByRole("article", { name: /Chip export/ });
    first.focus();
    fireEvent.keyDown(first, { key: "j" });
    expect(screen.getByRole("article", { name: /Second story/ })).toHaveFocus();
  });
});

describe("TierBadge with unknown tiers", () => {
  it.each([[null], [undefined], [0], [9], [Number.NaN]])(
    "shows T? with no tier title for tier %s, never a tier 5 classification",
    (tier) => {
      render(<TierBadge tier={tier as number} />);
      const badge = screen.getByLabelText("Tier unknown");
      expect(badge).toHaveTextContent("T?");
      expect(badge).not.toHaveAttribute("title");
      expect(screen.queryByLabelText("Tier 5")).toBeNull();
    },
  );
});

describe("QualityPill with a missing label", () => {
  it("labels a missing quality label UNRATED, never STANDARD", () => {
    render(<QualityPill label={null} score={0} reasons={[]} />);
    expect(screen.getByText("UNRATED")).toBeInTheDocument();
    expect(screen.queryByText("STANDARD")).toBeNull();
  });
});

describe("quality-reason labels follow the live awareness tokens", () => {
  it("labels the tokens quality.py actually emits", () => {
    expect(parseQualityReason("tier3:+18").label).toBe("Tier 3 publisher");
    expect(parseQualityReason("relevance:+12").label).toBe("Finance relevance");
    expect(parseQualityReason("depth_body300:+20").label).toBe("Depth: 300+ word body");
    expect(parseQualityReason("depth_summary140:+8").label).toBe(
      "Depth: summary 140+ chars",
    );
    expect(parseQualityReason("author:+5").label).toBe("Author named");
    expect(parseQualityReason("time_precise:+3").label).toBe("Precise publish time");
    expect(parseQualityReason("entity_high_conf:+7").label).toBe("High-confidence entity");
    expect(parseQualityReason("topic:+5").label).toBe("Topic identified");
    expect(parseQualityReason("premium_cap").label).toBe("Capped below premium");
  });

  it("has a label for every live token (no raw names shown)", () => {
    const tokens = [
      "tier1:+45",
      "tier2:+38",
      "tier3:+18",
      "tier4:+6",
      "tier5:+0",
      "relevance:+12",
      "depth_body300:+20",
      "depth_body120:+12",
      "depth_summary140:+8",
      "depth_summary60:+4",
      "author:+5",
      "time_precise:+3",
      "entity_high_conf:+7",
      "topic:+5",
      "corroboration:+10",
      "clickbait:-25",
      "all_caps_title:-10",
      "opinion:-5",
      "press_release:-10",
      "paywalled_no_summary:-10",
      "question_no_entity:-5",
      "boilerplate_summary:-3",
      "premium_cap",
      "low_relevance_cap",
      "tier4_cap",
      "tier4_release_cap",
      "tier5_cap",
      "official_floor",
      "unknown_publisher",
      "missing_url",
      "missing_title",
      "missing_timestamp",
      "stale",
      "future_timestamp",
      "title_too_short",
      "non_finance",
      "community_low_signal",
    ];
    for (const token of tokens) {
      const parsed = parseQualityReason(token);
      expect(parsed.label, token).not.toBe(parsed.name);
    }
  });
});

describe("story detail keys and honesty", () => {
  it("says there is no story group instead of loading forever", () => {
    render(<StoryRow row={makeRow({ story_id: null, story_size: 2 })} code="TOP" />);
    fireEvent.click(screen.getByRole("button", { name: /^\+1 report ▾$/ }));
    expect(screen.getByText("No story group for this item.")).toBeInTheDocument();
    expect(screen.queryByText("Loading sources")).toBeNull();
  });

  it("the drawer says so for an item without a story group", () => {
    render(
      <StoryDrawer
        row={makeRow({ story_id: null })}
        code="TOP"
        hasPrev={false}
        hasNext={false}
        onPrev={() => undefined}
        onNext={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("No story group for this item.")).toBeInTheDocument();
  });

  it("the drawer marks only the clicked row as lead and shows each source's quality", () => {
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: {
        data: {
          status: "ok",
          story: {
            id: "s1",
            items: [
              {
                id: "n1",
                title: "Chip export rules tighten for Nvidia",
                publisher_name: "Reuters",
                publisher_tier: 1,
                url: "https://news.example/chips",
                published_at: "2026-11-08T09:14:00Z",
                quality_label: "premium",
              },
              {
                id: "old",
                title: "Earlier report",
                publisher_name: "Blog",
                publisher_tier: 4,
                url: "javascript:alert(1)",
                published_at: "2026-11-08T08:00:00Z",
                quality_label: "low",
              },
              {
                id: "x",
                title: "Unrated item",
                publisher_name: "Wire",
                publisher_tier: 2,
                url: null,
                published_at: "2026-11-08T10:00:00Z",
              },
            ],
          },
        },
      },
    });
    render(
      <StoryDrawer
        row={makeRow()}
        code="TOP"
        hasPrev={false}
        hasNext={false}
        onPrev={() => undefined}
        onNext={() => undefined}
        onClose={() => undefined}
      />,
    );
    const section = screen.getByLabelText("All sources");
    expect(within(section).getByText("Reuters (lead)")).toBeInTheDocument();
    expect(within(section).queryByText(/Blog \(lead\)/)).toBeNull();
    expect(within(section).queryByText(/Wire \(lead\)/)).toBeNull();
    expect(within(section).getByText("PREMIUM")).toBeInTheDocument();
    expect(within(section).getByText("LOW")).toBeInTheDocument();
    expect(within(section).getByText("UNRATED")).toBeInTheDocument();
    const opens = within(section).getAllByRole("button", { name: /Open article at/ });
    // Oldest first: Blog (unsafe URL, disabled), Reuters (safe), Wire (no URL, disabled).
    expect(opens.map((b) => (b as HTMLButtonElement).disabled)).toEqual([
      true,
      false,
      true,
    ]);
  });
});

describe("feed-supplied article URLs", () => {
  it("accepts only http and https", () => {
    expect(safeArticleUrl("https://news.example/a")).toBe("https://news.example/a");
    expect(safeArticleUrl("http://news.example/a")).toBe("http://news.example/a");
    expect(safeArticleUrl("javascript:alert(1)")).toBeNull();
    expect(safeArticleUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeArticleUrl("/relative/path")).toBeNull();
    expect(safeArticleUrl("not a url")).toBeNull();
    expect(safeArticleUrl("")).toBeNull();
    expect(safeArticleUrl(null)).toBeNull();
  });

  it("openArticle refuses an unsafe scheme even when called directly", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    openArticle("javascript:alert(1)");
    expect(open).not.toHaveBeenCalled();
    openArticle("https://news.example/a");
    expect(open).toHaveBeenCalledWith(
      "https://news.example/a",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });

  it("disables the headline and open controls for an unsafe URL", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(
      <StoryRow row={makeRow({ url: "javascript:alert(1)", link: null })} code="TOP" />,
    );
    const headline = screen.getByRole("button", {
      name: "Chip export rules tighten for Nvidia",
    });
    expect(headline).toBeDisabled();
    expect(screen.getByRole("button", { name: "Open article at Reuters" })).toBeDisabled();
    fireEvent.click(headline);
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });
});

describe("StoryDrawer source heading (corroboration)", () => {
  const SOURCES = [
    { item_id: "a", publisher_name: "Reuters", url: "https://a.example/1", tier: 1, substance: "full", published_at: "2026-11-08T09:14:00Z" },
    { item_id: "b", publisher_name: "Wire", url: null, tier: 2, substance: "summary", published_at: "2026-11-08T10:00:00Z" },
  ];

  function drawerWithStory(story: Record<string, unknown>) {
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: { data: { status: "ok", story: { id: "s1", items: [], sources: SOURCES, ...story } } },
    });
    return render(
      <StoryDrawer
        row={makeRow()}
        code="TOP"
        hasPrev={false}
        hasNext={false}
        onPrev={() => undefined}
        onNext={() => undefined}
        onClose={() => undefined}
      />,
    );
  }

  it("says N sources listed, not independent, when the story has no corroboration", () => {
    drawerWithStory({});
    expect(screen.getByText("2 sources listed")).toBeInTheDocument();
    expect(screen.queryByText(/independent/)).toBeNull();
  });

  it("uses the singular for one listed source without corroboration", () => {
    drawerWithStory({ sources: [SOURCES[0]] });
    expect(screen.getByText("1 source listed")).toBeInTheDocument();
    expect(screen.queryByText(/independent/)).toBeNull();
  });

  it("keeps N independent sources when the story carries its corroboration count", () => {
    drawerWithStory({ corroboration: 3 });
    expect(screen.getByText("3 independent sources")).toBeInTheDocument();
    expect(screen.queryByText(/sources listed/)).toBeNull();
  });
});

describe("StoryList focus and drawer identity", () => {
  it("j moves focus inside its own list, not into another list on the board", () => {
    render(
      <>
        <StoryList
          rows={[
            makeRow({ id: "b1", title: "Other list first" }),
            makeRow({ id: "b2", title: "Other list second" }),
          ]}
          code="TOP"
          ariaLabel="Other"
        />
        <StoryList
          rows={[
            makeRow({ id: "a1", title: "Mine first" }),
            makeRow({ id: "a2", title: "Mine second" }),
          ]}
          code="TOP"
          ariaLabel="Mine"
        />
      </>,
    );
    const mine = screen.getByRole("feed", { name: "Mine" });
    const first = within(mine).getByRole("article", { name: /Mine first/ });
    first.focus();
    fireEvent.keyDown(first, { key: "j" });
    expect(within(mine).getByRole("article", { name: /Mine second/ })).toHaveFocus();
  });

  it("keeps the open drawer on the same story when a refresh reorders the rows", () => {
    const a = makeRow({ id: "a1", title: "First headline" });
    const b = makeRow({ id: "b1", title: "Second headline" });
    const { rerender } = render(<StoryList rows={[a, b]} code="TOP" ariaLabel="Stories" />);
    fireEvent.click(screen.getByRole("article", { name: /Second headline/ }));
    rerender(<StoryList rows={[b, a]} code="TOP" ariaLabel="Stories" />);
    const dialog = screen.getByRole("dialog", { name: "Story" });
    expect(
      within(dialog).getByRole("heading", { name: "Second headline" }),
    ).toBeInTheDocument();
  });
});

describe("StoryList o key (N4)", () => {
  it("opens the safe https link when the row url is unsafe", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(
      <StoryList
        rows={[
          makeRow({
            id: "o1",
            title: "Unsafe url row",
            url: "javascript:alert(1)",
            link: "https://news.example/safe",
          }),
        ]}
        code="TOP"
        ariaLabel="Stories"
      />,
    );
    const article = screen.getByRole("article", { name: /Unsafe url row/ });
    article.focus();
    fireEvent.keyDown(article, { key: "o" });
    expect(open).toHaveBeenCalledWith(
      "https://news.example/safe",
      "_blank",
      "noopener,noreferrer",
    );
    expect(open).not.toHaveBeenCalledWith(
      "javascript:alert(1)",
      expect.anything(),
      expect.anything(),
    );
    open.mockRestore();
  });
});

describe("substance badge and body rules", () => {
  it.each([
    ["full", "Full text"],
    ["summary", "Summary"],
    ["headline", "Headline only"],
  ])("labels substance %s as %s", (substance, label) => {
    render(<SubstanceBadge substance={substance} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it("renders no badge when substance is null or unknown", () => {
    const { container } = render(<SubstanceBadge substance={null} />);
    expect(container).toBeEmptyDOMElement();
    const other = render(<SubstanceBadge substance="unknown" />);
    expect(other.container).toBeEmptyDOMElement();
  });

  it("a headline row says so and shows no body text", () => {
    render(
      <StoryRow
        row={makeRow({ substance: "headline", summary: "Regulators expanded restrictions." })}
        code="TOP"
      />,
    );
    expect(screen.getByText("Headline only")).toBeInTheDocument();
    expect(screen.queryByText("Regulators expanded restrictions.")).toBeNull();
  });

  it("shows display_summary with its publisher attribution and links the publisher", () => {
    render(
      <StoryRow
        row={makeRow({
          substance: "summary",
          summary: null,
          excerpt: null,
          summary_source: "lead",
          display_summary: "Chip rules were tightened on Tuesday.",
          display_summary_publisher: "Bloomberg",
          display_summary_url: "https://bbg.example/chips",
        })}
        code="TOP"
      />,
    );
    expect(screen.getByText("Chip rules were tightened on Tuesday.")).toBeInTheDocument();
    expect(screen.getByText(/Summary from/)).toHaveTextContent(
      "Summary from Bloomberg, another outlet on this story",
    );
    expect(screen.getByRole("link", { name: "Bloomberg" })).toHaveAttribute(
      "href",
      "https://bbg.example/chips",
    );
  });

  it("marks a feed summary as the publisher summary and skips a non-http link", () => {
    render(
      <StoryRow
        row={makeRow({
          summary: null,
          excerpt: null,
          summary_source: "feed",
          display_summary: "Own feed summary.",
          display_summary_publisher: "Reuters",
          display_summary_url: "javascript:alert(1)",
        })}
        code="TOP"
      />,
    );
    expect(screen.getByText(/Summary from/)).toHaveTextContent(
      "Summary from Reuters · publisher summary",
    );
    expect(screen.queryByRole("link", { name: "Reuters" })).toBeNull();
  });

  it("never shows display_summary without its publisher", () => {
    render(
      <StoryRow
        row={makeRow({
          summary: null,
          excerpt: null,
          display_summary: "Unattributed text",
          display_summary_publisher: null,
        })}
        code="TOP"
      />,
    );
    expect(screen.queryByText("Unattributed text")).toBeNull();
    expect(screen.queryByText(/Summary from/)).toBeNull();
  });

  it("the row's own summary wins over display_summary", () => {
    render(
      <StoryRow
        row={makeRow({
          summary: "Own text.",
          display_summary: "Borrowed text.",
          display_summary_publisher: "Reuters",
        })}
        code="TOP"
      />,
    );
    expect(screen.getByText("Own text.")).toBeInTheDocument();
    expect(screen.queryByText("Borrowed text.")).toBeNull();
  });

  it("resolveNewsBody returns null for a headline even with a display summary", () => {
    expect(
      resolveNewsBody({
        substance: "headline",
        display_summary: "x",
        display_summary_publisher: "P",
      }),
    ).toBeNull();
  });
});

describe("why-shown line, relevance and corroboration", () => {
  it("lists the first four signed components with friendly names and skips caps", () => {
    render(
      <StoryRow
        row={makeRow({
          quality_reasons: [
            "tier4_cap",
            "tier3:+28",
            "premium_cap",
            "relevance:+19",
            "depth_body120:+12",
            "author:+5",
            "time_precise:+1",
          ],
        })}
        code="TOP"
      />,
    );
    expect(
      screen.getByText("why shown: tier3 +28 · relevance +19 · full text +12 · author +5"),
    ).toBeInTheDocument();
  });

  it("keeps an unknown key as is and uses a minus sign for negatives", () => {
    expect(
      whyShownParts(["custom_thing:+3", "corroboration:-4", "depth_summary140:+8"]),
    ).toEqual([
      { label: "custom_thing", points: 3, text: "custom_thing +3" },
      { label: "corroboration", points: -4, text: "corroboration −4" },
      { label: "summary", points: 8, text: "summary +8" },
    ]);
  });

  it("shows no why line when no component is signed", () => {
    render(<StoryRow row={makeRow({ quality_reasons: ["stale", "missing_url"] })} code="TOP" />);
    expect(screen.queryByText(/why shown/)).toBeNull();
  });

  it("tags only off-topic, opinion/promo and auto-generated relevance classes", () => {
    expect(relevanceTag({ class: "market_moving" })).toBeNull();
    expect(relevanceTag({ class: "company" })).toBeNull();
    expect(relevanceTag({ class: "markets_analysis" })).toBeNull();
    expect(relevanceTag({ class: "offtopic" })).toBe("off-topic");
    expect(relevanceTag({ class: "opinion_promo" })).toBe("opinion/promo");
    expect(relevanceTag({ class: "auto_generated" })).toBe("auto-generated");
    expect(relevanceTag(null)).toBeNull();
  });

  it("renders the relevance tag on a row for an off-topic class and nothing for a market class", () => {
    const { unmount } = render(
      <StoryRow row={makeRow({ relevance: { class: "offtopic" } })} code="TOP" />,
    );
    expect(screen.getByText("off-topic")).toBeInTheDocument();
    unmount();
    render(<StoryRow row={makeRow({ relevance: { class: "market_moving" } })} code="TOP" />);
    expect(screen.queryByText("market_moving")).toBeNull();
    expect(screen.queryByText("off-topic")).toBeNull();
  });
});

describe("corroboration label (independent sources or reports)", () => {
  it("reads N independent sources from story_corroboration", () => {
    render(<StoryRow row={makeRow({ story_corroboration: 3, story_size: 5 })} code="TOP" />);
    expect(screen.getByText("3 independent sources")).toBeInTheDocument();
    expect(screen.queryByText("5 reports")).toBeNull();
  });

  it("reads N reports from story_size when story_corroboration is absent", () => {
    render(<StoryRow row={makeRow({ story_size: 3 })} code="TOP" />);
    expect(screen.getByText("3 reports")).toBeInTheDocument();
    expect(screen.queryByText(/independent/)).toBeNull();
  });

  it("uses singular wording for one independent source and one report", () => {
    expect(independentLabel(1)).toBe("1 independent source");
    expect(independentLabel(2)).toBe("2 independent sources");
    expect(reportsLabel(1)).toBe("1 report");
    expect(reportsLabel(2)).toBe("2 reports");
    render(<StoryRow row={makeRow({ story_corroboration: 1, story_size: 1 })} code="TOP" />);
    expect(screen.getByText("1 independent source")).toBeInTheDocument();
  });

  it("shows nothing for a single report when there is no corroboration", () => {
    expect(rowCorroborationLabel({ story_size: 1, story_corroboration: null })).toBeNull();
    expect(rowCorroborationLabel({ story_size: 1 })).toBeNull();
    expect(rowCorroborationLabel({ story_size: undefined, story_corroboration: null })).toBeNull();
    render(<StoryRow row={makeRow({ story_size: 1, story_corroboration: null })} code="TOP" />);
    expect(screen.queryByText(/reports|independent/)).toBeNull();
  });

  it("keeps the +N reports expander even when the row reads independent sources", () => {
    render(<StoryRow row={makeRow({ story_corroboration: 2, story_size: 4 })} code="TOP" />);
    expect(screen.getByRole("button", { name: /\+3 reports/ })).toBeInTheDocument();
  });
});

describe("news body and why-shown edge cases", () => {
  it("an empty-string excerpt does not shadow a non-empty summary", () => {
    expect(resolveNewsBody({ excerpt: "", summary: "Real summary." })).toEqual({
      kind: "own",
      text: "Real summary.",
    });
    expect(resolveNewsBody({ excerpt: "   ", summary: null })).toBeNull();
  });

  it("skips zero-point components in the why-shown list", () => {
    expect(
      whyShownParts(["tier3:+0", "relevance:+19", "author:-0", "topic:+4"]),
    ).toEqual([
      { label: "relevance", points: 19, text: "relevance +19" },
      { label: "topic", points: 4, text: "topic +4" },
    ]);
  });
});

describe("StoryDrawer header and independent-source fallback", () => {
  const idle = { state: "idle", refetch: () => undefined, data: undefined };
  const drawerProps = {
    code: "TOP",
    hasPrev: false,
    hasNext: false,
    onPrev: () => undefined,
    onNext: () => undefined,
    onClose: () => undefined,
  };

  it("uses the singular report wording in the header", () => {
    useFunctionMock.mockReturnValue(idle);
    render(<StoryDrawer row={makeRow({ story_size: 1 })} {...drawerProps} />);
    expect(screen.getByText("1 report, first seen 09:14 UTC")).toBeInTheDocument();
  });

  it("drops the count from the header when story_size is absent", () => {
    useFunctionMock.mockReturnValue(idle);
    render(
      <StoryDrawer
        row={makeRow({ story_size: undefined as unknown as number })}
        {...drawerProps}
      />,
    );
    expect(screen.getByText("first seen 09:14 UTC")).toBeInTheDocument();
    expect(screen.queryByText(/reports/)).toBeNull();
  });

  it("lists the sources, without calling them independent, when corroboration is 0 or null", () => {
    const twoSources = [
      { item_id: "i1", publisher_name: "Reuters", tier: 1, url: null, substance: null },
      { item_id: "i2", publisher_name: "Wire", tier: 2, url: null, substance: null },
    ];
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: { data: { status: "ok", story: { id: "s1", items: [], corroboration: 0, sources: twoSources } } },
    });
    const { unmount } = render(<StoryDrawer row={makeRow()} {...drawerProps} />);
    expect(screen.getByText("2 sources listed")).toBeInTheDocument();
    expect(screen.queryByText(/independent/)).toBeNull();
    unmount();
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: { data: { status: "ok", story: { id: "s1", items: [], corroboration: null, sources: twoSources } } },
    });
    render(<StoryDrawer row={makeRow()} {...drawerProps} />);
    expect(screen.getByText("2 sources listed")).toBeInTheDocument();
    expect(screen.queryByText(/independent/)).toBeNull();
  });

  it("shows no independent count when corroboration and sources are both 0", () => {
    useFunctionMock.mockReturnValue({
      state: "ok",
      refetch: () => undefined,
      data: { data: { status: "ok", story: { id: "s1", items: [], corroboration: 0, sources: [] } } },
    });
    render(<StoryDrawer row={makeRow()} {...drawerProps} />);
    expect(screen.getByText("Sources, oldest first")).toBeInTheDocument();
    expect(screen.queryByText(/independent/)).toBeNull();
  });
});

describe("StoryDrawer sources and story time", () => {
  const drawerStory = (extra: Record<string, unknown>) => ({
    state: "ok",
    refetch: () => undefined,
    data: { data: { status: "ok", story: { id: "s1", items: [], corroboration: 3, ...extra } } },
  });
  const drawerProps = {
    code: "TOP",
    hasPrev: false,
    hasNext: false,
    onPrev: () => undefined,
    onNext: () => undefined,
    onClose: () => undefined,
  };

  it("renders source chips with F / S / H and links only http(s) sources", () => {
    useFunctionMock.mockReturnValue(
      drawerStory({
        sources: [
          {
            item_id: "i1",
            publisher_name: "Reuters",
            tier: 1,
            url: "https://reuters.example/a",
            substance: "full",
          },
          {
            item_id: "i2",
            publisher_name: "Blog",
            tier: 4,
            url: "javascript:alert(1)",
            substance: "headline",
          },
          { item_id: "i3", publisher_name: "Wire", tier: 2, url: null, substance: null },
        ],
      }),
    );
    render(<StoryDrawer row={makeRow()} {...drawerProps} />);
    expect(screen.getByText("3 independent sources")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Reuters/ })).toHaveAttribute(
      "href",
      "https://reuters.example/a",
    );
    expect(screen.queryByRole("link", { name: /Blog/ })).toBeNull();
    expect(screen.getByText("F")).toBeInTheDocument();
    expect(screen.getByText("H")).toBeInTheDocument();
    expect(screen.queryByText("S")).toBeNull();
    expect(
      screen.getByText(/F \/ S \/ H = full text \/ summary \/ headline only/),
    ).toBeInTheDocument();
  });

  it("uses latest_published_at as the story time", () => {
    useFunctionMock.mockReturnValue(
      drawerStory({
        latest_published_at: "2026-11-08T10:45:00Z",
        last_updated_at: "2026-11-08T11:30:00Z",
      }),
    );
    render(<StoryDrawer row={makeRow()} {...drawerProps} />);
    expect(screen.getByText("latest 10:45 UTC")).toBeInTheDocument();
  });

  it("falls back to last_updated_at when latest_published_at is absent", () => {
    useFunctionMock.mockReturnValue(
      drawerStory({ latest_published_at: null, last_updated_at: "2026-11-08T11:30:00Z" }),
    );
    render(<StoryDrawer row={makeRow()} {...drawerProps} />);
    expect(screen.getByText("latest 11:30 UTC")).toBeInTheDocument();
  });
});

describe("NewsFrame datasets", () => {
  const NOW = Date.parse("2026-11-08T12:00:00Z");
  const stale: DatasetFreshness[] = [
    {
      dataset: "news",
      status: "stale",
      reason: "no new items",
      newest_at: "2026-11-08T08:00:00Z",
      providers: [],
      source: "awareness:/status",
      live: true,
    },
  ];
  const data = {
    status: "ok",
    data: { status: "ok", rows: [makeRow({ id: "nf1" })], dataset_freshness: stale },
    metadata: {},
  } as unknown as FunctionCallResult<NewsPayload>;
  const frameProps = {
    code: "TOP",
    subject: "news",
    state: "ok" as const,
    data,
    nowMs: NOW,
    toolbar: <div />,
    emptyTitle: "No stories",
    emptyBody: "Nothing",
    ariaLabel: "Top news stories",
    summary: "1 story",
  };

  it("passes datasets to the health strip so a stale news dataset shows the warn strip", () => {
    const { container } = render(<NewsFrame {...frameProps} datasets={stale} />);
    const warn = container.querySelector(".aw-health--warn");
    expect(warn).not.toBeNull();
    expect(warn).toHaveTextContent("news data stale: no new items");
  });

  it("shows no warn strip when no datasets are passed", () => {
    const { container } = render(<NewsFrame {...frameProps} />);
    expect(container.querySelector(".aw-health--warn")).toBeNull();
  });
});
