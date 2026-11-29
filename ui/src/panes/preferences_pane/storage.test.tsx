/**
 * Storage section: usage table, clearing only after confirmation, the read-only
 * console's result and its refusal. The sidecar client is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { usageMock, clearMock, sqlMock } = vi.hoisted(() => ({
  usageMock: vi.fn(),
  clearMock: vi.fn(),
  sqlMock: vi.fn(),
}));

vi.mock("@/lib/storage-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage-api")>();
  return {
    ...actual,
    fetchStorageUsage: () => usageMock(),
    clearStorage: (c: "cache" | "logs") => clearMock(c),
    runStorageSql: (db: string, q: string) => sqlMock(db, q),
  };
});

import { StorageSection } from "./storage";

const USAGE = {
  home: "C:/showMe",
  total_bytes: 3072,
  folders: {
    cache: { bytes: 2048, files: 4, clearable: true },
    logs: { bytes: 512, files: 2, clearable: true },
    runtime: { bytes: 256, files: 3, clearable: false },
    state: { bytes: 256, files: 1, clearable: false },
  },
  databases: [{ path: "state/watch.db", bytes: 4096 }],
  as_of: "2026-11-29T00:00:00Z",
  note: "Sizes are measured now.",
};

beforeEach(() => {
  usageMock.mockReset();
  clearMock.mockReset();
  sqlMock.mockReset();
  usageMock.mockResolvedValue(USAGE);
});
afterEach(() => cleanup());

describe("StorageSection", () => {
  it("shows each folder's size and only offers to clear cache and logs", async () => {
    render(<StorageSection />);
    expect(await screen.findByTestId("storage-row-cache")).toHaveTextContent("2.0 KB");
    expect(screen.getByRole("button", { name: "Clear cache" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear old logs" })).toBeTruthy();
    expect(screen.getByTestId("storage-row-runtime")).toHaveTextContent("Kept");
    expect(screen.getByTestId("storage-row-state")).toHaveTextContent("Kept");
  });

  it("asks before clearing and clears only after the user confirms", async () => {
    clearMock.mockResolvedValue({
      category: "cache",
      removed_files: 4,
      freed_bytes: 2048,
      failed: 0,
    });
    render(<StorageSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Clear cache" }));
    expect(clearMock).not.toHaveBeenCalled();
    expect(screen.getByText("Clear the cache?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(clearMock).toHaveBeenCalledWith("cache"));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Cache cleared: 4 files, 2.0 KB freed.",
    );
  });

  it("does not clear when the user cancels", async () => {
    render(<StorageSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Clear old logs" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(clearMock).not.toHaveBeenCalled();
  });

  it("runs a query and shows the rows read-only", async () => {
    sqlMock.mockResolvedValue({
      database: "state/watch.db",
      columns: ["n"],
      rows: [[3]],
      row_count: 1,
      truncated: false,
      elapsed_ms: 2,
      max_rows: 500,
      mode: "read-only",
    });
    render(<StorageSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Run query" }));
    await waitFor(() =>
      expect(sqlMock).toHaveBeenCalledWith("state/watch.db", expect.any(String)),
    );
    expect(await screen.findByText("1 row · 2 ms · read-only")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "n" })).toBeTruthy();
    expect(screen.getAllByRole("cell", { name: "3" }).length).toBeGreaterThan(0);
  });

  it("shows the reason when the console refuses a statement", async () => {
    sqlMock.mockRejectedValue(new Error("only SELECT queries can run here"));
    render(<StorageSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Run query" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "only SELECT queries can run here",
    );
  });

  it("says when the sidecar cannot be reached", async () => {
    usageMock.mockRejectedValueOnce(new Error("offline"));
    render(<StorageSection />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "storage cannot be measured",
    );
  });
});
