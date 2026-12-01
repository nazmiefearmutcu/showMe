import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CredentialRecord } from "@/lib/exchange-store";

const downloadMock = vi.fn((_name: string, _json: string) => true);
vi.mock("@/lib/connection-transfer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/connection-transfer")>();
  return {
    ...actual,
    downloadConnectionFile: (name: string, json: string) => downloadMock(name, json),
  };
});

import { ConnectionTransfer } from "./ConnectionTransfer";

const RECORD: CredentialRecord = {
  id: "c1",
  exchange_id: "kraken",
  account_label: "Desk",
  permissions: ["read"],
  created_at: "2026-01-01T00:00:00Z",
  last_verified: null,
};

afterEach(() => {
  cleanup();
  downloadMock.mockClear();
});

describe("ConnectionTransfer", () => {
  it("exports metadata with secrets redacted and says so", () => {
    render(<ConnectionTransfer credentials={[RECORD]} onPickExchange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Export to file" }));
    expect(downloadMock).toHaveBeenCalledTimes(1);
    const [name, json] = downloadMock.mock.calls[0] as unknown as [string, string];
    expect(name).toMatch(/^showme-connections-\d{4}-\d{2}-\d{2}\.json$/);
    expect(JSON.parse(json).secrets).toBe("redacted");
    expect(json).toContain('"account_label": "Desk"');
    expect(screen.getByRole("status").textContent).toContain("Secrets are not included");
  });

  it("previews an imported file and opens the chosen exchange", async () => {
    const onPick = vi.fn();
    render(<ConnectionTransfer credentials={[]} onPickExchange={onPick} />);
    const file = new File(
      [
        JSON.stringify({
          format: "showme.connections",
          version: 1,
          connections: [
            { exchange_id: "okx", account_label: "Fund", permissions: ["read"] },
            {
              exchange_id: "okx",
              account_label: "Leaky",
              permissions: ["read"],
              apiSecret: "x",
            },
          ],
        }),
      ],
      "conn.json",
      { type: "application/json" },
    );
    const input = screen.getByLabelText("Import connections file") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    const preview = await screen.findByTestId("conn-import-preview");
    await waitFor(() => expect(preview.textContent).toContain("1 connection ready"));
    expect(preview.textContent).toContain("Entry 2 skipped");
    fireEvent.click(screen.getByRole("button", { name: /Fund · okx/ }));
    expect(onPick).toHaveBeenCalledWith("okx");
  });

  it("shows a clear error for a file that is not a connection export", async () => {
    render(<ConnectionTransfer credentials={[]} onPickExchange={() => {}} />);
    const file = new File(["{}"], "other.json", { type: "application/json" });
    fireEvent.change(screen.getByLabelText("Import connections file"), {
      target: { files: [file] },
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /not a ShowMe connection export/,
    );
  });
});
