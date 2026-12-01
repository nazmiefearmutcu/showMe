import { createContext, useContext, useEffect, useRef, useState } from "react";

export const PaneVisibilityContext = createContext(true);

/** Observe the actual workspace leaf, including panes covered by a layout. */
export function usePaneIntersection() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, visible };
}

export function usePaneIsVisible(): boolean {
  const paneVisible = useContext(PaneVisibilityContext);
  const [pageVisible, setPageVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return paneVisible && pageVisible;
}
