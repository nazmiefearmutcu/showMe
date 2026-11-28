/**
 * Welcome brief sourcing: every rendered brief line names a publisher and links
 * to its article. Lines without a publisher or a valid http(s) link are dropped
 * rather than shown under the sourced style.
 */
import { describe, expect, it } from "vitest";
import { buildBriefItems } from "./Welcome";

describe("buildBriefItems sourcing", () => {
  it("keeps a headline only when it has both a publisher and an http(s) url", () => {
    const items = buildBriefItems({
      articles: [
        { title: "Sourced", publisher: "Reuters", url: "https://example.com/a", symbol: "THYAO" },
        { title: "No publisher", url: "https://example.com/b" },
        { title: "No link", publisher: "Bloomberg" },
        { title: "Bad scheme", publisher: "Dow Jones", url: "javascript:alert(1)" },
      ],
    } as never);
    expect(items.map((i) => i.text)).toEqual(["Sourced"]);
    expect(items[0]).toMatchObject({
      source: "Reuters",
      url: "https://example.com/a",
      tag: "THYAO",
    });
  });

  it("returns nothing for a missing payload", () => {
    expect(buildBriefItems(null)).toEqual([]);
    expect(buildBriefItems(undefined)).toEqual([]);
  });
});
