/**
 * PresetMenu — layout files. Export writes the live layout as a named
 * .showme-workspace.json; import validates the file before the live
 * workspace changes, then keeps it as a preset.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { downloadMock, loadWorkspaceMock, savePresetMock, toastMock } = vi.hoisted(() => ({
  downloadMock: vi.fn((_name: string, _text: string, _mime: string) => true),
  loadWorkspaceMock: vi.fn(),
  savePresetMock: vi.fn(async (name: string) => ({
    name,
    savedAt: "2026-11-29T00:00:00Z",
  })),
  toastMock: { success: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

vi.mock("@/lib/file-download", () => ({
  downloadTextFile: (name: string, text: string, mime: string) =>
    downloadMock(name, text, mime),
}));
vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return {
    ...actual,
    serializeWorkspace: () => ({
      tree: { kind: "leaf", id: "p1", code: "GP" },
      focusedId: "p1",
      savedAt: "2026-11-01T00:00:00Z",
    }),
    loadWorkspace: (state: unknown) => loadWorkspaceMock(state),
  };
});
vi.mock("@/lib/presets", () => ({
  listPresets: async () => [],
  loadPreset: async () => true,
  savePreset: (name: string) => savePresetMock(name),
  deletePreset: async () => true,
}));
vi.mock("@/lib/toast", () => ({ toast: toastMock }));

import { PresetMenu } from "./PresetMenu";

beforeEach(() => {
  downloadMock.mockClear();
  loadWorkspaceMock.mockClear();
  savePresetMock.mockClear();
});
afterEach(() => cleanup());

function openMenu() {
  render(<PresetMenu />);
  fireEvent.click(screen.getByTitle("Layout presets"));
}

describe("PresetMenu layout files", () => {
  it("exports the live layout under the typed name", () => {
    openMenu();
    fireEvent.change(screen.getByPlaceholderText("Preset name"), {
      target: { value: "Morning desk" },
    });
    fireEvent.click(screen.getByTestId("preset-menu-export"));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    const [filename, text, mime] = downloadMock.mock.calls[0] as unknown as [
      string,
      string,
      string,
    ];
    expect(filename).toBe("morning-desk.showme-workspace.json");
    expect(mime).toBe("application/json");
    expect(JSON.parse(text).layout.focusedId).toBe("p1");
  });

  it("imports a valid file, opens it and keeps it as a preset", async () => {
    openMenu();
    const file = new File(
      [
        JSON.stringify({
          format: "showme.workspace",
          version: 1,
          name: "Shared desk",
          layout: {
            tree: { kind: "leaf", id: "p9", code: "GP" },
            focusedId: "p9",
            savedAt: "2026-11-02T00:00:00Z",
          },
        }),
      ],
      "shared.json",
      { type: "application/json" },
    );
    fireEvent.change(screen.getByLabelText("Import layout file"), {
      target: { files: [file] },
    });
    await waitFor(() => expect(savePresetMock).toHaveBeenCalledWith("Shared desk"));
    expect(loadWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({ focusedId: "p9" }),
    );
    expect(toastMock.success).toHaveBeenCalledWith("Layout imported", "Shared desk");
  });

  it("refuses a bad file without touching the live workspace", async () => {
    openMenu();
    const file = new File(['{"format":"other"}'], "bad.json", { type: "application/json" });
    fireEvent.change(screen.getByLabelText("Import layout file"), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith("Import failed", expect.any(String)),
    );
    expect(loadWorkspaceMock).not.toHaveBeenCalled();
    expect(savePresetMock).not.toHaveBeenCalled();
  });
});
