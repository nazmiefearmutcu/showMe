/**
 * TRAN pane — release view wording (TRAN#1 residual).
 *
 * When the backend answers with document_type "earnings_press_release" (the
 * SEC 8-K EX-99.x default path), no control or label may still say
 * "transcript". These tests pin the release-view labels.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { TRANPane } from "./TRAN";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

function releasePayload() {
  return {
    sources: ["sec_edgar"],
    elapsed_ms: 640,
    data: {
      symbol: "AAPL",
      status: "ok",
      document_type: "earnings_press_release",
      event: {
        symbol: "AAPL",
        form: "8-K",
        source: "sec_edgar",
        source_url: "https://www.sec.gov/Archives/edgar/data/320193/x/",
      },
      utterances: [
        {
          section: "document",
          speaker: null,
          role: "",
          utterance: "CUPERTINO, California, Apple today announced financial results.",
          timestamp_seconds: null,
          position: 1,
        },
      ],
    },
  };
}

afterEach(() => {
  cleanup();
});

describe("TRAN pane — release view never says transcript", () => {
  it("uses release wording for the search box and refresh control", () => {
    setMockFn({ state: "ok", data: releasePayload() });
    render(<TRANPane code="TRAN" symbol="AAPL" />);
    expect(screen.getByLabelText("Search release")).toBeInTheDocument();
    expect(screen.queryByLabelText("Search transcript")).toBeNull();
    expect(screen.queryByTitle("Refresh release")).toBeNull();
    expect(screen.queryByTitle("Refresh transcript")).toBeNull();
    expect(screen.queryByPlaceholderText(/transcript/i)).toBeNull();
  });
});

describe("TRAN pane — release title and speaker placeholder (TRAN#1)", () => {
  it("titles the SEC default path as an earnings release, not a call transcript", () => {
    setMockFn({ state: "ok", data: releasePayload() });
    render(<TRANPane code="TRAN" symbol="AAPL" />);
    expect(screen.getByText(/Earnings Release — AAPL/)).toBeInTheDocument();
    expect(screen.queryByText(/Earnings Call Transcript/)).toBeNull();
    // A release row without a speaker is shown as Unknown, never a named speaker.
    expect(screen.getByText("Unknown")).toBeInTheDocument();
  });
});

function equiblesPayload(over: Record<string, unknown> = {}) {
  return {
    sources: ["equibles"],
    elapsed_ms: 900,
    data: {
      symbol: "AAPL",
      status: "ok",
      document_type: "transcript",
      data_mode: "delayed_reference",
      notices: [],
      event: { quarter: "Q3 FY26", event_date: "2026-07-30", source: "equibles" },
      utterances: [
        { section: "transcript", speaker: "Pat Doe", role: "CEO", utterance: "Welcome.", position: 1 },
      ],
      ...over,
    },
  };
}

describe("TRAN pane: Equibles answers say what they are", () => {
  it("shows a delayed badge, not a live one", () => {
    setMockFn({ state: "ok", data: equiblesPayload() });
    render(<TRANPane code="TRAN" symbol="AAPL" />);
    expect(screen.getByText("delayed")).toBeInTheDocument();
    expect(screen.queryByText("live")).toBeNull();
    expect(screen.getByText(/Earnings Call Transcript — AAPL/)).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("keeps the live badge for the SEC release", () => {
    setMockFn({ state: "ok", data: releasePayload() });
    render(<TRANPane code="TRAN" symbol="AAPL" />);
    expect(screen.getByText("live")).toBeInTheDocument();
    expect(screen.queryByText("delayed")).toBeNull();
  });

  it("labels a company-filed summary separately from a transcript", () => {
    setMockFn({ state: "ok", data: equiblesPayload({ document_type: "filed_call_summary" }) });
    render(<TRANPane code="TRAN" symbol="AAPL" />);
    expect(screen.getByText(/Filed Call Summary — AAPL/)).toBeInTheDocument();
    expect(screen.queryByText(/Earnings Call Transcript/)).toBeNull();
    expect(screen.getByLabelText("Search summary")).toBeInTheDocument();
  });

  it("shows the notices about the recording's coverage", () => {
    const notices = ["Partial recording: it starts late.", "Presentation only: no Q&A."];
    setMockFn({ state: "ok", data: equiblesPayload({ notices }) });
    render(<TRANPane code="TRAN" symbol="AAPL" />);
    const note = screen.getByRole("note");
    for (const text of notices) expect(note).toHaveTextContent(text);
  });
});
