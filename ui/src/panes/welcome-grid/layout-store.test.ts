import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidLayout, moveItem, resizeItem } from "./layout-math";
import {
  DEFAULT_TEMPLATE_ID,
  LAYOUT_STORAGE_PREFIX,
  layoutStorageKey,
  loadLayout,
  resetLayout,
  saveLayout,
} from "./layout-store";
import { GRID_TEMPLATES, layoutFromTemplate, templateById } from "./templates";
import {
  WIDGET_KINDS,
  WIDGET_KIND_IDS,
  nextInstanceId,
  widgetDef,
} from "./widget-registry";

const overview = layoutFromTemplate(templateById(DEFAULT_TEMPLATE_ID)!);

describe("layout-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("uses the default template when nothing is saved", () => {
    expect(loadLayout("alice")).toEqual(overview);
  });

  it("round-trips a saved layout per scope", () => {
    const moved = resizeItem(overview, "watchlist", 12, 8);
    expect(moved).not.toEqual(overview);
    expect(saveLayout("alice", moved)).toBe(true);
    expect(loadLayout("alice")).toEqual(moved);
    expect(loadLayout("bob")).toEqual(overview);
  });

  it("stores under a versioned, prefixed key", () => {
    saveLayout("alice", overview);
    expect(window.localStorage.getItem(`${LAYOUT_STORAGE_PREFIX}alice`)).not.toBeNull();
    expect(layoutStorageKey("  ")).toBe(`${LAYOUT_STORAGE_PREFIX}local`);
  });

  it("falls back to the default when stored JSON is corrupt", () => {
    window.localStorage.setItem(layoutStorageKey("alice"), "{not json");
    expect(loadLayout("alice")).toEqual(overview);
  });

  it("falls back to the default when stored layout is from another schema", () => {
    window.localStorage.setItem(
      layoutStorageKey("alice"),
      JSON.stringify({ version: 9, items: [] }),
    );
    expect(loadLayout("alice")).toEqual(overview);
  });

  it("drops stored widgets whose kind no longer exists", () => {
    window.localStorage.setItem(
      layoutStorageKey("alice"),
      JSON.stringify({
        version: 1,
        items: [{ id: "removed-widget", kind: "removed-widget", x: 0, y: 0, w: 4, h: 4 }],
      }),
    );
    expect(loadLayout("alice").items).toEqual([]);
  });

  it("reset removes the saved layout", () => {
    const moved = moveItem(overview, "brief", 6, 3);
    saveLayout("alice", moved);
    expect(resetLayout("alice")).toBe(true);
    expect(loadLayout("alice")).toEqual(overview);
  });

  it("never throws when storage throws", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(loadLayout("alice")).toEqual(overview);
    expect(saveLayout("alice", overview)).toBe(false);
    expect(resetLayout("alice")).toBe(false);
  });
});

describe("templates", () => {
  it("defines six named templates with unique ids", () => {
    expect(GRID_TEMPLATES).toHaveLength(6);
    expect(new Set(GRID_TEMPLATES.map((t) => t.id)).size).toBe(6);
  });

  it("every template builds a valid, compact layout using only known kinds", () => {
    for (const template of GRID_TEMPLATES) {
      const layout = layoutFromTemplate(template);
      expect(isValidLayout(layout), template.id).toBe(true);
      for (const it of layout.items) {
        expect(WIDGET_KIND_IDS.has(it.kind), `${template.id}:${it.kind}`).toBe(true);
      }
      const minY = Math.min(...layout.items.map((it) => it.y));
      expect(minY, template.id).toBe(0);
    }
  });

  it("looks templates up by id", () => {
    expect(templateById("trader")?.name).toBe("Trader");
    expect(templateById("nope")).toBeUndefined();
  });
});

describe("widget registry", () => {
  it("has unique kinds with sane default sizes", () => {
    expect(new Set(WIDGET_KINDS.map((d) => d.kind)).size).toBe(WIDGET_KINDS.length);
    for (const def of WIDGET_KINDS) {
      expect(def.w).toBeGreaterThanOrEqual(def.minW);
      expect(def.h).toBeGreaterThanOrEqual(def.minH);
    }
    expect(widgetDef("movers")?.title).toBe("Movers");
    expect(widgetDef("nope")).toBeUndefined();
  });

  it("names new instances without colliding with placed ids", () => {
    expect(nextInstanceId("brief", new Set())).toBe("brief");
    expect(nextInstanceId("brief", new Set(["brief"]))).toBe("brief-2");
    expect(nextInstanceId("brief", new Set(["brief", "brief-2"]))).toBe("brief-3");
  });
});
