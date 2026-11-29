import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryList } from "./StoryList";
import { StoryRow } from "./StoryRow";
import { TickerActionMenu } from "./TickerActionMenu";
import {
  cleanTickers,
  tickerActionsFor,
  watchOutcomeMessage,
} from "./ticker-actions-model";
import type { NewsRow } from "./news-types";
import type { UseFunctionResult } from "@/lib/useFunction";

const useFunctionMock = vi.fn();
const setFocusedTargetMock = vi.fn();
const addSymbolMock = vi.fn();
const isWatchedMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (
    selector: (s: { setFocusedTarget: typeof setFocusedTargetMock }) => unknown,
  ) => selector({ setFocusedTarget: setFocusedTargetMock }),
}));
vi.mock("@/lib/watchlist", () => ({
  addSymbol: (...args: unknown[]) => addSymbolMock(...args),
  isWatched: (...args: unknown[]) => isWatchedMock(...args),
  useWatchlistStore: () => null,
}));

const idle: UseFunctionResult<never> = { state: "idle", refetch: () => undefined };

function makeRow(overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id: "n1",
    title: "Chip export rules tighten",
    url: "https://news.example/chips",
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-08T09:14:00Z",
    summary: "Regulators expanded restrictions.",
    excerpt: null,
    language: "en",
    content_type: "news",
    sentiment_score: 0.2,
    sentiment_confidence: 0.8,
    sentiment_model: "lexicon",
    sentiment: "Positive",
    importance: 3,
    quality_label: null,
    quality_score: null,
    quality_reasons: [],
    story_id: null,
    story_size: 1,
    is_paywalled: false,
    symbols: ["NVDA"],
    countries: [],
    topics: [],
    entities: [],
    ...overrides,
  } as unknown as NewsRow;
}

beforeEach(() => {
  useFunctionMock.mockReturnValue(idle);
  isWatchedMock.mockReturnValue(false);
  addSymbolMock.mockResolvedValue([]);
  setFocusedTargetMock.mockReset();
  addSymbolMock.mockClear();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ticker-actions-model", () => {
  it("trims, upper-cases and de-duplicates tickers in source order", () => {
    expect(cleanTickers([" nvda ", "AMD", "NVDA", "", null, undefined, "amd"])).toEqual([
      "NVDA",
      "AMD",
    ]);
  });

  it("disables the watchlist add with a reason when the ticker is already watched", () => {
    const actions = tickerActionsFor("NVDA", {
      watched: true,
      canFilter: true,
      clipboardAvailable: true,
    });
    const watch = actions.find((a) => a.id === "watch");
    expect(watch?.disabled).toBe(true);
    expect(watch?.reason).toMatch(/already on the watchlist/);
  });

  it("disables the filter item with a reason when the host cannot filter", () => {
    const filter = tickerActionsFor("NVDA", {
      watched: false,
      canFilter: false,
      clipboardAvailable: true,
    }).find((a) => a.id === "filter");
    expect(filter?.disabled).toBe(true);
    expect(filter?.reason).toMatch(/cannot be filtered/);
  });

  it("reports duplicates and failures honestly", () => {
    expect(watchOutcomeMessage("NVDA", "added")).toBe("Added NVDA to the watchlist");
    expect(watchOutcomeMessage("NVDA", "duplicate")).toBe(
      "NVDA is already on the watchlist",
    );
    expect(watchOutcomeMessage("NVDA", "failed")).toBe(
      "Could not add NVDA to the watchlist",
    );
  });
});

describe("StoryRow reading direction", () => {
  it("lets the browser pick the direction per headline by default", () => {
    render(<StoryRow row={makeRow()} code="TOP" />);
    expect(
      screen.getByRole("button", { name: "Chip export rules tighten" }),
    ).toHaveAttribute("dir", "auto");
  });

  it("forces the direction when the list sets one", () => {
    render(<StoryRow row={makeRow()} code="TOP" direction="rtl" />);
    expect(
      screen.getByRole("button", { name: "Chip export rules tighten" }),
    ).toHaveAttribute("dir", "rtl");
    expect(document.querySelector("p.aw-row__summary")).toHaveAttribute("dir", "rtl");
  });
});

describe("TickerActionMenu", () => {
  it("opens a menu with one group per ticker and hands off to equity research", () => {
    render(
      <TickerActionMenu
        symbols={["NVDA"]}
        articleUrl="https://news.example/a"
        storyLabel="Story"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    const group = screen.getByRole("group", { name: "Ticker NVDA" });
    fireEvent.click(
      within(group).getByRole("menuitem", { name: "Equity research for NVDA" }),
    );
    expect(setFocusedTargetMock).toHaveBeenCalledWith("DES", "NVDA");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens chart and backtest panes for the ticker", () => {
    render(<TickerActionMenu symbols={["NVDA"]} articleUrl={null} storyLabel="Story" />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    const group = screen.getByRole("group", { name: "Ticker NVDA" });
    fireEvent.click(within(group).getByRole("menuitem", { name: "Open chart for NVDA" }));
    expect(setFocusedTargetMock).toHaveBeenLastCalledWith("GP", "NVDA");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Ticker NVDA" })).getByRole("menuitem", {
        name: "Run backtest on NVDA",
      }),
    );
    expect(setFocusedTargetMock).toHaveBeenLastCalledWith("BBGT", "NVDA");
  });

  it("disables article items when the story has no safe link", () => {
    render(<TickerActionMenu symbols={[]} articleUrl={null} storyLabel="Story" />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    expect(screen.getByRole("menuitem", { name: "Open article" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeDisabled();
    expect(screen.getByText("No ticker on this story")).toBeInTheDocument();
  });

  it("does not add a ticker that is already watched and says so", async () => {
    isWatchedMock.mockReturnValue(true);
    render(<TickerActionMenu symbols={["NVDA"]} articleUrl={null} storyLabel="Story" />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    const add = within(screen.getByRole("group", { name: "Ticker NVDA" })).getByRole(
      "menuitem",
      { name: "Add NVDA to watchlist" },
    );
    expect(add).toBeDisabled();
    expect(addSymbolMock).not.toHaveBeenCalled();
  });

  it("adds an unwatched ticker to the watchlist and reports it once the list confirms it", async () => {
    // The watchlist resolves with the active rows; the add is confirmed only if the symbol is there.
    addSymbolMock.mockResolvedValue([{ symbol: "AMD" }]);
    render(<TickerActionMenu symbols={["AMD"]} articleUrl={null} storyLabel="Story" />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Ticker AMD" })).getByRole("menuitem", {
        name: "Add AMD to watchlist",
      }),
    );
    expect(addSymbolMock).toHaveBeenCalledWith("AMD");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Added AMD to the watchlist",
    );
  });

  it("does not claim an add when the watchlist refused the symbol", async () => {
    addSymbolMock.mockResolvedValue([]);
    render(<TickerActionMenu symbols={["AMD"]} articleUrl={null} storyLabel="Story" />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Ticker AMD" })).getByRole("menuitem", {
        name: "Add AMD to watchlist",
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Could not add AMD to the watchlist",
    );
  });

  it("reports a copy only after the clipboard write resolves", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(
      <TickerActionMenu
        symbols={["AMD"]}
        articleUrl="https://news.example.com/a"
        storyLabel="Story"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith("https://news.example.com/a");
    expect(await screen.findByRole("status")).toHaveTextContent("Copy failed");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("closes on Escape", () => {
    render(<TickerActionMenu symbols={[]} articleUrl={null} storyLabel="Story" />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("summarises tickers beyond the group limit", () => {
    render(
      <TickerActionMenu
        symbols={["A1", "A2", "A3", "A4", "A5"]}
        articleUrl={null}
        storyLabel="Story"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Actions for Story" }));
    expect(screen.getByText("+2 more tickers on this story")).toBeInTheDocument();
  });
});

describe("StoryList reading controls", () => {
  const rows = [
    makeRow({ id: "a", title: "Alpha headline", symbols: ["NVDA"] }),
    makeRow({ id: "b", title: "Beta headline", symbols: ["AMD"] }),
  ];

  it("offers a direction toggle and applies RTL to every headline", () => {
    render(<StoryList rows={rows} code="TOP" ariaLabel="News" />);
    fireEvent.click(screen.getByRole("button", { name: "RTL" }));
    for (const btn of screen.getAllByRole("button", { name: /^(Alpha|Beta) headline$/ })) {
      expect(btn).toHaveAttribute("dir", "rtl");
    }
    expect(localStorage.getItem("news.feed.direction")).toBe("rtl");
  });

  it("filters the list to one ticker and clears the filter", () => {
    render(<StoryList rows={rows} code="TOP" ariaLabel="News" />);
    fireEvent.click(screen.getAllByRole("button", { name: /Actions for/ })[1]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Filter feed by AMD" }));
    expect(screen.getByText("1 of 2 stories")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beta headline" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Alpha headline" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove ticker filter AMD" }));
    expect(screen.getByRole("button", { name: "Alpha headline" })).toBeInTheDocument();
  });
});
