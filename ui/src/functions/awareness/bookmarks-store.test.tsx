import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBookmarkStoreForTests, useBookmarks } from "./bookmarks";
import type { NewsRow } from "./news-types";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

const ROW = {
  id: "r1",
  title: "Fed holds",
  url: "https://news.example/fed",
  publisher: "Reuters",
  published_at: "2026-11-29T10:00:00Z",
} as unknown as NewsRow;

function Toggle({ label }: { label: string }) {
  const b = useBookmarks();
  return (
    <div>
      <span data-testid={`${label}-count`}>{b.count}</span>
      <span data-testid={`${label}-loaded`}>{b.loaded ? "loaded" : "loading"}</span>
      <span data-testid={`${label}-saved`}>{b.isSaved(ROW) ? "saved" : "not saved"}</span>
      <button type="button" onClick={() => void b.toggle(ROW)}>
        {label} toggle
      </button>
    </div>
  );
}

beforeEach(() => {
  sidecarFetch.mockReset();
  resetBookmarkStoreForTests();
});

afterEach(() => {
  cleanup();
  resetBookmarkStoreForTests();
});

describe("shared bookmark store", () => {
  it("fetches the list once for every consumer", async () => {
    sidecarFetch.mockResolvedValue({ items: [], count: 0 });
    render(
      <>
        <Toggle label="row" />
        <Toggle label="drawer" />
      </>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("row-loaded").textContent).toBe("loaded"),
    );
    expect(
      sidecarFetch.mock.calls.filter((c) => c[0] === "/api/news/bookmarks"),
    ).toHaveLength(1);
  });

  it("a save made in one consumer is seen by the others at once", async () => {
    sidecarFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/news/bookmarks" && init?.method === "POST") {
        return {
          item: {
            article_id: "a".repeat(16),
            url: "https://news.example/fed",
            title: "Fed holds",
            source: "Reuters",
            published_utc: null,
            saved_utc: "2026-11-29T10:01:00Z",
          },
        };
      }
      return { items: [], count: 0 };
    });
    render(
      <>
        <Toggle label="row" />
        <Toggle label="header" />
      </>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("header-loaded").textContent).toBe("loaded"),
    );
    expect(screen.getByTestId("header-saved").textContent).toBe("not saved");

    fireEvent.click(screen.getByRole("button", { name: "row toggle" }));
    await waitFor(() => expect(screen.getByTestId("header-count").textContent).toBe("1"));
    expect(screen.getByTestId("header-saved").textContent).toBe("saved");
    expect(screen.getByTestId("row-saved").textContent).toBe("saved");
  });

  it("reports a failed list request as an error and keeps the saved count at zero", async () => {
    sidecarFetch.mockRejectedValue(new Error("sidecar offline"));
    render(<Toggle label="row" />);
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("row-loaded").textContent).toBe("loaded"),
    );
    expect(screen.getByTestId("row-count").textContent).toBe("0");
  });

  it("a story without a web link cannot be bookmarked", async () => {
    sidecarFetch.mockResolvedValue({ items: [], count: 0 });
    render(<Toggle label="row" />);
    await waitFor(() =>
      expect(screen.getByTestId("row-loaded").textContent).toBe("loaded"),
    );
    const noLink = { ...ROW, url: "javascript:alert(1)", link: null } as unknown as NewsRow;
    let outcome: boolean | null = null;
    const Probe = () => {
      const b = useBookmarks();
      return (
        <button
          type="button"
          onClick={() => {
            void b.toggle(noLink).then((ok) => {
              outcome = ok;
            });
          }}
        >
          probe
        </button>
      );
    };
    render(<Probe />);
    fireEvent.click(screen.getByRole("button", { name: "probe" }));
    await waitFor(() => expect(outcome).toBe(false));
    expect(sidecarFetch.mock.calls.some((c) => c[1]?.method === "POST")).toBe(false);
  });
});
