import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ask-tasks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask-tasks")>();
  return {
    ...actual,
    listAskTasks: vi.fn(),
    createAskTask: vi.fn(),
    pauseAskTask: vi.fn(),
    resumeAskTask: vi.fn(),
    cancelAskTask: vi.fn(),
    deleteAskTask: vi.fn(),
    replyAskTask: vi.fn(),
  };
});

import {
  cancelAskTask,
  createAskTask,
  listAskTasks,
  replyAskTask,
  type AskTask,
} from "@/lib/ask-tasks";
import {
  activeCount,
  AskTasks,
  callLine,
  guardNotes,
  progressLine,
  stateLabel,
  visibleActions,
} from "./AskTasks";

const listMock = listAskTasks as unknown as ReturnType<typeof vi.fn>;
const createMock = createAskTask as unknown as ReturnType<typeof vi.fn>;
const replyMock = replyAskTask as unknown as ReturnType<typeof vi.fn>;
const cancelMock = cancelAskTask as unknown as ReturnType<typeof vi.fn>;

const DONE: AskTask = {
  id: "t1",
  session_id: null,
  query: "price of AAPL",
  mode: "lite",
  state: "done",
  terminal: true,
  actions: ["delete"],
  progress: [
    { kind: "start", mode: "lite" },
    { kind: "function", code: "DES", status: "ok", rows: 1, elapsed_ms: 4.2 },
  ],
  progress_count: 2,
  result: {
    answer: "AAPL closed at 190.0 [1].",
    method: "deterministic",
    method_label: "Deterministic answer (Lite mode, no LLM cost)",
    method_reason: "lite",
    provider: null,
    model_used: null,
    cost_usd: 0,
    warnings: [],
    trace: { guard: [{ stage: "compliance", advice_request: false }] },
    generated_at: "2026-11-29T10:00:00+00:00",
    elapsed_ms: 9,
  },
  question: null,
  reply: null,
  error: null,
  cost_usd: 0,
  created_at: "2026-11-29T09:59:00+00:00",
  updated_at: "2026-11-29T10:00:00+00:00",
};

const WAITING: AskTask = {
  ...DONE,
  id: "t2",
  query: "how is the stock doing",
  state: "needs_input",
  terminal: false,
  actions: ["reply", "cancel"],
  progress: [{ kind: "input", question: "Which symbol should showMe look up?" }],
  progress_count: 1,
  result: null,
  question: "Which symbol should showMe look up? Reply with a ticker, for example AAPL.",
};

beforeEach(() => {
  listMock.mockResolvedValue({ tasks: [DONE, WAITING], count: 2 });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("task helpers", () => {
  it("labels every state", () => {
    expect(stateLabel("needs_input")).toBe("Needs input");
    expect(stateLabel("cancelled")).toBe("Cancelled");
  });

  it("counts only states the backend still works on", () => {
    expect(
      activeCount([{ state: "running" }, { state: "done" }, { state: "needs_input" }]),
    ).toBe(2);
  });

  it("shows a dash for a missing row count or timing instead of zero", () => {
    expect(
      progressLine({
        kind: "function",
        code: "DES",
        status: "ok",
        rows: 1,
        elapsed_ms: 4.2,
      }),
    ).toBe("DES · ok · 1 row · 4 ms");
    expect(
      progressLine({
        kind: "function",
        code: "PORT",
        status: "degraded",
        rows: null,
        elapsed_ms: null,
      }),
    ).toBe("PORT · degraded · rows — · — ms");
  });

  it("orders controls with reply first and shows delete only for finished tasks", () => {
    expect(visibleActions({ actions: ["cancel", "reply", "pause"] })).toEqual([
      "reply",
      "pause",
      "cancel",
    ]);
    expect(visibleActions({ actions: ["delete"] })).toEqual(["delete"]);
  });

  it("explains each guard decision in plain words", () => {
    const notes = guardNotes([
      { stage: "compliance", advice_request: true },
      { stage: "plan", blocked: true, code: "EMSX" },
      { stage: "narration", flags: ["override_instructions"], removed: 2 },
      { stage: "compliance", advice_request: false },
    ]);
    expect(notes).toEqual([
      "Advice request declined by the compliance preset",
      "Plan step EMSX refused (destructive function)",
      "Instruction-like text removed from narration (2)",
    ]);
    expect(guardNotes(undefined)).toEqual([]);
  });
});

describe("data-used lines", () => {
  it("states the as-of time of each data call, or says none was reported", () => {
    const withTime = callLine({
      code: "DES",
      status: "ok",
      rows: 1,
      as_of: "2026-11-29T10:00:00+00:00",
    });
    expect(withTime.startsWith("DES · ok · 1 row · as of ")).toBe(true);
    expect(callLine({ code: "TOP", status: "ok", rows: null, as_of: null })).toBe(
      "TOP · ok · rows — · as of not reported",
    );
  });
});

describe("AskTasks pane", () => {
  it("lists tasks with their state and has no manual refresh control", async () => {
    render(<AskTasks />);
    expect(await screen.findByRole("button", { name: /price of AAPL/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /how is the stock doing/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    expect(screen.getByText(/2 tasks · 1 active/)).toBeTruthy();
  });

  it("shows a finished task's steps, answer and method", async () => {
    render(<AskTasks />);
    fireEvent.click(await screen.findByRole("button", { name: /price of AAPL/ }));
    const detail = await screen.findByTestId("ask-task-detail");
    expect(detail.textContent).toContain("DES · ok · 1 row · 4 ms");
    expect(detail.textContent).toContain("AAPL closed at 190.0 [1].");
    expect(detail.textContent).toContain("Deterministic answer (Lite mode, no LLM cost)");
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  it("shows which data calls the answer used, each with its own as-of", async () => {
    const withCalls: AskTask = {
      ...DONE,
      id: "t9",
      query: "news on NVDA",
      result: {
        ...(DONE.result as NonNullable<AskTask["result"]>),
        trace: {
          guard: [],
          calls: [
            { code: "TOP", status: "ok", rows: 3, as_of: "2026-11-29T10:00:00+00:00" },
            { code: "DES", status: "ok", rows: null, as_of: null },
          ],
        },
      },
    };
    listMock.mockResolvedValue({ tasks: [withCalls], count: 1 });
    render(<AskTasks />);
    fireEvent.click(await screen.findByRole("button", { name: /news on NVDA/ }));
    const used = await screen.findByRole("region", { name: "Data used" });
    expect(used.textContent).toContain("TOP · ok · 3 rows · as of ");
    expect(used.textContent).toContain("DES · ok · rows — · as of not reported");
  });

  it("asks for a reply when the task needs input and sends the trimmed answer", async () => {
    replyMock.mockResolvedValue({ ...WAITING, state: "running" });
    render(<AskTasks />);
    fireEvent.click(await screen.findByRole("button", { name: /how is the stock doing/ }));
    expect((await screen.findByRole("note")).textContent).toContain(
      "Which symbol should showMe look up",
    );
    const input = screen.getByLabelText("Reply to the task");
    fireEvent.change(input, { target: { value: "  AAPL  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(replyMock).toHaveBeenCalledWith("t2", "AAPL"));
  });

  it("starts a background task in the chosen budget", async () => {
    createMock.mockResolvedValue({
      ...DONE,
      id: "t3",
      query: "price of MSFT",
      state: "queued",
      mode: "deep",
    });
    render(<AskTasks />);
    const start = await screen.findByRole("button", { name: "Start in background" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Question to run in the background"), {
      target: { value: "price of MSFT" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Deep \(LLM, capped\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start in background" }));
    await waitFor(() => expect(createMock).toHaveBeenCalledWith("price of MSFT", "deep", null));
  });

  it("attaches a new task to the conversation the pane is showing", async () => {
    createMock.mockResolvedValue({ ...DONE, id: "t4", query: "price of NVDA", state: "queued" });
    render(<AskTasks sessionId="s-42" />);
    await screen.findByRole("button", { name: /price of AAPL/ });
    fireEvent.change(screen.getByLabelText("Question to run in the background"), {
      target: { value: "price of NVDA" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start in background" }));
    await waitFor(() => expect(createMock).toHaveBeenCalledWith("price of NVDA", "lite", "s-42"));
  });

  it("cancels an active task through its control", async () => {
    cancelMock.mockResolvedValue({ ...WAITING, state: "cancelled" });
    render(<AskTasks />);
    fireEvent.click(await screen.findByRole("button", { name: /how is the stock doing/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelMock).toHaveBeenCalledWith("t2"));
  });

  it("says when the task service cannot be reached", async () => {
    listMock.mockRejectedValueOnce(new Error("sidecar offline"));
    render(<AskTasks />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("sidecar offline");
  });
});
