import { describe, expect, it, vi } from "vitest";
import {
  addToWatchlistChecked,
  buildStoryActions,
  menuTickers,
  watchAddMessage,
  type StoryActionDeps,
} from "./story-actions";

function deps(overrides: Partial<StoryActionDeps> = {}): StoryActionDeps {
  return {
    openPane: vi.fn(),
    addToWatchlist: vi.fn(async (s: string) => ({ status: "added" as const, symbol: s })),
    copyText: vi.fn(),
    openSource: vi.fn(),
    notify: vi.fn(),
    ...overrides,
  };
}

describe("addToWatchlistChecked", () => {
  it("reports already when the symbol is on the list, without adding it again", async () => {
    const addSymbol = vi.fn();
    const out = await addToWatchlistChecked("nvda", {
      isWatched: () => true,
      addSymbol,
    });
    expect(out).toEqual({ status: "already", symbol: "NVDA" });
    expect(addSymbol).not.toHaveBeenCalled();
  });

  it("reports added only when the returned list really contains the symbol", async () => {
    const out = await addToWatchlistChecked("NVDA", {
      isWatched: () => false,
      addSymbol: async () => [{ symbol: "NVDA" } as never],
    });
    expect(out.status).toBe("added");
  });

  it("does not claim success when the watchlist silently refused the symbol", async () => {
    const out = await addToWatchlistChecked("NVDA", {
      isWatched: () => false,
      addSymbol: async () => [],
    });
    expect(out.status).toBe("not_added");
    expect(watchAddMessage(out).tone).toBe("error");
  });

  it("names a thrown error instead of hiding it", async () => {
    const out = await addToWatchlistChecked("NVDA", {
      isWatched: () => false,
      addSymbol: async () => {
        throw new Error("disk full");
      },
    });
    expect(out).toEqual({ status: "error", symbol: "NVDA", reason: "disk full" });
  });

  it("waits for an async membership check before deciding", async () => {
    const addSymbol = vi.fn();
    const out = await addToWatchlistChecked("NVDA", {
      isWatched: async () => true,
      addSymbol,
    });
    expect(out.status).toBe("already");
    expect(addSymbol).not.toHaveBeenCalled();
  });

  it("names a failed membership read and does not add", async () => {
    const addSymbol = vi.fn();
    const out = await addToWatchlistChecked("NVDA", {
      isWatched: async () => {
        throw new Error("store unreadable");
      },
      addSymbol,
    });
    expect(out).toEqual({ status: "error", symbol: "NVDA", reason: "store unreadable" });
    expect(addSymbol).not.toHaveBeenCalled();
  });

  it("refuses an empty ticker", async () => {
    const out = await addToWatchlistChecked("  ", {
      isWatched: () => false,
      addSymbol: vi.fn(),
    });
    expect(out.status).toBe("not_added");
  });
});

describe("buildStoryActions", () => {
  it("lists the ticker actions and the two article actions in order", () => {
    const items = buildStoryActions(
      { headline: "Fed holds", sourceUrl: "https://news.example/a", symbol: "NVDA" },
      deps(),
    );
    expect(items.map((i) => i.id)).toEqual([
      "des",
      "gp",
      "watch",
      "alert",
      "copy-headline",
      "open-source",
    ]);
    expect(items[0].label).toBe("Open description NVDA");
  });

  it("runs ticker actions against the chosen ticker", async () => {
    const d = deps();
    const items = buildStoryActions({ headline: "h", sourceUrl: null, symbol: "AAPL" }, d);
    await items.find((i) => i.id === "des")!.run();
    await items.find((i) => i.id === "gp")!.run();
    await items.find((i) => i.id === "alert")!.run();
    expect(d.openPane).toHaveBeenCalledWith("DES", "AAPL");
    expect(d.openPane).toHaveBeenCalledWith("GP", "AAPL");
    expect(d.openPane).toHaveBeenCalledWith("ALRT", "AAPL");
  });

  it("reports the watchlist outcome through notify", async () => {
    const d = deps();
    const items = buildStoryActions({ headline: "h", sourceUrl: null, symbol: "MSFT" }, d);
    await items.find((i) => i.id === "watch")!.run();
    expect(d.addToWatchlist).toHaveBeenCalledWith("MSFT");
    expect(d.notify).toHaveBeenCalledWith("success", "MSFT added to the watchlist.");
  });

  it("disables ticker actions with a reason when the story has no ticker", () => {
    const items = buildStoryActions(
      { headline: "h", sourceUrl: null, symbol: null },
      deps(),
    );
    const des = items.find((i) => i.id === "des")!;
    expect(des.disabledReason).toBe("This story names no ticker.");
    expect(des.label).toBe("Open description");
  });

  it("disables open source and copy headline when there is nothing to open or copy", async () => {
    const d = deps();
    const items = buildStoryActions({ headline: "  ", sourceUrl: null, symbol: null }, d);
    expect(items.find((i) => i.id === "open-source")!.disabledReason).toBe(
      "No web link for this story.",
    );
    expect(items.find((i) => i.id === "copy-headline")!.disabledReason).toBe(
      "No headline text.",
    );
  });

  it("copies the headline and opens the source URL when enabled", async () => {
    const d = deps();
    const items = buildStoryActions(
      { headline: "Fed holds", sourceUrl: "https://news.example/a", symbol: null },
      d,
    );
    await items.find((i) => i.id === "copy-headline")!.run();
    await items.find((i) => i.id === "open-source")!.run();
    expect(d.copyText).toHaveBeenCalledWith("Fed holds");
    expect(d.openSource).toHaveBeenCalledWith("https://news.example/a");
  });
});

describe("menuTickers", () => {
  it("upper-cases, de-duplicates and caps the list", () => {
    expect(menuTickers(["nvda", "NVDA", " aapl ", "", "msft", "a", "b", "c"], 4)).toEqual([
      "NVDA",
      "AAPL",
      "MSFT",
      "A",
    ]);
  });
});
