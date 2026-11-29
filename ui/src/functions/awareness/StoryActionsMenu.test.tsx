import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryRow } from "./StoryRow";
import { StoryActionsMenu, menuPosition } from "./StoryActionsMenu";
import type { NewsRow } from "./news-types";

const useFunctionMock = vi.fn();
const setFocusedTargetMock = vi.fn();
const isWatchedMock = vi.fn();
const addSymbolMock = vi.fn();
const ensureLoadedMock = vi.fn();
const toastMock = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));
vi.mock("@/lib/workspace", () => ({
  useWorkspace: (
    selector: (s: { setFocusedTarget: typeof setFocusedTargetMock }) => unknown,
  ) => selector({ setFocusedTarget: setFocusedTargetMock }),
}));
vi.mock("@/lib/watchlist", () => ({
  isWatched: (s: string) => isWatchedMock(s),
  addSymbol: (s: string) => addSymbolMock(s),
  ensureWatchlistLoaded: () => ensureLoadedMock(),
}));
vi.mock("@/lib/toast", () => ({ toast: toastMock }));

function makeRow(overrides: Partial<NewsRow> = {}): NewsRow {
  return {
    id: "n1",
    title: "Chip export rules tighten",
    url: "https://news.example/chips",
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-08T09:14:00Z",
    summary: "Regulators expanded restrictions.",
    language: "en",
    symbols: ["NVDA", "AMD"],
    countries: [],
    topics: [],
    asset_classes: ["equity"],
    entities: [],
    sentiment: "negative",
    sentiment_score: -0.42,
    importance: 60,
    quality_label: "premium",
    quality_score: 80,
    quality_reasons: [],
    story_id: null,
    story_size: 1,
    is_paywalled: false,
    ...overrides,
  } as NewsRow;
}

beforeEach(() => {
  useFunctionMock.mockReset();
  useFunctionMock.mockReturnValue({ state: "idle", refetch: () => undefined });
  setFocusedTargetMock.mockReset();
  isWatchedMock.mockReset().mockReturnValue(false);
  addSymbolMock.mockReset().mockResolvedValue([{ symbol: "NVDA" }]);
  ensureLoadedMock.mockReset().mockResolvedValue([]);
  Object.values(toastMock).forEach((fn) => fn.mockReset());
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  cleanup();
});

describe("StoryRow quick actions", () => {
  it("opens the menu from the row's actions button and closes with Escape", () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    const button = screen.getByRole("button", { name: /story actions for reuters/i });
    fireEvent.click(button);
    const menu = screen.getByRole("menu", { name: /actions for chip export/i });
    expect(menu).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens on a right click at the pointer", () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.contextMenu(screen.getByRole("article"), { clientX: 120, clientY: 80 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("preselects the ticker whose chip was used", () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for AMD" }));
    const group = screen.getByRole("group", { name: "Ticker" });
    expect(within(group).getByRole("menuitemradio", { name: "AMD" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(within(group).getByRole("menuitemradio", { name: "NVDA" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("opens the description pane for the chosen ticker and closes", () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "AMD" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open description AMD" }));
    expect(setFocusedTargetMock).toHaveBeenCalledWith("DES", "AMD");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("adds to the watchlist and reports the verified result", async () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to watchlist NVDA" }));
    await vi.waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith("NVDA added to the watchlist."),
    );
    expect(addSymbolMock).toHaveBeenCalledWith("NVDA");
  });

  it("does not add a symbol that is already watched", async () => {
    isWatchedMock.mockReturnValue(true);
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to watchlist NVDA" }));
    await vi.waitFor(() => expect(toastMock.info).toHaveBeenCalled());
    expect(addSymbolMock).not.toHaveBeenCalled();
    expect(toastMock.info).toHaveBeenCalledWith("NVDA is already on the watchlist.");
  });

  it("copies the headline", async () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy headline" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("Chip export rules tighten");
    await vi.waitFor(() => expect(toastMock.success).toHaveBeenCalledWith("Headline copied."));
  });

  it("reports a failed copy instead of failing silently", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy headline" }));
    await vi.waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith("The headline could not be copied."),
    );
  });

  it("checks membership after the watchlist hydrates, so a held symbol is not reported as added", async () => {
    isWatchedMock.mockImplementation((s: string) => s === "NVDA");
    ensureLoadedMock.mockClear();
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to watchlist NVDA" }));
    await vi.waitFor(() => expect(toastMock.info).toHaveBeenCalled());
    expect(ensureLoadedMock).toHaveBeenCalled();
    expect(addSymbolMock).not.toHaveBeenCalled();
  });

  it("closes the menu when its trigger is pressed again", () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    const trigger = screen.getByRole("button", { name: "Story actions for Reuters" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps the menu where it is when a right click lands inside it", () => {
    render(<StoryRow row={makeRow()} code="NI" index={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Story actions for Reuters" }));
    const menu = screen.getByRole("menu");
    const before = menu.getAttribute("style");
    fireEvent.contextMenu(screen.getByRole("menuitem", { name: "Copy headline" }), {
      clientX: 600,
      clientY: 500,
    });
    expect(screen.getByRole("menu")).toBe(menu);
    expect(screen.getByRole("menu").getAttribute("style")).toBe(before);
  });

  it("shows disabled items with a reason when the story has no ticker", () => {
    render(
      <StoryActionsMenu
        row={makeRow({ symbols: [] })}
        point={{ x: 10, y: 10 }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("No ticker on this story.")).toBeInTheDocument();
    const des = screen.getByRole("menuitem", { name: "Open description" });
    expect(des).toBeDisabled();
    expect(des).toHaveAttribute("title", "This story names no ticker.");
  });

  it("moves focus with the arrow keys", () => {
    render(
      <StoryActionsMenu
        row={makeRow()}
        point={{ x: 10, y: 10 }}
        onClose={() => undefined}
      />,
    );
    const menu = screen.getByRole("menu");
    const first = document.activeElement as HTMLElement;
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).not.toBe(first);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(
      within(menu).getByRole("menuitem", { name: "Open source" }),
    );
  });
});

describe("menuPosition", () => {
  it("keeps the menu inside the viewport", () => {
    expect(menuPosition({ x: 5000, y: 5000 }, { width: 800, height: 600 })).toEqual({
      left: 800 - 248 - 8,
      top: 600 - 340 - 8,
    });
    expect(menuPosition({ x: -20, y: -20 }, { width: 800, height: 600 })).toEqual({
      left: 8,
      top: 8,
    });
  });
});
