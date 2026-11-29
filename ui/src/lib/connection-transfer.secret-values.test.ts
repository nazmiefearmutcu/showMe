/**
 * Key material is refused by its value, not only by its field name: a key
 * pasted under an innocent field, or typed as an account label, must never be
 * imported or exported. Refusal reasons name the field, never the value.
 */
import { describe, expect, it } from "vitest";
import {
  buildConnectionFile,
  looksLikeSecretValue,
  parseConnectionFile,
} from "./connection-transfer";
import type { CredentialRecord } from "./exchange-store";

const KEY = "Q7mX2pLz9VbN4hR8tYcW3eKd";

function fileWith(entry: Record<string, unknown>): string {
  return JSON.stringify({
    format: "showme.connections",
    version: 1,
    secrets: "redacted",
    connections: [entry],
  });
}

describe("looksLikeSecretValue", () => {
  it("flags known key prefixes and long opaque tokens", () => {
    expect(looksLikeSecretValue("sk-abcdefghijklmnop1234")).toBe(true);
    expect(looksLikeSecretValue("AKIAABCDEFGHIJKLMNOP")).toBe(true);
    expect(looksLikeSecretValue("ghp_abcdefghij1234")).toBe(true);
    expect(looksLikeSecretValue("Bearer abcdefgh12")).toBe(true);
    expect(looksLikeSecretValue(KEY)).toBe(true);
  });

  it("leaves ordinary labels and names alone", () => {
    expect(looksLikeSecretValue("binance-main-2024")).toBe(false);
    expect(looksLikeSecretValue("Main account")).toBe(false);
    expect(looksLikeSecretValue("Kraken.trade.desk")).toBe(false);
    expect(looksLikeSecretValue("short1")).toBe(false);
    expect(looksLikeSecretValue("")).toBe(false);
  });
});

describe("import refuses key material by value", () => {
  it("rejects a key typed as the account label", () => {
    const result = parseConnectionFile(
      fileWith({ exchange_id: "binance", account_label: KEY, permissions: ["read"] }),
    );
    expect(result.connections).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/account_label/);
    expect(result.rejected[0].reason).not.toContain(KEY);
  });

  it("rejects a key hidden under an innocent field name", () => {
    const result = parseConnectionFile(
      fileWith({
        exchange_id: "binance",
        account_label: "Main",
        permissions: ["read"],
        notes: { memo: "sk-abcdefghijklmnop1234" },
      }),
    );
    expect(result.connections).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/notes\.memo/);
    expect(result.rejected[0].reason).not.toContain("sk-abcdefghijklmnop1234");
  });

  it("keeps a normal entry", () => {
    const result = parseConnectionFile(
      fileWith({
        exchange_id: "binance",
        account_label: "binance-main-2024",
        permissions: ["read"],
      }),
    );
    expect(result.rejected).toHaveLength(0);
    expect(result.connections[0].account_label).toBe("binance-main-2024");
  });
});

describe("export never writes a key-looking label", () => {
  const record = (label: string): CredentialRecord => ({
    id: "c1",
    exchange_id: "binance",
    account_label: label,
    permissions: ["read"],
    created_at: "2026-11-01T00:00:00Z",
    last_verified: null,
  });

  it("replaces a key-looking label with a placeholder", () => {
    const file = buildConnectionFile([record(KEY)], new Date("2026-11-29T00:00:00Z"));
    expect(JSON.stringify(file)).not.toContain(KEY);
    expect(file.connections[0].account_label).toBe("Connection (label hidden)");
  });

  it("writes an ordinary label unchanged", () => {
    const file = buildConnectionFile([record("binance-main-2024")]);
    expect(file.connections[0].account_label).toBe("binance-main-2024");
  });
});
