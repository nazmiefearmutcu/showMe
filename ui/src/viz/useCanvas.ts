/**
 * showMe viz kit — DPR-aware canvas bound to its container's size.
 *
 * The canvas backing store always matches the CSS box × devicePixelRatio,
 * so lines stay crisp and pointer coordinates map 1:1 to drawing
 * coordinates (a squeezed bitmap puts the crosshair off the cursor). Paints
 * are coalesced into one requestAnimationFrame. In jsdom (no 2D context)
 * the paint callback is simply not called.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { resolveCssColor } from "./theme";

export interface CanvasSize {
  width: number;
  height: number;
}

export type PaintFn = (ctx: CanvasRenderingContext2D, size: CanvasSize) => void;

export interface UseCanvasResult {
  /** Attach to the element whose box the canvas fills (position: relative). */
  hostRef: RefObject<HTMLDivElement>;
  canvasRef: RefObject<HTMLCanvasElement>;
  size: CanvasSize;
  /** Request a repaint on the next frame. */
  repaint: () => void;
}

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function useCanvas(paint: PaintFn, deps: readonly unknown[]): UseCanvasResult {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<CanvasSize>({ width: 0, height: 0 });
  const paintRef = useRef(paint);
  paintRef.current = paint;
  const frame = useRef<number | null>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const flush = useCallback(() => {
    frame.current = null;
    const canvas = canvasRef.current;
    const { width, height } = sizeRef.current;
    if (!canvas || width <= 0 || height <= 0) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    paintRef.current(withCssColors(ctx), { width, height });
  }, []);

  const repaint = useCallback(() => {
    if (frame.current != null) return;
    if (typeof requestAnimationFrame === "function") frame.current = requestAnimationFrame(flush);
    else flush();
  }, [flush]);

  useIsoLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => {
      const rect = host.getBoundingClientRect();
      const next = { width: Math.max(0, Math.floor(rect.width)), height: Math.max(0, Math.floor(rect.height)) };
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    repaint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size, repaint, ...deps]);

  /* Cancel a pending paint on unmount — and forget its id: StrictMode's
     simulated unmount/remount runs this cleanup, and a stale id would make
     every later repaint() think a frame is already queued (blank canvas). */
  useEffect(
    () => () => {
      if (frame.current != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame.current);
      frame.current = null;
    },
    [],
  );

  return { hostRef, canvasRef, size, repaint };
}

const wrapped = new WeakMap<CanvasRenderingContext2D, CanvasRenderingContext2D>();

/**
 * The paint context resolves `var(--token)` colours on fillStyle / strokeStyle
 * / shadowColor writes, so panes can pass theme tokens exactly as they do in
 * CSS. Methods are bound once per context (no per-call allocation).
 */
export function withCssColors(ctx: CanvasRenderingContext2D): CanvasRenderingContext2D {
  const hit = wrapped.get(ctx);
  if (hit) return hit;
  const bound = new Map<PropertyKey, unknown>();
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      let fn = bound.get(prop);
      if (!fn) {
        fn = (v as (...a: unknown[]) => unknown).bind(target);
        bound.set(prop, fn);
      }
      return fn;
    },
    set(target, prop, value) {
      const next =
        (prop === "fillStyle" || prop === "strokeStyle" || prop === "shadowColor") && typeof value === "string"
          ? resolveCssColor(value)
          : value;
      return Reflect.set(target, prop, next, target);
    },
  });
  wrapped.set(ctx, proxy);
  return proxy;
}

/** Pointer position relative to an element's box. */
export function localPoint(e: { clientX: number; clientY: number }, el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
