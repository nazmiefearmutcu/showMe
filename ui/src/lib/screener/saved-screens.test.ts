import { beforeEach, describe, expect, it } from "vitest";
import {
  SAVED_SCREENS_KEY,
  findSavedScreen,
  matchDelta,
  readSavedScreens,
  recordScreenRun,
  removeSavedScreen,
  upsertSavedScreen,
  writeSavedScreens,
  type SavedScreen,
} from "./saved-screens";

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k: string) => m.get(k) ?? null,
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
  };
}

const at = "2026-11-01T10:00:00.000Z";

describe("upsertSavedScreen", () => {
  it("appends a new screen with no run history", () => {
    const { list, replaced } = upsertSavedScreen(
      [],
      { name: "Megacaps", dsl: "marketCap > 1B", universe: "SP500", limit: 50 },
      at,
    );
    expect(replaced).toBe(false);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: "Megacaps",
      saved_at: at,
      last_matched: null,
      previous_matched: null,
    });
  });

  it("replaces an existing screen with the same name, ignoring case and spacing", () => {
    const first = upsertSavedScreen(
      [],
      { name: "Value", dsl: "pe < 10", universe: "SP500", limit: 25 },
      at,
    ).list;
    const second = upsertSavedScreen(
      first,
      { name: "  value ", dsl: "pe < 12", universe: "SP500", limit: 50 },
      at,
    );
    expect(second.replaced).toBe(true);
    expect(second.list).toHaveLength(1);
    expect(second.list[0].dsl).toBe("pe < 12");
    expect(second.list[0].last_matched).toBeNull();
  });
});

describe("run history", () => {
  it("moves the previous latest count to previous_matched on each run", () => {
    let list: SavedScreen[] = upsertSavedScreen(
      [],
      { name: "A", dsl: "pe < 20", universe: "SP500", limit: 50 },
      at,
    ).list;
    list = recordScreenRun(list, "A", 40, "2026-11-02T00:00:00.000Z");
    expect(list[0].last_matched).toBe(40);
    expect(list[0].previous_matched).toBeNull();
    list = recordScreenRun(list, "A", 43, "2026-11-03T00:00:00.000Z");
    expect(list[0].previous_matched).toBe(40);
    expect(matchDelta(list[0])).toBe(3);
    expect(list[0].last_run_at).toBe("2026-11-03T00:00:00.000Z");
  });

  it("reports no delta until two runs exist", () => {
    const list = recordScreenRun(
      upsertSavedScreen(
        [],
        { name: "B", dsl: "beta < 1", universe: "SP500", limit: 50 },
        at,
      ).list,
      "B",
      7,
    );
    expect(matchDelta(list[0])).toBeNull();
  });
});

describe("removeSavedScreen and findSavedScreen", () => {
  it("removes by name and finds by name case-insensitively", () => {
    const list = upsertSavedScreen(
      upsertSavedScreen(
        [],
        { name: "Keep", dsl: "pe < 9", universe: "SP500", limit: 50 },
        at,
      ).list,
      { name: "Drop", dsl: "pe < 8", universe: "SP500", limit: 50 },
      at,
    ).list;
    expect(findSavedScreen(list, "keep")?.name).toBe("Keep");
    expect(removeSavedScreen(list, "DROP").map((s) => s.name)).toEqual(["Keep"]);
  });
});

describe("localStorage adapter", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = memStorage();
  });

  it("round-trips through storage under the versioned key", () => {
    const list = upsertSavedScreen(
      [],
      { name: "Round", dsl: "pe < 15", universe: "SP500", limit: 50 },
      at,
    ).list;
    expect(writeSavedScreens(list, storage)).toBe(true);
    expect(storage.getItem(SAVED_SCREENS_KEY)).not.toBeNull();
    expect(readSavedScreens(storage)).toEqual(list);
  });

  it("drops malformed entries and duplicate names on read", () => {
    storage.setItem(
      SAVED_SCREENS_KEY,
      JSON.stringify([
        { name: "Good", dsl: "pe < 5" },
        { name: "", dsl: "pe < 5" },
        { name: "Empty query", dsl: "   " },
        "not an object",
        { name: "good", dsl: "pe < 6" },
      ]),
    );
    const read = readSavedScreens(storage);
    expect(read.map((s) => s.name)).toEqual(["Good"]);
    expect(read[0].universe).toBe("SP500");
    expect(read[0].limit).toBe(50);
  });

  it("returns an empty list for corrupt JSON or a non-array payload", () => {
    storage.setItem(SAVED_SCREENS_KEY, "{not json");
    expect(readSavedScreens(storage)).toEqual([]);
    storage.setItem(SAVED_SCREENS_KEY, JSON.stringify({ name: "x" }));
    expect(readSavedScreens(storage)).toEqual([]);
  });

  it("never throws when the store is blocked or full", () => {
    const blocked = {
      ...memStorage(),
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    } as unknown as Storage;
    expect(readSavedScreens(blocked)).toEqual([]);
    expect(writeSavedScreens([], blocked)).toBe(false);
  });
});
