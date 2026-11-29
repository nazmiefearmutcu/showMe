import { describe, expect, it } from "vitest";
import {
  MCP_CATALOG,
  catalogCommandPreview,
  catalogEntryById,
  catalogToDraft,
} from "./mcp-catalog";
import { validateServerDraft } from "./mcp";

describe("MCP catalog", () => {
  it("has unique ids and only stdio entries with a command", () => {
    const ids = MCP_CATALOG.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of MCP_CATALOG) {
      expect(entry.transport).toBe("stdio");
      expect(entry.command.length).toBeGreaterThan(0);
      expect(entry.sourceUrl).toMatch(/^https:\/\//);
      expect(entry.installNote.length).toBeGreaterThan(0);
    }
  });

  it("looks entries up by id and returns null for unknown ids", () => {
    expect(catalogEntryById("git")?.name).toBe("Git");
    expect(catalogEntryById("nope")).toBeNull();
  });

  it("previews the exact command, quoting arguments that contain spaces", () => {
    const entry = catalogEntryById("git");
    expect(entry).not.toBeNull();
    expect(catalogCommandPreview(entry!)).toBe(
      'uvx mcp-server-git --repository "<path to the repository>"',
    );
  });

  it("pre-fills a draft that validates without environment values", () => {
    const entry = catalogEntryById("memory");
    expect(entry).not.toBeNull();
    const draft = catalogToDraft(entry!);
    expect(draft.envText).toBe("");
    expect(draft.argsText).toBe("-y\n@modelcontextprotocol/server-memory");
    expect(validateServerDraft(draft)).toEqual([]);
  });
});
