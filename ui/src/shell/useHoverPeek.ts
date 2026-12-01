/**
 * Hover-reveal state for an edge panel (the collapsed Functions sidebar).
 *
 * The old behaviour opened the panel the instant the pointer crossed the
 * window edge and tore it down the instant it left, with no transition —
 * every stray mouse move toward the edge slammed a panel over the page.
 * This models the calmer browser-sidebar pattern instead:
 *
 *   - hover INTENT: the pointer must rest on the edge for `openDelay` ms;
 *     a pass-by never opens anything (a click opens at once);
 *   - grace on leave: the panel waits `closeDelay` ms before closing, and
 *     re-entering cancels the close, so a diagonal move never drops it;
 *   - it stays open while it holds keyboard focus (typing in its search);
 *   - `mounted` outlives `open` by `exitMs`, so the slide-out can play
 *     before the element is removed.
 *
 * `open` flips one frame after `mounted`, so the element is first painted
 * in its closed pose and the CSS transition has something to animate from.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface HoverPeekOptions {
  /** Dwell time on the edge before the panel opens (ms). */
  openDelay?: number;
  /** Grace period after the pointer leaves before it closes (ms). */
  closeDelay?: number;
  /** Exit transition length; the panel unmounts after it (ms). */
  exitMs?: number;
}

export interface HoverPeek {
  /** Render the panel at all. */
  mounted: boolean;
  /** Apply the "open" pose (false = closed pose, entering or leaving). */
  open: boolean;
  /** Pointer rested on / left the edge trigger. */
  onTriggerEnter: () => void;
  onTriggerLeave: () => void;
  /** Pointer entered / left the panel itself. */
  onPanelEnter: () => void;
  onPanelLeave: () => void;
  /** Focus moved into / out of the panel. */
  onPanelFocus: () => void;
  onPanelBlur: () => void;
  /** Open immediately (click / keyboard on the trigger). */
  show: () => void;
  /** Close immediately (Escape, close button, navigation). */
  hide: () => void;
}

export const HOVER_PEEK_DEFAULTS = {
  openDelay: 140,
  closeDelay: 320,
  exitMs: 220,
} as const;

function clear(ref: { current: number | null }): void {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

export function useHoverPeek(options: HoverPeekOptions = {}): HoverPeek {
  const openDelay = options.openDelay ?? HOVER_PEEK_DEFAULTS.openDelay;
  const closeDelay = options.closeDelay ?? HOVER_PEEK_DEFAULTS.closeDelay;
  const exitMs = options.exitMs ?? HOVER_PEEK_DEFAULTS.exitMs;

  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const exitTimer = useRef<number | null>(null);
  const frame = useRef<number | null>(null);
  /* Timer twin of the frame: a throttled / hidden window never runs rAF,
     and the panel must not hang in its closed pose when that happens. */
  const frameFallback = useRef<number | null>(null);
  const hovered = useRef(false);
  const focused = useRef(false);

  const cancelFrame = useCallback(() => {
    if (frame.current !== null) {
      window.cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    clear(frameFallback);
  }, []);

  const show = useCallback(() => {
    clear(openTimer);
    clear(closeTimer);
    clear(exitTimer);
    setMounted(true);
    cancelFrame();
    const arm = () => {
      cancelFrame();
      setOpen(true);
    };
    frame.current = window.requestAnimationFrame(arm);
    frameFallback.current = window.setTimeout(arm, 48);
  }, [cancelFrame]);

  const hide = useCallback(() => {
    clear(openTimer);
    clear(closeTimer);
    cancelFrame();
    setOpen(false);
    clear(exitTimer);
    exitTimer.current = window.setTimeout(() => {
      exitTimer.current = null;
      setMounted(false);
    }, exitMs);
  }, [exitMs, cancelFrame]);

  const scheduleClose = useCallback(() => {
    clear(closeTimer);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      /* Re-checked at fire time: the pointer may have come back, or focus
         may have moved into the panel while the timer ran. */
      if (!hovered.current && !focused.current) hide();
    }, closeDelay);
  }, [closeDelay, hide]);

  const onTriggerEnter = useCallback(() => {
    hovered.current = true;
    clear(closeTimer);
    clear(openTimer);
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      show();
    }, openDelay);
  }, [openDelay, show]);

  const onTriggerLeave = useCallback(() => {
    hovered.current = false;
    /* Left before the dwell elapsed: a pass-by, nothing opens. */
    clear(openTimer);
    scheduleClose();
  }, [scheduleClose]);

  const onPanelEnter = useCallback(() => {
    hovered.current = true;
    clear(closeTimer);
  }, []);

  const onPanelLeave = useCallback(() => {
    hovered.current = false;
    scheduleClose();
  }, [scheduleClose]);

  const onPanelFocus = useCallback(() => {
    focused.current = true;
    clear(closeTimer);
  }, []);

  const onPanelBlur = useCallback(() => {
    focused.current = false;
    scheduleClose();
  }, [scheduleClose]);

  useEffect(
    () => () => {
      clear(openTimer);
      clear(closeTimer);
      clear(exitTimer);
      cancelFrame();
    },
    [cancelFrame],
  );

  return {
    mounted,
    open,
    onTriggerEnter,
    onTriggerLeave,
    onPanelEnter,
    onPanelLeave,
    onPanelFocus,
    onPanelBlur,
    show,
    hide,
  };
}
