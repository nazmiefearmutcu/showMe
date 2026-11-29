/**
 * PresetMenu — exporting a saved preset. The file holds the saved layout
 * (not the live one), named after the preset, and imports back through the
 * same validator.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { downloadMock, toastMock, readStateMock } = vi.hoisted(() => ({
  downloadMock: vi.fn((_name: string, _text: string, _mime: string) => true),
  toastMock: { success: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  readStateMock: vi.fn(async (_name: string) => ({
    tree: { kind: "leaf", id: "p1", code: "BRIEF", restoreKey: "r-abcdef0123456789" },
    focusedId: "p1",
    savedAt: "2026-11-01T00:00:00Z",
  })),
}));

vi.mock("@/lib/file-download", () => ({
  downloadTextFile: (name: string, text: string, mime: string) =>
    downloadMock(name, text, mime),
}));
vi.mock("@/lib/presets", () => ({
  listPresets: async () => [{ name: "Morning desk", savedAt: "2026-11-01T00:00:00Z" }],
  loadPreset: async () => true,
  savePreset: async (name: string) => ({ name, savedAt: "2026-11-01T00:00:00Z" }),
  deletePreset: async () => true,
  readPresetState: (name: string) => readStateMock(name),
}));
vi.mock("@/lib/toast", () => ({ toast: toastMock }));

import { PresetMenu } from "./PresetMenu";

beforeEach(() => {
  downloadMock.mockClear();
  toastMock.success.mockClear();
  toastMock.error.mockClear();
  readStateMock.mockClear();
});
afterEach(() => cleanup());

function openMenu() {
  render(<PresetMenu />);
  fireEvent.click(screen.getByTitle("Layout presets"));
}

describe("PresetMenu preset export", () => {
  it("exports the saved preset, not the live layout, as a named workspace file", async () => {
    openMenu();
    fireEvent.click(
      await screen.findByRole("button", { name: "Export preset Morning desk" }),
    );
    await waitFor(() => expect(downloadMock).toHaveBeenCalledTimes(1));
    expect(readStateMock).toHaveBeenCalledWith("Morning desk");
    const [filename, text, mime] = downloadMock.mock.calls[0];
    expect(filename).toBe("morning-desk.showme-workspace.json");
    expect(mime).toBe("application/json");
    const file = JSON.parse(text);
    expect(file.format).toBe("showme.workspace");
    expect(file.name).toBe("Morning desk");
    expect(file.layout.tree.code).toBe("BRIEF");
    expect(file.layout.tree.restoreKey).toBe("r-abcdef0123456789");
    expect(toastMock.success).toHaveBeenCalledWith("Preset exported", "Morning desk");
  });

  it("reports a clear error when the preset cannot be read", async () => {
    readStateMock.mockResolvedValueOnce(null as never);
    openMenu();
    fireEvent.click(
      await screen.findByRole("button", { name: "Export preset Morning desk" }),
    );
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Export failed",
        "The preset could not be read.",
      ),
    );
    expect(downloadMock).not.toHaveBeenCalled();
  });
});
