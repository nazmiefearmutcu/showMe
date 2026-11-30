/**
 * CSV import: the picker hands back the file text and name; an oversized file is refused
 * with a message and never read.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CsvImportButton, readCsvFile } from "./CsvImportButton";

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
});
