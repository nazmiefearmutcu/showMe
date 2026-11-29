/**
 * EVTS, CACT and DVD panes — Awareness v2 fields (lane uical): the provider source tag and
 * linked event text (EVTS), KAP rows with form, subject, summary and link plus the KAP count
 * (CACT), and the dataset freshness strip on all three.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { EVTSPane } from "./EVTS";
import { CACTPane } from "./CACT";
import { DVDPane } from "./DVD";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: Record<string, unknown> | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

const STALE = [
  { dataset: "corp", status: "stale", reason: "no provider update", newest_at: "2026-11-01T00:00:00Z", source: "awareness:/status", live: true },
];

function setOk(payload: Record<string, unknown>) {
  mockFn.state = "ok";
  mockFn.data = { data: { status: "ok", meta: { providers: [] }, ...payload }, sources: ["awareness:corporate"], elapsed_ms: 3 };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  mockFn.state = "idle";
  mockFn.data = undefined;
});

describe("EVTS event rows", () => {
  it("shows the provider as a source tag and links an http(s) url", () => {
    setOk({
      symbol: "TSTIS",
      rows: [
        {
          date: "2026-11-30",
          type: "filing",
          event: "KAP disclosure DG: Financial report",
          symbol: "TSTIS",
          provider: "corp.kap",
          url: "https://www.kap.org.tr/tr/Bildirim/1",
          status: "scheduled",
        },
        {
          date: "2026-11-30",
          type: "filing",
          event: "SEC filing 8-K",
          symbol: "TSTIS",
          provider: "corp.sec",
          url: "javascript:alert(1)",
          status: "scheduled",
        },
      ],
      dataset_freshness: STALE,
    });
    render(<EVTSPane code="EVTS" symbol="TSTIS" />);
    const link = screen.getByRole("link", { name: "KAP disclosure DG: Financial report" });
    expect(link.getAttribute("href")).toBe("https://www.kap.org.tr/tr/Bildirim/1");
    expect(screen.getByText("corp.kap", { selector: ".aw-cal__src" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "SEC filing 8-K" })).toBeNull();
    expect(screen.getByText("SEC filing 8-K")).toBeTruthy();
  });

  it("warns on a stale dataset through the health strip", () => {
    setOk({ symbol: "TSTIS", rows: [], dataset_freshness: STALE });
    render(<EVTSPane code="EVTS" symbol="TSTIS" />);
    expect(screen.getByText(/corp data stale/)).toBeTruthy();
  });
});

describe("CACT KAP rows", () => {
  it("shows form, subject, summary and the KAP link, and the KAP count from payload counts", () => {
    setOk({
      symbol: "TSTIS",
      rows: [
        {
          symbol: "TSTIS",
          action_type: "KAP",
          event_date: "2026-11-20",
          form: "DG",
          subject: "Share buyback",
          summary: "Board approved a buyback programme",
          url: "https://www.kap.org.tr/tr/Bildirim/2",
        },
      ],
      counts: { KAP: 1 },
      dataset_freshness: STALE,
    });
    render(<CACTPane code="CACT" symbol="TSTIS" />);
    const link = screen.getByRole("link", { name: "Share buyback · DG" });
    expect(link.getAttribute("href")).toBe("https://www.kap.org.tr/tr/Bildirim/2");
    expect(screen.getByText("Board approved a buyback programme")).toBeTruthy();
    expect(screen.getByText("KAP disclosures")).toBeTruthy();
    expect(screen.getByText(/corp data stale/)).toBeTruthy();
  });

  it("omits the KAP count card when the payload carries no counts", () => {
    setOk({ symbol: "TSTIS", rows: [], counts: null });
    render(<CACTPane code="CACT" symbol="TSTIS" />);
    expect(screen.queryByText("KAP disclosures")).toBeNull();
  });
});

describe("DVD freshness", () => {
  it("passes dataset_freshness to the health strip so a stale dataset warns", () => {
    setOk({ symbol: "TSTIS", upcoming: [], history: [], dataset_freshness: STALE });
    render(<DVDPane code="DVD" symbol="TSTIS" />);
    expect(screen.getByText(/corp data stale/)).toBeTruthy();
  });
});
