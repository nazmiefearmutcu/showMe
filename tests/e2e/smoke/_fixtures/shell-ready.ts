import { expect, type Page } from "@playwright/test";

/**
 * Boot is done when the intro splash has handed over: `.app-shell` drops
 * `aria-hidden` once the dashboard is ready (backend function index merged,
 * or the stub fallback), and the splash (`aria-label="showMe loading"`)
 * detaches after its leave animation, so clicks reach the shell.
 *
 * This replaces the old status-bar "FN <count>" signal, which the status bar
 * no longer shows (removed 2026-11-13 at the owner's request).
 */
export async function waitForShellReady(page: Page, timeout = 8_000): Promise<void> {
  await expect(page.locator(".app-shell")).not.toHaveAttribute("aria-hidden", "true", { timeout });
  await expect(page.locator('[aria-label="showMe loading"]')).toHaveCount(0, { timeout: 6_000 });
}
