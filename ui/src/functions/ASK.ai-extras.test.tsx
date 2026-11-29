/**
 * ASK with the AI extras wired in: the compliance preset declines advice
 * questions before anything is sent, the Tools and History views switch in
 * place of the chat, and dictation stays hidden where the webview has no
 * speech recogniser.
 *
 * The sidecar and fetch are mocked; the suite never touches the network.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASKPane } from "./ASK";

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

const ADVICE = "Should I buy NVDA this week?";

function routeSidecar() {
  sidecarMock.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/ask/sessions") return { sessions: [], count: 0, query: "" };
    if (path === "/api/ai/guard") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; kind: string };
      const advice = body.kind === "query" && /should i buy/i.test(body.text);
      return {
        kind: body.kind,
        text: body.text,
        flags: [],
        removed: 0,
        truncated: false,
        original_chars: body.text.length,
        returned_chars: body.text.length,
        advice_request: advice,
        compliance_message: advice
          ? "showMe does not give personalised investment advice."
          : null,
      };
    }
    throw new Error(`unexpected sidecar path in test: ${path}`);
  });
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  routeSidecar();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ASK AI extras", () => {
  it("declines an advice question with the compliance preset on and never starts a stream", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("no network in tests");
    });
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("button", { name: "Compliance: off" }));
    expect(localStorage.getItem("showme.ask.compliance")).toBe("on");

    const input = screen.getByLabelText("Type your query") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: ADVICE } });
    fireEvent.click(screen.getByRole("button", { name: "Run query" }));

    await waitFor(() =>
      expect(screen.getByTestId("ask-notice")).toHaveTextContent(
        "does not give personalised investment advice",
      ),
    );
    const streamCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes("/api/ask/stream"),
    );
    expect(streamCalls).toHaveLength(0);
    expect(input.value).toBe(ADVICE);
  });

  it("does not re-send a declined question through regenerate", async () => {
    const stored = {
      id: "s1",
      title: "Advice",
      created_at: "2026-11-28T09:00:00Z",
      updated_at: "2026-11-28T09:00:00Z",
      message_count: 2,
      messages: [
        { id: 1, role: "user", content: ADVICE, trace: null, meta: null, created_at: "2026-11-28T09:00:00Z" },
        { id: 2, role: "assistant", content: "Earlier answer.", trace: null, meta: null, created_at: "2026-11-28T09:00:01Z" },
      ],
    };
    sidecarMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/ask/sessions") {
        return { sessions: [stored], count: 1, query: "" };
      }
      if (path === "/api/ask/sessions/s1") return stored;
      if (path === "/api/ai/guard") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; kind: string };
        const advice = body.kind === "query" && /should i buy/i.test(body.text);
        return {
          kind: body.kind,
          text: body.text,
          flags: [],
          removed: 0,
          truncated: false,
          original_chars: body.text.length,
          returned_chars: body.text.length,
          advice_request: advice,
          compliance_message: advice ? "showMe does not give personalised investment advice." : null,
        };
      }
      throw new Error(`unexpected sidecar path in test: ${path}`);
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("no network in tests");
    });
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("button", { name: "Compliance: off" }));
    fireEvent.click(await screen.findByRole("button", { name: /Advice/ }));
    await waitFor(() => expect(screen.getByText(ADVICE)).toBeInTheDocument());

    fireEvent.keyDown(screen.getByLabelText("Type your query"), { key: "r", ctrlKey: true });

    await waitFor(() =>
      expect(screen.getByTestId("ask-notice")).toHaveTextContent(
        "does not give personalised investment advice",
      ),
    );
    const streamCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes("/api/ask/stream"),
    );
    expect(streamCalls).toHaveLength(0);
  });

  it("switches to the Tools view and back to Chat", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("tab", { name: "Tools" }));
    expect(screen.getByLabelText("Tool catalogue")).toBeInTheDocument();
    expect(screen.queryByLabelText("Type your query")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.getByLabelText("Type your query")).toBeInTheDocument();
  });

  it("shows the run history view", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByLabelText("Run history")).toBeInTheDocument();
  });

  it("hides dictation where the webview has no speech recogniser", () => {
    render(<ASKPane code="ASK" />);
    expect(screen.queryByTestId("ask-dictate")).toBeNull();
  });
});
