import { useEffect } from "react";
import { usePaneIsVisible } from "./pane-visibility";
import { useStrategyStore } from "./strategy-store";

let viewers = 0;
let generation = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let pending: Promise<void> | null = null;

/** One read-only list poll shared by all visible strategy and assistant panes. */
export function useStrategyListPolling() {
  const visible = usePaneIsVisible();
  useEffect(() => {
    if (!visible) return;
    viewers += 1;
    if (viewers === 1) {
      const current = ++generation;
      const poll = async () => {
        if (current !== generation || viewers === 0) return;
        pending ??= Promise.resolve(useStrategyStore.getState().loadList()).finally(() => { pending = null; });
        try { await pending; } finally {
          if (current === generation && viewers > 0) timer = setTimeout(() => void poll(), 15_000);
        }
      };
      void poll();
    }
    return () => {
      viewers -= 1;
      if (viewers === 0) { generation += 1; clearTimeout(timer); }
    };
  }, [visible]);
}
