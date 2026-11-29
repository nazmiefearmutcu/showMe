/**
 * TECH pane — the monospace face comes from the theme token, not a literal family name
 * (research-technical-rating nit). A literal would ignore the theme's font override.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(resolve(__dirname, "TECH.tsx"), "utf-8");

describe("TECH pane typography", () => {
  it("uses the --font-mono theme token and no hard-coded JetBrains Mono literal", () => {
    expect(source).not.toMatch(/JetBrains Mono/);
    expect(source).toMatch(/fontFamily:\s*"var\(--font-mono\)"/);
  });
});
