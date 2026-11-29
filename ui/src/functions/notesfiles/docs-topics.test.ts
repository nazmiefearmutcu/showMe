import { describe, expect, it } from "vitest";
import {
  DOCS_CATEGORIES,
  DOCS_TOPICS,
  docsTopicById,
  filterDocsTopics,
} from "./docs-topics";

describe("bundled help topics", () => {
  it("has unique ids and every topic starts with a level-one heading", () => {
    const ids = DOCS_TOPICS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const topic of DOCS_TOPICS) {
      expect(topic.body.startsWith("# ")).toBe(true);
      expect(DOCS_CATEGORIES).toContain(topic.category);
    }
  });

  it("covers the required guides", () => {
    for (const id of [
      "getting-started",
      "data-honesty",
      "notes-and-files",
      "keyboard-shortcuts",
    ]) {
      expect(docsTopicById(id)).toBeDefined();
    }
  });

  it("filters by title or body, case-insensitively, and returns all for an empty query", () => {
    expect(filterDocsTopics("")).toHaveLength(DOCS_TOPICS.length);
    expect(filterDocsTopics("SHORTCUT").map((t) => t.id)).toEqual(["keyboard-shortcuts"]);
    expect(filterDocsTopics("zzz-no-match")).toEqual([]);
  });

  it("documents the FILES keys and limits the pane implements", () => {
    const files = docsTopicById("notes-and-files")!.body;
    const keys = docsTopicById("keyboard-shortcuts")!.body;
    expect(keys).toContain("**F2**");
    expect(keys).toContain("**Delete**");
    expect(files).toContain("65,536");
    expect(files).toContain("20 MB");
  });
});
