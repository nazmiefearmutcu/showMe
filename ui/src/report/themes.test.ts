import { describe, expect, it } from "vitest";
import { THEMES, printTheme, themeFor, themeVariables } from "./themes";

describe("report themes", () => {
  it("offers paper, slate and terminal with literal colours for export", () => {
    expect(Object.keys(THEMES)).toEqual(["paper", "slate", "terminal"]);
    for (const t of Object.values(THEMES)) {
      expect(t.ink).toMatch(/^#[0-9a-f]{6}$/i);
      expect(t.page).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("falls back to paper for an unknown theme id", () => {
    expect(themeFor("neon" as never).id).toBe("paper");
    expect(themeFor("slate").id).toBe("slate");
  });

  it("prints on paper whatever the screen theme is", () => {
    expect(printTheme().id).toBe("paper");
    expect(printTheme().scheme).toBe("light");
  });

  it("exposes one CSS custom property per colour token", () => {
    const vars = themeVariables(THEMES.terminal);
    expect(vars["--rpt-page"]).toBe(THEMES.terminal.page);
    expect(vars["--rpt-accent"]).toBe(THEMES.terminal.accent);
    expect(Object.keys(vars).every((k) => k.startsWith("--rpt-"))).toBe(true);
  });
});
