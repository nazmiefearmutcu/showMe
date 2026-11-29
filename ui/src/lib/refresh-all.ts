/**
 * Global "refresh all panes" action, shared by the F5 key, the command palette
 * and any other host. It refetches every active registered pane (see
 * refresh-registry.ts), bumps the home-grid epoch for widgets that poll outside
 * useFunction, and reports the count in a toast.
 */
import { requestHomeRefresh } from "@/panes/welcome-grid/home-refresh";
import { refreshRegisteredPanes, type RefreshRegistryResult } from "./refresh-registry";
import { toast } from "./toast";

export function refreshAllPanes(): RefreshRegistryResult {
  const result = refreshRegisteredPanes();
  requestHomeRefresh();
  const { refreshed, skipped } = result;
  if (refreshed === 0) {
    toast.warn("Nothing to refresh", "No live pane is open and visible.");
  } else {
    const noun = refreshed === 1 ? "pane" : "panes";
    const hidden = skipped > 0 ? ` ${skipped} hidden or idle skipped.` : "";
    toast.info(`Refreshing ${refreshed} live ${noun}`, `Data is re-fetched now.${hidden}`);
  }
  return result;
}
