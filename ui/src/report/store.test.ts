import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runFunction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/functions", () => ({ runFunction }));

import {
  deleteReport,
  downloadText,
  listReports,
  loadReport,
  printHtml,
  reportFilename,
  saveReport,
} from "./store";
import { createDocument } from "./model";

function envelope(data: unknown) {
  return { code: "RPT", data };
}

describe("report store calls the RPT function", () => {
  beforeEach(() => runFunction.mockReset());

  it("lists saved reports, newest first as the backend orders them", async () => {
    runFunction.mockResolvedValue(
      envelope({
        status: "ok",
        reports: [{ id: "b", title: "B", saved_at: "2026-02", blocks: 2 }],
        skipped: 1,
      }),
    );
    const out = await listReports();
    expect(runFunction).toHaveBeenCalledWith(
      "RPT",
      expect.objectContaining({ params: { action: "list" } }),
    );
    expect(out.reports[0].id).toBe("b");
    expect(out.skipped).toBe(1);
  });

  it("returns an empty list when the backend sends no reports field", async () => {
    runFunction.mockResolvedValue(envelope({ status: "ok" }));
    expect(await listReports()).toEqual({ reports: [], skipped: 0 });
  });

  it("saves the document with the id and title it was given", async () => {
    const doc = createDocument("Note");
    runFunction.mockResolvedValue(
      envelope({
        status: "ok",
        report: { id: "note-1", title: "Note", saved_at: "t", blocks: 0 },
      }),
    );
    const meta = await saveReport(doc, { id: "note-1", title: "Note" });
    const call = runFunction.mock.calls[0];
    expect(call[0]).toBe("RPT");
    expect(call[1].params).toEqual({
      action: "save",
      id: "note-1",
      title: "Note",
      document: doc,
    });
    expect(meta.id).toBe("note-1");
  });

  it("surfaces a backend refusal with its own reason", async () => {
    runFunction.mockResolvedValue(
      envelope({ status: "input_error", reason: "report is larger than 2 MB" }),
    );
    await expect(saveReport(createDocument("x"), { title: "x" })).rejects.toThrow(
      "report is larger than 2 MB",
    );
  });

  it("throws when the save is not confirmed", async () => {
    runFunction.mockResolvedValue(envelope({ status: "ok" }));
    await expect(saveReport(createDocument("x"), { title: "x" })).rejects.toThrow(
      /did not confirm/,
    );
  });

  it("opens a saved report and throws with the reason when it is missing", async () => {
    runFunction.mockResolvedValueOnce(
      envelope({
        status: "ok",
        report: { id: "r", title: "R", saved_at: "t", document: { blocks: [] } },
      }),
    );
    expect((await loadReport("r")).id).toBe("r");
    runFunction.mockResolvedValueOnce(
      envelope({ status: "empty", reason: "no saved report 'gone'" }),
    );
    await expect(loadReport("gone")).rejects.toThrow("no saved report 'gone'");
  });

  it("reports whether a delete removed the file", async () => {
    runFunction.mockResolvedValueOnce(envelope({ status: "ok", deleted: true }));
    expect(await deleteReport("a")).toBe(true);
    runFunction.mockResolvedValueOnce(envelope({ status: "empty", deleted: false }));
    expect(await deleteReport("a")).toBe(false);
  });
});

describe("browser file and print helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names files from the title, a date stamp and the extension", () => {
    expect(
      reportFilename("Macro Note: Q3 / 2026!", "html", new Date("2026-11-29T12:00:00Z")),
    ).toBe("macro-note-q3-2026-2026-11-29.html");
    expect(reportFilename("   ", "html", new Date("2026-11-29T12:00:00Z"))).toBe(
      "report-2026-11-29.html",
    );
  });

  it("downloads text through an object URL and reports success", () => {
    const create = vi.fn(() => "blob:x");
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.fn();
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag === "a") (el as HTMLAnchorElement).click = click;
      return el;
    });
    expect(downloadText("r.html", "<p>x</p>")).toBe(true);
    expect(create).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("reports failure instead of throwing when the browser cannot download", () => {
    vi.stubGlobal("URL", {
      createObjectURL: () => {
        throw new Error("no blobs");
      },
      revokeObjectURL: vi.fn(),
    });
    expect(downloadText("r.html", "x")).toBe(false);
    vi.unstubAllGlobals();
  });

  it("reports a refused print through the callback", () => {
    vi.useFakeTimers();
    const onRefused = vi.fn();
    const realCreate = document.createElement.bind(document);
    let frame: HTMLIFrameElement | null = null;
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag === "iframe") {
        frame = el as HTMLIFrameElement;
        Object.defineProperty(frame, "contentWindow", {
          value: {
            focus: vi.fn(),
            print: () => {
              throw new Error("print refused");
            },
          },
          configurable: true,
        });
      }
      return el;
    });
    expect(printHtml("<p>x</p>", onRefused)).toBe(true);
    (frame as unknown as HTMLIFrameElement).onload?.(new Event("load"));
    expect(onRefused).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it("does not report a refusal when the print is sent", () => {
    vi.useFakeTimers();
    const onRefused = vi.fn();
    const realCreate = document.createElement.bind(document);
    let frame: HTMLIFrameElement | null = null;
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag === "iframe") {
        frame = el as HTMLIFrameElement;
        Object.defineProperty(frame, "contentWindow", {
          value: { focus: vi.fn(), print: vi.fn() },
          configurable: true,
        });
      }
      return el;
    });
    printHtml("<p>x</p>", onRefused);
    (frame as unknown as HTMLIFrameElement).onload?.(new Event("load"));
    expect(onRefused).not.toHaveBeenCalled();
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it("prints through a hidden frame and removes it afterwards", () => {
    vi.useFakeTimers();
    const print = vi.fn();
    const realCreate = document.createElement.bind(document);
    let frame: HTMLIFrameElement | null = null;
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = realCreate(tag);
      if (tag === "iframe") {
        frame = el as HTMLIFrameElement;
        Object.defineProperty(frame, "contentWindow", {
          value: { focus: vi.fn(), print },
          configurable: true,
        });
      }
      return el;
    });
    expect(printHtml("<p>x</p>")).toBe(true);
    const f = frame as unknown as HTMLIFrameElement;
    expect(f.getAttribute("aria-hidden")).toBe("true");
    f.onload?.(new Event("load"));
    expect(print).toHaveBeenCalled();
    vi.runAllTimers();
    expect(document.body.contains(f)).toBe(false);
    vi.useRealTimers();
  });
});
