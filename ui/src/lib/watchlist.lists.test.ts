import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WATCHLIST_ID,
  MAX_SYMBOLS_PER_WATCHLIST,
  addSymbol,
  addSymbolToList,
  clearWatchlist,
  createWatchlist,
  deleteWatchlist,
  importSymbolsToList,
  isValidWatchSymbol,
  listWatchlists,
  loadWatchlist,
  loadWatchlistStore,
  moveWatchlist,
  normalizeWatchlistStore,
  removeSymbol,
  renameWatchlist,
  resetWatchlistStoreForTests,
  setActiveWatchlist,
  isWatched,
} from "./watchlist";
import { buildWatchlistCsv, parseWatchlistCsv, watchlistFileStem } from "./watchlist-csv";

describe("watchlist multi-list store", () => {
  beforeEach(async () => {
    resetWatchlistStoreForTests();
    localStorage.clear();
    await clearWatchlist();
  });

  it("migrates the v1 single-list shape into a default list", () => {
    const store = normalizeWatchlistStore({
      rows: [{ symbol: "aapl" }, { symbol: "AAPL" }],
    });
    expect(store.lists).toHaveLength(1);
    expect(store.activeId).toBe(DEFAULT_WATCHLIST_ID);
    expect(store.lists[0].rows.map((r) => r.symbol)).toEqual(["AAPL"]);
  });

  it("falls back to a valid active id when the stored one is missing", () => {
    const store = normalizeWatchlistStore({
      activeId: "gone",
      lists: [{ id: "a", name: "Tech", rows: [] }],
    });
    expect(store.activeId).toBe("a");
  });

  it("creates, renames, switches and deletes named lists", async () => {
    await addSymbol("AAPL");
    const tech = await createWatchlist("Tech");
    expect(tech).not.toBeNull();
    await addSymbolToList(tech!.id, "NVDA");
    await setActiveWatchlist(tech!.id);
    expect((await loadWatchlist()).map((r) => r.symbol)).toEqual(["NVDA"]);
    await renameWatchlist(tech!.id, "Semis");
    expect(listWatchlists().find((l) => l.id === tech!.id)?.name).toBe("Semis");
    expect(await deleteWatchlist(tech!.id)).toBe(true);
    expect(listWatchlists()).toHaveLength(1);
    expect((await loadWatchlist()).map((r) => r.symbol)).toEqual(["AAPL"]);
  });

  it("never deletes the last remaining list", async () => {
    const only = (await loadWatchlistStore()).lists[0];
    expect(await deleteWatchlist(only.id)).toBe(false);
    expect(listWatchlists()).toHaveLength(1);
  });

  it("keeps single-list add/remove/isWatched acting on the active list", async () => {
    const other = await createWatchlist("Other");
    await setActiveWatchlist(other!.id);
    await addSymbol("msft");
    expect(isWatched("MSFT")).toBe(true);
    await setActiveWatchlist(DEFAULT_WATCHLIST_ID);
    expect(isWatched("MSFT")).toBe(false);
    await removeSymbol("MSFT");
    const store = await loadWatchlistStore();
    expect(store.lists.find((l) => l.id === other!.id)?.rows.map((r) => r.symbol)).toEqual([
      "MSFT",
    ]);
  });

  it("reorders lists", async () => {
    await createWatchlist("B");
    await createWatchlist("C");
    await moveWatchlist(2, 0);
    expect(listWatchlists().map((l) => l.name)).toEqual(["C", "Watchlist", "B"]);
  });

  it("imports symbols and reports duplicates and invalid tickers without silent drops", async () => {
    const id = (await loadWatchlistStore()).activeId;
    const first = await importSymbolsToList(id, ["aapl", "msft", "BAD TICKER!", "aapl"]);
    expect(first.added).toEqual(["AAPL", "MSFT"]);
    expect(first.duplicates).toEqual(["AAPL"]);
    expect(first.invalid).toEqual(["BAD TICKER!"]);
    expect((await loadWatchlist()).map((r) => r.symbol)).toEqual(["AAPL", "MSFT"]);
  });

  it("does not persist a duplicate addSymbolToList", async () => {
    const id = (await loadWatchlistStore()).activeId;
    await addSymbolToList(id, "TSLA");
    await addSymbolToList(id, "tsla");
    expect((await loadWatchlist()).map((r) => r.symbol)).toEqual(["TSLA"]);
  });
});

describe("watchlist CSV helpers", () => {
  it("parses one ticker per line and skips the header and comments", () => {
    const text = "symbol,label\n# note\naapl,core\nMSFT,\n\n";
    expect(parseWatchlistCsv(text)).toEqual(["aapl", "MSFT"]);
  });

  it("detects semicolon and tab delimiters and honours quoted cells", () => {
    expect(parseWatchlistCsv("ticker;name\nNVDA;Nvidia")).toEqual(["NVDA"]);
    expect(parseWatchlistCsv("TSLA\tTesla")).toEqual(["TSLA"]);
    expect(parseWatchlistCsv('"BRK.B","Berkshire, Inc"')).toEqual(["BRK.B"]);
  });

  it("returns an empty list for empty input", () => {
    expect(parseWatchlistCsv("")).toEqual([]);
  });

  it("writes provenance and only the list's own columns", () => {
    const csv = buildWatchlistCsv(
      [{ symbol: "AAPL", label: "core", added_at: "2026-11-01T00:00:00.000Z" }],
      "Tech",
      new Date("2026-11-29T00:00:00.000Z"),
    );
    expect(csv).toContain("# source: showMe watchlist");
    expect(csv).toContain("# note: list: Tech");
    expect(csv).toContain("symbol,label,added_at");
    expect(csv).toContain("AAPL,core,2026-11-01T00:00:00.000Z");
  });

  it("builds a safe file stem and validates symbols", () => {
    expect(watchlistFileStem("My Tech / Semis!")).toBe("watchlist-my-tech-semis");
    expect(watchlistFileStem("!!!")).toBe("watchlist-list");
    expect(isValidWatchSymbol("BRK.B")).toBe(true);
    expect(isValidWatchSymbol("GBPUSD=X")).toBe(true);
    expect(isValidWatchSymbol("NOT VALID")).toBe(false);
  });
});

describe("watchlist review fixes", () => {
  beforeEach(async () => {
    resetWatchlistStoreForTests();
    localStorage.clear();
    await clearWatchlist();
  });

  it("strips a UTF-8 byte-order mark so the header is still skipped", () => {
    expect(parseWatchlistCsv("\uFEFFsymbol\nAAPL\n")).toEqual(["AAPL"]);
  });

  it("refuses an invalid ticker in addSymbolToList so it cannot reach storage or export", async () => {
    const id = (await loadWatchlistStore()).activeId;
    await addSymbolToList(id, "=HYPERLINK(1)");
    await addSymbolToList(id, "BAD TICKER");
    expect(await loadWatchlist()).toEqual([]);
  });

  it("reports rows over the per-list cap as limited, not as invalid", async () => {
    const id = (await loadWatchlistStore()).activeId;
    const full = Array.from({ length: MAX_SYMBOLS_PER_WATCHLIST }, (_, i) => `S${i}`);
    await importSymbolsToList(id, full);
    const result = await importSymbolsToList(id, ["EXTRA"]);
    expect(result.limited).toEqual(["EXTRA"]);
    expect(result.invalid).toEqual([]);
    expect(result.added).toEqual([]);
  });
});
