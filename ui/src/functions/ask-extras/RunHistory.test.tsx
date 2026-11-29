import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ask", () => ({
  listAskSessions: vi.fn(),
  getAskSession: vi.fn(),
}));

vi.mock("@/lib/ask-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ask-markdown")>();
  return { ...actual, downloadText: vi.fn(() => true), copyText: vi.fn(async () => true) };
});

import {
  getAskSession,
  listAskSessions,
  type AskSessionDetail,
  type AskSessionSummary,
} from "@/lib/ask";
import { downloadText } from "@/lib/ask-markdown";
import { RunHistory, filterSessions, isAnswered, runStatus } from "./RunHistory";

const listMock = listAskSessions as unknown as ReturnType<typeof vi.fn>;
const getMock = getAskSession as unknown as ReturnType<typeof vi.fn>;

const ANSWERED: AskSessionSummary = {
  id: "s1",
  title: "Apple week",
  created_at: "2026-11-27T09:00:00Z",
  updated_at: "2026-11-28T09:00:00Z",
  message_count: 2,
};
const OPEN: AskSessionSummary = { ...ANSWERED, id: "s2", title: "Rates", message_count: 1 };

const DETAIL: AskSessionDetail = {
  ...ANSWERED,
  messages: [
    {
      id: 1,
      role: "user",
      content: "What drove AAPL?",
      trace: null,
      meta: null,
      created_at: "2026-11-28T09:00:00Z",
    },
    {
      id: 2,
      role: "assistant",
      content: "Services grew 12% [1].",
      trace: { calls: [{ code: "DES", status: "ok", rows: 1 }] },
      meta: { method: "deterministic" },
      created_at: "2026-11-28T09:00:01Z",
    },
  ],
};

beforeEach(() => {
  listMock.mockReset();
  getMock.mockReset();
  listMock.mockResolvedValue({ sessions: [ANSWERED, OPEN], count: 2, query: "" });
  getMock.mockResolvedValue(DETAIL);
});

afterEach(() => cleanup());

describe("RunHistory helpers", () => {
  it("treats an even, non-zero message count as answered", () => {
    expect(isAnswered({ message_count: 2 })).toBe(true);
    expect(isAnswered({ message_count: 1 })).toBe(false);
    expect(isAnswered({ message_count: 0 })).toBe(false);
  });

  it("filters by answered state", () => {
    expect(filterSessions([ANSWERED, OPEN], "answered").map((s) => s.id)).toEqual(["s1"]);
    expect(filterSessions([ANSWERED, OPEN], "unanswered").map((s) => s.id)).toEqual(["s2"]);
    expect(filterSessions([ANSWERED, OPEN], "all")).toHaveLength(2);
  });
});

describe("RunHistory", () => {
  it("lists saved conversations with their answered state and count", async () => {
    render(<RunHistory onOpenSession={() => {}} />);
    await waitFor(() =>
      expect(
        screen.getByText("2 of 2 conversations · saved on this machine only"),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText("Apple week")).toBeInTheDocument();
    // The status is a pill now (it was inline text); the label names it for assistive tech.
    expect(screen.getByLabelText("Status: Unanswered")).toBeInTheDocument();
  });

  it("applies the status filter without refetching", async () => {
    render(<RunHistory onOpenSession={() => {}} />);
    await waitFor(() => screen.getByText("Apple week"));
    fireEvent.click(screen.getByRole("button", { name: "Unanswered" }));
    expect(screen.queryByText("Apple week")).toBeNull();
    expect(screen.getByText("Rates")).toBeInTheDocument();
  });

  it("opens a transcript, expands a message and exports Markdown with its trace", async () => {
    render(<RunHistory onOpenSession={() => {}} />);
    await waitFor(() => screen.getByText("Apple week"));
    fireEvent.click(screen.getByRole("button", { name: /Apple week/ }));
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("s1"));
    const expandAnswer = await screen.findByRole("button", { name: "Expand answer" });
    fireEvent.click(expandAnswer);
    expect(screen.getByText("Services grew 12% [1].")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    expect(downloadText).toHaveBeenCalledTimes(1);
    const markdown = (downloadText as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0][1] as string;
    expect(markdown).toContain("| DES | ok | 1 |");
  });

  it("hands a conversation to the chat so a follow-up resumes it", async () => {
    const onOpen = vi.fn();
    render(<RunHistory onOpenSession={onOpen} />);
    await waitFor(() => screen.getByText("Apple week"));
    fireEvent.click(screen.getByRole("button", { name: /Apple week/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Open and follow up" }));
    expect(onOpen).toHaveBeenCalledWith("s1");
  });

  it("shows an honest error when history cannot load", async () => {
    listMock.mockRejectedValue(new Error("sidecar offline"));
    render(<RunHistory onOpenSession={() => {}} />);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("sidecar offline"),
    );
  });
});

describe("RunHistory transcript loading", () => {
  it("ignores a transcript that arrives after another conversation was opened", async () => {
    let resolveFirst: (detail: AskSessionDetail) => void = () => {};
    getMock.mockImplementation((id: string) =>
      id === "s1"
        ? new Promise<AskSessionDetail>((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve({
            ...DETAIL,
            id: "s2",
            messages: [{ ...DETAIL.messages[0], id: 9, content: "Second question" }],
          }),
    );
    render(<RunHistory onOpenSession={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: /Apple week/ }));
    fireEvent.click(screen.getByRole("button", { name: /Rates/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Expand question" })).toBeInTheDocument(),
    );
    await act(async () => {
      resolveFirst({
        ...DETAIL,
        messages: [{ ...DETAIL.messages[0], id: 1, content: "First question" }],
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Expand question" }));
    expect(screen.getByText("Second question")).toBeInTheDocument();
    expect(screen.queryByText("First question")).toBeNull();
  });
});

describe("run status from the recorded outcome", () => {
  it("prefers a recorded outcome over the message-count rule", () => {
    expect(runStatus({ message_count: 1, outcome: "answered" })).toBe("answered");
    expect(runStatus({ message_count: 2, outcome: "failed" })).toBe("failed");
  });

  it("falls back to the parity rule for conversations saved before outcomes", () => {
    expect(runStatus({ message_count: 2, outcome: null })).toBe("answered");
    expect(runStatus({ message_count: 2 })).toBe("answered");
    expect(runStatus({ message_count: 1, outcome: null })).toBe("unanswered");
    expect(runStatus({ message_count: 0 })).toBe("unanswered");
    expect(isAnswered({ message_count: 2, outcome: "failed" })).toBe(false);
  });

  it("shows a failed run as Failed, not Unanswered, and keeps it out of the Answered filter", async () => {
    const FAILED: AskSessionSummary = { ...ANSWERED, id: "s9", title: "Broken feed", outcome: "failed" };
    listMock.mockResolvedValue({ sessions: [ANSWERED, FAILED], count: 2, query: "" });
    render(<RunHistory onOpenSession={vi.fn()} />);
    await screen.findByText("Broken feed");
    expect(screen.getByLabelText("Status: Failed")).toBeInTheDocument();
    expect(screen.getByLabelText("Status: Answered")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Answered" }));
    expect(screen.queryByText("Broken feed")).not.toBeInTheDocument();
    expect(screen.getByText("Apple week")).toBeInTheDocument();
  });

  it("labels a legacy one-question conversation Unanswered", async () => {
    listMock.mockResolvedValue({ sessions: [OPEN], count: 1, query: "" });
    render(<RunHistory onOpenSession={vi.fn()} />);
    await screen.findByText("Rates");
    expect(screen.getByLabelText("Status: Unanswered")).toBeInTheDocument();
  });
});
