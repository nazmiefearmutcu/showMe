/**
 * ASK pane with saved conversations: the sidebar lists sessions, Ctrl+N starts
 * one, and a query inside an open conversation streams over /api/ask/stream
 * (session_id sent, provisional text replaced by the final answer).
 *
 * The sidecar and fetch are mocked; the suite never touches the network.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASKPane } from "./ASK";
import * as router from "@/lib/router";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    sidecarFetch: vi.fn(),
    waitForSidecarReady: vi.fn(async () => "http://127.0.0.1:9"),
    loadSidecarAuthToken: vi.fn(async () => null),
  };
});

import { sidecarFetch } from "@/lib/sidecar";
const sidecarMock = sidecarFetch as unknown as ReturnType<typeof vi.fn>;

const SESSION = {
  id: "s1",
  title: "Apple week",
  created_at: "2026-11-27T09:00:00Z",
  updated_at: "2026-11-28T09:00:00Z",
  message_count: 2,
};

const DETAIL = {
  ...SESSION,
  messages: [
    {
      id: 1,
      role: "user",
      content: "how is apple",
      trace: null,
      meta: null,
      created_at: "2026-11-27T09:00:00Z",
    },
    {
      id: 2,
      role: "assistant",
      content: "Stored apple answer.",
      trace: {
        calls: [{ code: "QUOT", status: "ok", rows: 1, elapsed_ms: 5, sources: ["yahoo"] }],
        phases: [{ name: "plan", elapsed_ms: 2 }],
      },
      meta: {
        method: "lite",
        method_label: "Deterministic answer (Lite mode, no LLM cost)",
        cost_usd: 0,
      },
      created_at: "2026-11-27T09:00:01Z",
    },
  ],
};

/** Waits until the stream has finished (provisional note gone) and the final answer is shown. */
async function waitForAnswer(text: string) {
  await waitFor(() => expect(screen.queryByText(/provisional until/i)).toBeNull(), { timeout: 5000 });
  expect(screen.getByText(text)).toBeInTheDocument();
}

function sseResponse(text: string): Response {
  const frames = [
    `event: phase\ndata: {"name":"plan","status":"start"}\n\n`,
    `event: delta\ndata: ${JSON.stringify({ text: "Streamed " })}\n\n`,
    `event: done\ndata: ${JSON.stringify({
      query: "apple now",
      answer: text,
      method: "lite",
      method_label: "Deterministic answer (Lite mode, no LLM cost)",
      cost_usd: 0,
      elapsed_ms: 30,
      warnings: [],
      trace: {
        calls: [{ code: "QUOT", status: "ok", rows: 2, elapsed_ms: 9, sources: ["yahoo"] }],
        plan: null,
        phases: [],
      },
    })}\n\n`,
  ];
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) controller.enqueue(encoder.encode(frames[i++]));
      else controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  sidecarMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (path.startsWith("/api/llm/cost")) throw new Error("no ledger in tests");
    // The compliance preset checks each question first; no advice wording in these tests.
    if (path === "/api/ai/guard")
      return {
        kind: "query",
        text: "",
        flags: [],
        removed: 0,
        truncated: false,
        original_chars: 0,
        returned_chars: 0,
        advice_request: false,
        compliance_message: null,
      };
    if (path.startsWith("/api/ask/sessions?") || path === "/api/ask/sessions") {
      if (method === "POST")
        return { ...SESSION, id: "s-new", title: "New conversation", message_count: 0 };
      return { sessions: [SESSION], count: 1, query: "" };
    }
    if (path === "/api/ask/sessions/s1" && method === "GET") return DETAIL;
    if (path === "/api/ask/sessions/s1/turns/last" && method === "DELETE")
      return { ...DETAIL, messages: DETAIL.messages.slice(0, 1) };
    if (path === "/api/ask/sessions/s1/turns" && method === "DELETE")
      return { ...DETAIL, messages: [] };
    throw new Error(`unexpected sidecar call: ${method} ${path}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sidecarMock.mockReset();
});

describe("ASK pane - saved conversations", () => {
  it("lists the saved conversations in the sidebar", async () => {
    render(<ASKPane code="ASK" />);
    expect(await screen.findByRole("button", { name: /apple week/i }, { timeout: 5000 })).toBeInTheDocument();
    expect(sidecarMock).toHaveBeenCalledWith("/api/ask/sessions");
  });

  it("Ctrl+N starts a new saved conversation", async () => {
    render(<ASKPane code="ASK" />);
    await screen.findByRole("button", { name: /apple week/i }, { timeout: 5000 });
    fireEvent.keyDown(document.getElementById("ask-composer-input") as HTMLElement, {
      key: "n",
      ctrlKey: true,
    });
    await waitFor(() =>
      expect(sidecarMock).toHaveBeenCalledWith(
        "/api/ask/sessions",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("opening a saved conversation shows its stored answer with the trace", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(await screen.findByRole("button", { name: /apple week/i }, { timeout: 5000 }));
    expect(await screen.findByText("Stored apple answer.")).toBeInTheDocument();
    expect(screen.getByText("how is apple")).toBeInTheDocument();
  });

  it("a query inside an open conversation streams with session_id and replaces the provisional text", async () => {
    const fetchMock = vi.fn(async () => sseResponse("Final apple answer."));
    vi.stubGlobal("fetch", fetchMock);
    render(<ASKPane code="ASK" />);
    fireEvent.click(await screen.findByRole("button", { name: /apple week/i }, { timeout: 5000 }));
    await screen.findByText("Stored apple answer.");

    const ta = document.getElementById("ask-composer-input") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "apple now" } });
    fireEvent.click(screen.getByRole("button", { name: /run query/i }));

    await waitForAnswer("Final apple answer.");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/api/ask/stream");
    expect(JSON.parse(String(init.body))).toMatchObject({
      query: "apple now",
      session_id: "s1",
      mode: "lite",
    });
  });

  it("the latest answer offers Regenerate, which reruns its question", async () => {
    const fetchMock = vi.fn(async () => sseResponse("Regenerated apple answer."));
    vi.stubGlobal("fetch", fetchMock);
    render(<ASKPane code="ASK" />);
    fireEvent.click(await screen.findByRole("button", { name: /apple week/i }, { timeout: 5000 }));
    await screen.findByText("Stored apple answer.");
    fireEvent.click(screen.getByRole("button", { name: "Regenerate last answer" }));
    await waitForAnswer("Regenerated apple answer.");
    const body = JSON.parse(
      String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect(body.query).toBe("how is apple");
    // The stored answer is removed first, so Regenerate replaces it instead of appending a pair.
    expect(sidecarMock).toHaveBeenCalledWith(
      "/api/ask/sessions/s1/turns/last",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("Regenerate after a failed question keeps the older stored answer (nothing stored to replace)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("network down"))));
    render(<ASKPane code="ASK" />);
    fireEvent.click(await screen.findByRole("button", { name: /apple week/i }));
    await screen.findByText("Stored apple answer.");
    const ta = document.getElementById("ask-composer-input") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "apple now" } });
    fireEvent.click(screen.getByRole("button", { name: /run query/i }));
    await screen.findByText("network down");

    fireEvent.keyDown(ta, { key: "r", ctrlKey: true });
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2));
    expect(sidecarMock).not.toHaveBeenCalledWith(
      "/api/ask/sessions/s1/turns/last",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("Clear in a saved conversation also removes its stored turns", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(await screen.findByRole("button", { name: /apple week/i }));
    await screen.findByText("Stored apple answer.");
    fireEvent.click(screen.getByRole("button", { name: "Clear session thread" }));
    await waitFor(() =>
      expect(sidecarMock).toHaveBeenCalledWith(
        "/api/ask/sessions/s1/turns",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
    expect(screen.queryByText("Stored apple answer.")).toBeNull();
  });

  it("refuses to delete the open conversation while a question is still streaming", async () => {
    // A fetch that never settles keeps the question running.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    render(<ASKPane code="ASK" />);
    fireEvent.click(await screen.findByRole("button", { name: /apple week/i }));
    await screen.findByText("Stored apple answer.");
    const ta = document.getElementById("ask-composer-input") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "apple now" } });
    fireEvent.click(screen.getByRole("button", { name: /run query/i }));

    fireEvent.click(await screen.findByRole("button", { name: "Delete conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    expect(await screen.findByText(/stop the running question before deleting/i)).toBeInTheDocument();
    expect(sidecarMock).not.toHaveBeenCalledWith(
      "/api/ask/sessions/s1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});

describe("ASK pane - open conversation survives a remount", () => {
  it("reopens the saved conversation that was open before the remount", async () => {
    sessionStorage.setItem("showme.ask.activeSession.v1", "s1");
    render(<ASKPane code="ASK" />);
    expect(await screen.findByText("Stored apple answer.", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(sidecarMock).toHaveBeenCalledWith("/api/ask/sessions/s1");
    expect(sessionStorage.getItem("showme.ask.activeSession.v1")).toBe("s1");
  });

  it("forgets the link when the conversation no longer exists", async () => {
    sessionStorage.setItem("showme.ask.activeSession.v1", "gone");
    sidecarMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/llm/cost")) throw new Error("no ledger in tests");
      if (path.startsWith("/api/ask/sessions")) {
        if (path === "/api/ask/sessions/gone") throw new Error("404 not found");
        return { sessions: [SESSION], count: 1, query: "" };
      }
      throw new Error(`unexpected sidecar call: ${path}`);
    });
    render(<ASKPane code="ASK" />);
    expect(await screen.findByText(/could not be reopened/i, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(sessionStorage.getItem("showme.ask.activeSession.v1")).toBeNull();
  });

  it("does not call the store when no conversation was open", async () => {
    render(<ASKPane code="ASK" />);
    await screen.findByRole("button", { name: /apple week/i }, { timeout: 5000 });
    expect(sidecarMock).not.toHaveBeenCalledWith("/api/ask/sessions/s1");
  });
});
