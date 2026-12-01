import { beforeEach, describe, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import {
  describeSaveFailure,
  pickCsvWithNativeDialog,
  pickNotebookWithNativeDialog,
  pickSavePath,
  saveFailureFromError,
  saveTextWithNativeDialog,
} from "./file-pickers";
import { invoke, isInTauri } from "./tauri";

vi.mock("./tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: vi.fn(() => false),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn(async () => null) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isInTauri).mockReturnValue(false);
});

describe("pickSavePath", () => {
  it("is unavailable outside the desktop app and never opens a dialog", async () => {
    const result = await pickSavePath({ defaultPath: "notes.txt" });
    expect(result.status).toBe("unavailable");
    expect(save).not.toHaveBeenCalled();
  });

  it("returns the chosen path inside the desktop app", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(save).mockResolvedValue("C:\\Users\\me\\notes.txt");
    expect(await pickSavePath({ defaultPath: "notes.txt" })).toEqual({
      status: "picked",
      value: "C:\\Users\\me\\notes.txt",
    });
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "notes.txt" }),
    );
  });

  it("reports cancelled when the dialog closes without a path", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(save).mockResolvedValue(null);
    expect(await pickSavePath()).toEqual({ status: "cancelled" });
  });
});

describe("describeSaveFailure", () => {
  it("names a different cause for each failure category", () => {
    expect(describeSaveFailure("folder_missing")).toMatch(/does not exist/);
    expect(describeSaveFailure("permission_denied")).toMatch(/not writable/);
    expect(describeSaveFailure("file_locked")).toMatch(/open in another program/);
    expect(describeSaveFailure("disk_full")).toMatch(/disk is full/);
    expect(describeSaveFailure("incomplete_write")).toMatch(/did not finish/);
  });

  it("falls back to the generic cause for an unknown category and keeps the backend detail", () => {
    expect(describeSaveFailure("mystery", "raw os error")).toBe(
      "Save failed: The file could not be written. (raw os error)",
    );
  });
});

describe("saveFailureFromError", () => {
  it("reads the category and reason from a serialized Rust failure", () => {
    expect(
      saveFailureFromError({ category: "file_locked", reason: "replace: denied" }),
    ).toEqual({
      category: "file_locked",
      reason: "replace: denied",
    });
  });

  it("treats a plain message as a generic write failure", () => {
    expect(saveFailureFromError(new Error("boom"))).toEqual({
      category: "write_failed",
      reason: "boom",
    });
  });
});

describe("saveTextWithNativeDialog", () => {
  it("sends the text as UTF-8 bytes to the write command and reports the saved path", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(save).mockResolvedValue("C:/a.txt");
    vi.mocked(invoke).mockResolvedValue({ path: "C:/a.txt", size_bytes: 3 });
    const outcome = await saveTextWithNativeDialog("a.txt", "abc");
    expect(outcome).toEqual({ status: "saved", path: "C:/a.txt", sizeBytes: 3 });
    expect(invoke).toHaveBeenCalledWith("write_file_to_path", {
      path: "C:/a.txt",
      bytes: [97, 98, 99],
    });
  });

  it("maps a failed write to its category and message", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(save).mockResolvedValue("C:/a.txt");
    vi.mocked(invoke).mockRejectedValue({
      category: "disk_full",
      reason: "write: no space",
    });
    const outcome = await saveTextWithNativeDialog("a.txt", "abc");
    expect(outcome).toEqual({
      status: "failed",
      category: "disk_full",
      message:
        "Save failed: The disk is full. Free some space, then save again. (write: no space)",
    });
  });

  it("does not write when the dialog is cancelled", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(save).mockResolvedValue(null);
    expect(await saveTextWithNativeDialog("a.txt", "abc")).toEqual({ status: "cancelled" });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("pickNotebookWithNativeDialog", () => {
  it("is unavailable outside the desktop app and never calls the native command", async () => {
    const result = await pickNotebookWithNativeDialog();
    expect(result.status).toBe("unavailable");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns the name and text of the file the native command read", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue({ name: "study.ipynb", text: "{\"cells\":[]}" });
    expect(await pickNotebookWithNativeDialog()).toEqual({
      status: "opened",
      name: "study.ipynb",
      text: "{\"cells\":[]}",
    });
    expect(invoke).toHaveBeenCalledWith("pick_notebook_file");
  });

  it("reports cancelled when the dialog closes without a file", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue(null);
    expect(await pickNotebookWithNativeDialog()).toEqual({ status: "cancelled" });
  });

  it("names the reason when the native command refuses the file", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(invoke).mockRejectedValue(new Error("the file is not UTF-8 text"));
    expect(await pickNotebookWithNativeDialog()).toEqual({
      status: "failed",
      message: "The notebook could not be opened: the file is not UTF-8 text",
    });
  });
});

describe("pickCsvWithNativeDialog", () => {
  it("is unavailable outside the desktop app and never calls the native command", async () => {
    expect((await pickCsvWithNativeDialog()).status).toBe("unavailable");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns the name and text of the delimited file the native command read", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue({ name: "chain.tsv", text: "strike\tdte\tiv\n" });
    expect(await pickCsvWithNativeDialog()).toEqual({
      status: "opened",
      name: "chain.tsv",
      text: "strike\tdte\tiv\n",
    });
    expect(invoke).toHaveBeenCalledWith("pick_csv_file");
  });

  it("reports cancelled when the dialog closes without a file", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue(null);
    expect(await pickCsvWithNativeDialog()).toEqual({ status: "cancelled" });
  });

  it("names the reason the native command refused the file, with the 2 MB limit", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(invoke).mockRejectedValue("the file is 3.0 MB; the import limit is 2 MB");
    expect(await pickCsvWithNativeDialog()).toEqual({
      status: "failed",
      message: "The file could not be imported: the file is 3.0 MB; the import limit is 2 MB",
    });
  });
});
