import { describe, expect, it } from "vitest";
import { buildNodeCatalog } from "./catalog";
import { DRAFT_STORAGE_KEY, loadDraft, saveDraft, type DraftStorage } from "./draft";
import { emptyGraph, addNode } from "./graph-ops";

const catalog = buildNodeCatalog([]);

function memoryStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function throwingStorage(): DraftStorage {
  return {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("quota exceeded");
    },
  };
}

describe("draft persistence", () => {
  it("saves a workflow and loads it back unchanged", () => {
    const storage = memoryStorage();
    const base = emptyGraph("w1", "Morning check");
    const added = addNode(base, catalog, "transform.filter", { x: 10, y: 20 });
    const saved = saveDraft(storage, added.graph, () => "2026-11-29T09:00:00.000Z");
    expect(saved.ok).toBe(true);
    expect(storage.data.has(DRAFT_STORAGE_KEY)).toBe(true);

    const loaded = loadDraft(storage, catalog);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value.graph.name).toBe("Morning check");
    expect(loaded.value.graph.nodes.map((n) => n.kind)).toEqual(["transform.filter"]);
    expect(loaded.value.draft.savedAt).toBe("2026-11-29T09:00:00.000Z");
  });

  it("reports unavailable storage instead of throwing", () => {
    expect(saveDraft(null, emptyGraph("w")).ok).toBe(false);
    expect(loadDraft(null, catalog).ok).toBe(false);
    const blocked = saveDraft(throwingStorage(), emptyGraph("w"));
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toContain("quota exceeded");
    const unreadable = loadDraft(throwingStorage(), catalog);
    expect(unreadable.ok).toBe(false);
  });

  it("says when there is no draft and rejects malformed content", () => {
    const storage = memoryStorage();
    const none = loadDraft(storage, catalog);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toBe("No saved draft.");

    storage.setItem(DRAFT_STORAGE_KEY, "{not json");
    expect(loadDraft(storage, catalog).ok).toBe(false);

    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ savedAt: "x" }));
    const malformed = loadDraft(storage, catalog);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.reason).toContain("malformed");
  });
});

describe("readDraftSummary", () => {
  it("returns the listing fields of a saved draft", async () => {
    const { readDraftSummary } = await import("./draft");
    const storage = memoryStorage();
    const base = emptyGraph("w2", "Listing");
    saveDraft(storage, addNode(base, catalog, "transform.filter", { x: 1, y: 1 }).graph, () => "2026-11-29T10:00:00.000Z");
    const summary = readDraftSummary(storage);
    expect(summary).toEqual({ savedAt: "2026-11-29T10:00:00.000Z", name: "Listing", nodeCount: 1 });
  });

  it("returns null for empty, blocked or malformed storage", async () => {
    const { readDraftSummary } = await import("./draft");
    expect(readDraftSummary(null)).toBeNull();
    expect(readDraftSummary(memoryStorage())).toBeNull();
    expect(readDraftSummary(throwingStorage())).toBeNull();
    const bad = memoryStorage();
    bad.setItem(DRAFT_STORAGE_KEY, "not json");
    expect(readDraftSummary(bad)).toBeNull();
  });
});
