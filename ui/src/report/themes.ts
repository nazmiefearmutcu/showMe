/**
 * Report themes. Each theme is a set of literal colours so the self-contained HTML
 * export looks the same on any machine, and the on-screen canvas applies the same
 * values as CSS custom properties. Printing always uses the paper theme: printed
 * output must stay light and legible whatever the screen theme is.
 */
import type { ThemeId } from "./model";

export interface ReportTheme {
  id: ThemeId;
  label: string;
  description: string;
  page: string;
  ink: string;
  muted: string;
  rule: string;
  accent: string;
  positive: string;
  negative: string;
  warn: string;
  surface: string;
  scheme: "light" | "dark";
}

export const THEMES: Record<ThemeId, ReportTheme> = {
  paper: {
    id: "paper",
    label: "Paper",
    description: "Light page with navy accents. Prints and exports as-is.",
    page: "#ffffff",
    ink: "#1d232b",
    muted: "#5c6670",
    rule: "#d7dde4",
    accent: "#1f5fae",
    positive: "#1b7f4b",
    negative: "#b3261e",
    warn: "#9a6700",
    surface: "#f4f6f9",
    scheme: "light",
  },
  slate: {
    id: "slate",
    label: "Slate",
    description: "Dark page for reviewing on screen. Prints on paper.",
    page: "#1b222c",
    ink: "#e6ebf2",
    muted: "#9aa7b6",
    rule: "#2e3846",
    accent: "#6aa9ff",
    positive: "#4ccf8a",
    negative: "#ff7b72",
    warn: "#e3b341",
    surface: "#232b37",
    scheme: "dark",
  },
  terminal: {
    id: "terminal",
    label: "Terminal",
    description: "Dark green-on-black. Prints on paper.",
    page: "#0b0f0c",
    ink: "#d9f3e0",
    muted: "#8fb39a",
    rule: "#1f3326",
    accent: "#3ddc84",
    positive: "#3ddc84",
    negative: "#ff6b6b",
    warn: "#f2c14e",
    surface: "#111a14",
    scheme: "dark",
  },
};

export function themeFor(id: ThemeId): ReportTheme {
  return THEMES[id] ?? THEMES.paper;
}

/** The theme a printed or PDF report uses, whatever the screen theme is. */
export function printTheme(): ReportTheme {
  return THEMES.paper;
}

/** CSS custom properties for the canvas, so the on-screen page and the export share one palette. */
export function themeVariables(theme: ReportTheme): Record<string, string> {
  return {
    "--rpt-page": theme.page,
    "--rpt-ink": theme.ink,
    "--rpt-muted": theme.muted,
    "--rpt-rule": theme.rule,
    "--rpt-accent": theme.accent,
    "--rpt-positive": theme.positive,
    "--rpt-negative": theme.negative,
    "--rpt-warn": theme.warn,
    "--rpt-surface": theme.surface,
  };
}
