import { afterEach, describe, expect, it } from "vitest";
import { mirrorUrlParams, readUrlParam, withUrlParams } from "./url-state";

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("readUrlParam", () => {
  it("returns the value for a present key", () => {
    expect(readUrlParam("tab", "?tab=book")).toBe("book");
  });

  it("returns null for a missing or empty key", () => {
    expect(readUrlParam("tab", "?other=1")).toBeNull();
    expect(readUrlParam("tab", "?tab=")).toBeNull();
    expect(readUrlParam("tab", "")).toBeNull();
  });

  it("reads window.location when no search string is given", () => {
    window.history.replaceState(null, "", "/?tab=trades");
    expect(readUrlParam("tab")).toBe("trades");
  });
});

describe("withUrlParams", () => {
  it("sets, replaces and removes keys without touching others", () => {
    const href = "http://localhost/page?keep=1&tab=old";
    const next = withUrlParams(href, { tab: "book", market: "abc", keep: null });
    const url = new URL(next);
    expect(url.searchParams.get("tab")).toBe("book");
    expect(url.searchParams.get("market")).toBe("abc");
    expect(url.searchParams.has("keep")).toBe(false);
  });

  it("returns the same href when nothing changes", () => {
    const href = "http://localhost/page?tab=book";
    expect(withUrlParams(href, { tab: "book" })).toBe(href);
    expect(withUrlParams(href, { missing: null })).toBe(href);
  });
});

describe("mirrorUrlParams", () => {
  it("writes the query with replaceState and keeps the history length", () => {
    window.history.replaceState(null, "", "/view");
    const before = window.history.length;
    mirrorUrlParams({ poly_tab: "book" });
    expect(window.location.search).toBe("?poly_tab=book");
    expect(window.location.pathname).toBe("/view");
    expect(window.history.length).toBe(before);
    mirrorUrlParams({ poly_tab: null });
    expect(window.location.search).toBe("");
  });
});
