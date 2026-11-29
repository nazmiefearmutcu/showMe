/**
 * SurfaceView that remembers the last view chosen in a pane.
 *
 * The viz kit owns the 3D / Heat / Lines / Table switch internally and exposes
 * no change callback, so this wrapper listens for clicks on the switch (capture
 * phase) and stores the label it picked. The stored view is passed back in as
 * `defaultView` on the next mount. A view the surface does not support is never
 * stored, and the first supported view is used instead.
 */
import type { MouseEvent as ReactMouseEvent } from "react";
import { SurfaceView, type SurfaceViewId, type SurfaceViewProps } from "@/viz";
import { usePersistentOption } from "@/functions/function-control-state";

export const SURFACE_VIEW_IDS: readonly SurfaceViewId[] = ["3d", "heat", "lines", "table"];

const LABEL_TO_ID: Record<string, SurfaceViewId> = {
  "3D": "3d",
  Heat: "heat",
  Lines: "lines",
  Table: "table",
};

export interface PersistentSurfaceViewProps extends Omit<SurfaceViewProps, "defaultView"> {
  /** Storage key, in the `showme.<code>.<param>` format. */
  storageKey: string;
  /** Used when nothing is stored yet. */
  initialView?: SurfaceViewId;
}

export function PersistentSurfaceView({
  storageKey,
  initialView = "heat",
  views,
  ...rest
}: PersistentSurfaceViewProps) {
  const offered = (views && views.length ? views : SURFACE_VIEW_IDS).filter(
    (v, i, all) => all.indexOf(v) === i,
  );
  const [stored, setStored] = usePersistentOption<SurfaceViewId>(
    storageKey,
    SURFACE_VIEW_IDS,
    initialView,
  );
  const defaultView = offered.includes(stored) ? stored : offered[0];

  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const radio = target?.closest?.('[role="radio"]');
    const id = radio ? LABEL_TO_ID[(radio.textContent ?? "").trim()] : undefined;
    if (id && offered.includes(id)) setStored(id);
  };

  return (
    <div onClickCapture={onClickCapture} data-surface-view-store={storageKey}>
      <SurfaceView
        key={offered.join(",")}
        {...rest}
        views={offered}
        defaultView={defaultView}
      />
    </div>
  );
}
