/**
 * CSV import: the picker hands back the file text and name; an oversized file is refused
 * with a message and never read. In the desktop app the native dialog path is used instead.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CsvImportButton, readCsvFile } from "./CsvImportButton";
import { pickCsvWithNativeDialog } from "@/lib/file-pickers";
import { isInTauri } from "@/lib/tauri";

vi.mock("@/lib/tauri", () => ({ isInTauri: vi.fn(() => false), invoke: vi.fn() }));
vi.mock("@/lib/file-pickers", () => ({ pickCsvWithNativeDialog: vi.fn() }));

beforeEach(() => {
  vi.mocked(isInTauri).mockReturnValue(false);
  vi.mocked(pickCsvWithNativeDialog).mockReset();
});

describe("readCsvFile", () => {
  it("reads the file text and name", async () => {
    const file = new File(["strike,dte,iv\n100,30,0.2\n"], "chain.csv", {
      type: "text/csv",
    });
    await expect(readCsvFile(file)).resolves.toEqual({
      name: "chain.csv",
      text: "strike,dte,iv\n100,30,0.2\n",
    });
  });

  it("refuses a file over the size limit without reading it", async () => {
    const file = new File(["x"], "big.csv", { type: "text/csv" });
    Object.defineProperty(file, "size", { value: 3 * 1024 * 1024 });
    await expect(readCsvFile(file)).rejects.toThrow(/limit is 2 MB/);
  });
});

describe("CsvImportButton", () => {
  it("passes the chosen file to onImport and names the schema in the hint", async () => {
    const onImport = vi.fn();
    const onError = vi.fn();
    render(
      <CsvImportButton
        schema="ivol"
        schemaHint="Columns: strike, dte, iv"
        onImport={onImport}
        onError={onError}
      />,
    );
    expect(screen.getByText("Columns: strike, dte, iv")).toBeTruthy();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["strike,dte,iv\n100,30,0.2\n"], "chain.csv", {
      type: "text/csv",
    });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
    expect(onImport.mock.calls[0]?.[0]).toEqual({
      name: "chain.csv",
      text: "strike,dte,iv\n100,30,0.2\n",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports an oversized file through onError instead of importing it", async () => {
    const onImport = vi.fn();
    const onError = vi.fn();
    render(
      <CsvImportButton
        schema="ovdv"
        schemaHint="hint"
        onImport={onImport}
        onError={onError}
      />,
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const big = new File(["x"], "big.csv");
    Object.defineProperty(big, "size", { value: 5 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [big] } });
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[0]).toMatch(/limit is 2 MB/);
    expect(onImport).not.toHaveBeenCalled();
  });

  it("keeps the webview file input in the browser build and never calls the native dialog", () => {
    render(
      <CsvImportButton schema="matrix" schemaHint="hint" onImport={vi.fn()} onError={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Import CSV" }));
    expect(pickCsvWithNativeDialog).not.toHaveBeenCalled();
  });
});

describe("CsvImportButton in the desktop app", () => {
  it("opens the native dialog and hands back the file the native command read", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(pickCsvWithNativeDialog).mockResolvedValue({
      status: "opened",
      name: "chain.tsv",
      text: "strike\tdte\tiv\n100\t30\t0.2\n",
    });
    const onImport = vi.fn();
    const onError = vi.fn();
    render(
      <CsvImportButton schema="ivol" schemaHint="hint" onImport={onImport} onError={onError} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Import CSV" }));
    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
    expect(onImport.mock.calls[0]?.[0]).toEqual({
      name: "chain.tsv",
      text: "strike\tdte\tiv\n100\t30\t0.2\n",
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports a native read failure (for example an oversized file) and imports nothing", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(pickCsvWithNativeDialog).mockResolvedValue({
      status: "failed",
      message: "The file could not be imported: the file is 3.0 MB; the import limit is 2 MB",
    });
    const onImport = vi.fn();
    const onError = vi.fn();
    render(
      <CsvImportButton schema="ovdv" schemaHint="hint" onImport={onImport} onError={onError} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Import CSV" }));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[0]).toMatch(/import limit is 2 MB/);
    expect(onImport).not.toHaveBeenCalled();
  });

  it("does nothing when the native dialog is cancelled", async () => {
    vi.mocked(isInTauri).mockReturnValue(true);
    vi.mocked(pickCsvWithNativeDialog).mockResolvedValue({ status: "cancelled" });
    const onImport = vi.fn();
    const onError = vi.fn();
    render(
      <CsvImportButton schema="gex" schemaHint="hint" onImport={onImport} onError={onError} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Import CSV" }));
    await waitFor(() => expect(pickCsvWithNativeDialog).toHaveBeenCalledTimes(1));
    expect(onImport).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
