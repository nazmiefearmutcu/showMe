/**
 * ASK pane, Workflows tab: saved portfolio workflows (placeholders such as
 * {TICKER}) are reachable from ASK and open the same editor and run view as
 * Agent Studio. The sidecar is mocked; the suite never touches the network.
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

function answerFor(url: string): unknown {
  if (url.includes("/api/agents/studio/workflows")) {
    return {
      workflows: [
        {
          id: "wf1",
          name: "Quick checks",
          text: "Summarise {TICKER} at weight {WEIGHT} in {PORTFOLIO}",
          created_at: "2026-11-29T10:00:00Z",
          updated_at: "2026-11-29T10:00:00Z",
        },
      ],
    };
  }
  if (url.includes("/api/agents/studio/portfolios")) {
    return {
      portfolios: [{ id: "local", name: "Local book", positions: 2, source: "cost basis" }],
    };
  }
  return { sessions: [], tasks: [], count: 0, rows: [] };
}

beforeEach(() => {
  sidecarMock.mockReset();
  sidecarMock.mockImplementation(async (path: string) => answerFor(path));
});

afterEach(() => cleanup());

describe("ASK Workflows tab", () => {
  it("opens the saved workflows from the ASK tab strip", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("tab", { name: "Workflows" }));
    await waitFor(() =>
      expect(
        sidecarMock.mock.calls.some(([p]) =>
          String(p).includes("/api/agents/studio/workflows"),
        ),
      ).toBe(true),
    );
    expect(await screen.findByText("Quick checks")).toBeInTheDocument();
  });

  it("marks the Workflows tab as the selected view and drops the chat list from view", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("tab", { name: "Workflows" }));
    await screen.findByText("Quick checks");
    expect(screen.getByRole("tab", { name: "Workflows" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "false");
  });
});
