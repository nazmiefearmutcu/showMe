/**
 * DAPI pane — the method filter is per-pane state. A method remembered from an
 * earlier route manifest that no longer lists it falls back to ALL, so a chip is
 * always shown as active and no route is hidden silently.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DAPIPane } from "./DAPI";
import { PaneRestoreKeyContext, paneStateKey } from "@/lib/workspace";

const rows = [
  {
    method: "GET",
    path: "/api/health",
    purpose: "Health.",
    request_body: "-",
    response_shape: "{ ok }",
    mutates_state: "no",
    example: "/api/health",
  },
  {
    method: "PUT",
    path: "/api/watchlists/{name}",
    purpose: "Replace.",
    request_body: "{ symbols }",
    response_shape: "Watchlist",
    mutates_state: "yes",
    example: "/api/watchlists/default",
  },
];

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "ok",
    data: {
      sources: ["showme_fastapi_routes_curated"],
      elapsed_ms: 2,
      data: {
        rows,
        summary: {
          base_url: "http://127.0.0.1:<sidecar-port>",
          endpoints: 2,
          total_routes: 2,
          state_changing: 1,
          filter: "all",
          source_mode: "curated_manifest",
        },
      },
    },
    error: null,
    refetch: vi.fn(),
  }),
}));

const KEY = "r-bbbbbbbb22222222";

function renderPane() {
  return render(
    <PaneRestoreKeyContext.Provider value={KEY}>
      <DAPIPane code="DAPI" />
    </PaneRestoreKeyContext.Provider>,
  );
}

function chip(name: string): HTMLElement {
  return screen.getByTitle(`Filter method ${name}`);
}

beforeEach(() => localStorage.clear());

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("DAPI pane per-pane method state", () => {
  it("restores a saved method that the manifest still lists", () => {
    localStorage.setItem(paneStateKey(KEY, "method"), JSON.stringify("PUT"));
    renderPane();
    expect(chip("PUT").getAttribute("aria-pressed")).toBe("true");
    expect(chip("ALL").getAttribute("aria-pressed")).toBe("false");
  });

  it("falls back to ALL when the saved method is no longer listed", () => {
    localStorage.setItem(paneStateKey(KEY, "method"), JSON.stringify("DELETE"));
    const { container } = renderPane();
    expect(chip("ALL").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelectorAll("tbody tr").length).toBe(2);
  });
});
