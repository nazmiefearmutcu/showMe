/**
 * Global "refresh all panes" action, shared by the F5 key, the command palette
 * and any other host. It refetches every active registered pane (see
 * refresh-registry.ts), re-runs the status probes (sidecar health), bumps the
 * home-grid epoch for widgets that poll outside useFunction, and reports the
 * count in a toast.
 */
import { requestHomeRefresh } from "@/panes/welcome-grid/home-refresh";
import {
  refreshRegisteredPanes,
  runStatusProbes,
  type RefreshRegistryResult,
} from "./refresh-registry";
import { toast } from "./toast";

export interface RefreshAllResult extends RefreshRegistryResult {
  /** Status probes (sidecar health and similar) that were re-run. */
  probed: number;
}

export function refreshAllPanes(): RefreshAllResult {
  const result = refreshRegisteredPanes();
  const probed = runStatusProbes();
  requestHomeRefresh();
  const { refreshed, skipped } = result;
  if (refreshed === 0) {
    if (probed > 0) {
      toast.info("Status re-checked", "No live pane is open and visible; the sidecar status was refreshed.");
    } else {
      toast.warn("Nothing to refresh", "No live pane is open and visible.");
    }
  } else {
    const noun = refreshed === 1 ? "pane" : "panes";
    const hidden = skipped > 0 ? ` ${skipped} hidden or idle skipped.` : "";
    const status = probed > 0 ? " Sidecar status re-checked." : "";
    toast.info(`Refreshing ${refreshed} live ${noun}`, `Data is re-fetched now.${hidden}${status}`);
  }
  return { ...result, probed };
}
