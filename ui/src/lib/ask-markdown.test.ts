/**
 * ASK export: conversation Markdown with trace tables, honest gaps as dashes,
 * pipe escaping, file naming, and the clipboard / download failure paths.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskSessionDetail, AskStoredMessage } from "./ask";
import {
  copyText,
  exportFileName,
  mdCell,
  messageMarkdown,
  sessionMarkdown,
  traceTableMarkdown,
} from "./ask-markdown";

const answer: AskStoredMessage = {
  id: 2,
  role: "assistant",
  content: "Apple closed higher.",
  trace: {
    calls: [
      {
        n: 1,
        code: "QUOT",
        status: "ok",
        rows: 1,
        elapsed_ms: 12.4,
        as_of: "2026-11-29",
        sources: ["yahoo"],
      },
      {
        n: 2,
        code: "NEWS",
        status: "error",
        rows: null,
        elapsed_ms: null,
        as_of: null,
        sources: [],
      },
    ],
  },
  meta: { method_label: "Deterministic answer (Lite mode, no LLM cost)", cost_usd: 0 },
  created_at: "2026-11-29T10:00:00Z",
};

describe("mdCell", () => {
  it("writes a dash for missing values and escapes pipes and newlines", () => {
    expect(mdCell(null)).toBe("—");
    expect(mdCell(undefined)).toBe("—");
    expect(mdCell("")).toBe("—");
    expect(mdCell(0)).toBe("0");
    expect(mdCell("a|b\nc")).toBe("a\\|b c");
  });
});

describe("traceTableMarkdown", () => {
  it("lists each call with status, rows and elapsed, and dashes for unknowns", () => {
    const md = traceTableMarkdown(answer.trace?.calls as never);
    expect(md).toContain(
      "| # | Function | Status | Rows | Elapsed (ms) | Sources | As of |",
    );
    expect(md).toContain("| 1 | QUOT | ok | 1 | 12 | yahoo | 2026-11-29 |");
    expect(md).toContain("| 2 | NEWS | error | — | — | — | — |");
  });

  it("says so when an answer recorded no calls", () => {
    expect(traceTableMarkdown([])).toMatch(/No function calls/);
  });
});

describe("messageMarkdown", () => {
  it("writes a user turn as a heading and an answer with its method and trace", () => {
    const user: AskStoredMessage = {
      ...answer,
      id: 1,
      role: "user",
      content: "how is apple",
    };
    expect(messageMarkdown(user)).toBe("### You\n\nhow is apple");
    const md = messageMarkdown(answer);
    expect(md).toContain("### showMe");
    expect(md).toContain("Apple closed higher.");
    expect(md).toContain(
      "_Method: Deterministic answer (Lite mode, no LLM cost) · cost $0.0000_",
    );
    expect(md).toContain("| 1 | QUOT |");
  });
});

describe("messageMarkdown cost gap", () => {
  it("says the cost was not reported instead of writing $0 when the figure is missing", () => {
    const answer: AskStoredMessage = {
      id: 3,
      role: "assistant",
      content: "Apple closed higher.",
      trace: null,
      meta: { method: "llm", cost_usd: null },
      created_at: "2026-11-29T10:00:00Z",
    };
    const md = messageMarkdown(answer);
    expect(md).toContain("_Method: llm · cost not reported_");
    expect(md).not.toContain("$0.0000");
  });
});

describe("sessionMarkdown", () => {
  const session: AskSessionDetail = {
    id: "s1",
    title: "Apple week",
    created_at: "2026-11-29T09:00:00Z",
    updated_at: "2026-11-29T10:00:00Z",
    message_count: 2,
    messages: [{ ...answer, id: 1, role: "user", content: "how is apple" }, answer],
  };

  it("exports the title, every message, and a provenance footer", () => {
    const md = sessionMarkdown(session, new Date("2026-11-29T12:00:00Z"));
    expect(md.startsWith("# Apple week\n")).toBe(true);
    expect(md).toContain("_Exported 2026-11-29T12:00:00.000Z · 2 messages");
    expect(md).toContain("### You");
    expect(md.indexOf("### You")).toBeLessThan(md.indexOf("### showMe"));
    expect(md).toMatch(/A dash means the value was not reported/);
  });
});

describe("exportFileName", () => {
  it("slugs the title and adds the export date", () => {
    expect(exportFileName("  Apple: week #1!  ", new Date("2026-11-29T00:00:00Z"))).toBe(
      "showme-ask-apple-week-1-2026-11-29.md",
    );
    expect(exportFileName("!!!", new Date("2026-11-29T00:00:00Z"))).toBe(
      "showme-ask-conversation-2026-11-29.md",
    );
  });
});

describe("copyText", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns true when the clipboard accepts the text", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await expect(copyText("hello")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
    vi.unstubAllGlobals();
  });

  it("returns false (never throws) when the clipboard is blocked", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    await expect(copyText("x")).resolves.toBe(false);
    vi.unstubAllGlobals();
  });
});
