import { describe, expect, it } from "vitest";
import type { CredentialRecord } from "./exchange-store";
import {
  buildConnectionFile,
  connectionFileName,
  parseConnectionFile,
} from "./connection-transfer";

const NOW = new Date("2026-11-29T10:00:00.000Z");

const RECORD: CredentialRecord = {
  id: "c1",
  exchange_id: "binance",
  account_label: "Main spot",
  permissions: ["read", "trade"],
  created_at: "2026-01-01T00:00:00Z",
  last_verified: "2026-11-01T00:00:00Z",
};

function fileWith(connections: unknown[]): string {
  return JSON.stringify({ format: "showme.connections", version: 1, connections });
}

describe("buildConnectionFile", () => {
  it("writes metadata only, with secrets marked redacted", () => {
    const file = buildConnectionFile([RECORD], NOW);
    expect(file.secrets).toBe("redacted");
    expect(file.exported_at).toBe(NOW.toISOString());
    expect(file.connections).toEqual([
      {
        exchange_id: "binance",
        account_label: "Main spot",
        permissions: ["read", "trade"],
      },
    ]);
    expect(JSON.stringify(file)).not.toMatch(/last_verified|secret_|api_?key/i);
  });

  it("dates the file name", () => {
    expect(connectionFileName(NOW)).toBe("showme-connections-2026-11-29.json");
  });
});

describe("parseConnectionFile", () => {
  it("round-trips an export", () => {
    const text = JSON.stringify(buildConnectionFile([RECORD], NOW));
    const result = parseConnectionFile(text);
    expect(result.ok).toBe(true);
    expect(result.rejected).toEqual([]);
    expect(result.connections).toEqual([
      {
        exchange_id: "binance",
        account_label: "Main spot",
        permissions: ["read", "trade"],
      },
    ]);
  });

  it("refuses the whole file when it is not JSON or not a ShowMe export", () => {
    expect(parseConnectionFile("{not json").ok).toBe(false);
    expect(
      parseConnectionFile(JSON.stringify({ format: "other", version: 1 })).error,
    ).toMatch(/not a ShowMe/);
    expect(
      parseConnectionFile(
        JSON.stringify({ format: "showme.connections", version: 9, connections: [] }),
      ).error,
    ).toMatch(/version 9/);
  });

  it("rejects an entry that carries any secret-looking field", () => {
    const result = parseConnectionFile(
      fileWith([
        {
          exchange_id: "kraken",
          account_label: "A",
          permissions: ["read"],
          api_secret: "xyz",
        },
        { exchange_id: "kraken", account_label: "B", permissions: ["read"] },
      ]),
    );
    expect(result.ok).toBe(true);
    expect(result.rejected).toEqual([
      expect.objectContaining({
        position: 1,
        reason: expect.stringMatching(/secret field/),
      }),
    ]);
    expect(result.connections.map((c) => c.account_label)).toEqual(["B"]);
  });

  it("reports bad entries by position and keeps the good ones", () => {
    const result = parseConnectionFile(
      fileWith([
        "nope",
        { exchange_id: "", account_label: "x", permissions: ["read"] },
        { exchange_id: "okx", account_label: "x".repeat(200), permissions: ["read"] },
        { exchange_id: "okx", account_label: "Good", permissions: ["admin"] },
        {
          exchange_id: "okx",
          account_label: "Good",
          permissions: ["trade", "trade", "read"],
        },
      ]),
    );
    expect(result.rejected.map((r) => r.position)).toEqual([1, 2, 3, 4]);
    expect(result.connections).toEqual([
      { exchange_id: "okx", account_label: "Good", permissions: ["trade", "read"] },
    ]);
  });

  it("defaults permissions to read when the field is absent", () => {
    const result = parseConnectionFile(
      fileWith([{ exchange_id: "okx", account_label: "R" }]),
    );
    expect(result.connections[0].permissions).toEqual(["read"]);
  });
});
