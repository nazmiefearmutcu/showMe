/**
 * SurfaceView that remembers the last view chosen in a pane.
 *
 * The viz kit owns the 3D / Heat / Lines / Table switch internally and exposes
 * no change callback, so this wrapper listens for clicks on the switch (capture
 * phase) and stores the label it picked. The stored view is passed back in as
 * `defaultView` on the next mount. A view the surface does not support is never
 * stored, and the first supported view is used instead.
 */
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";
import { SurfaceView, type SurfaceViewId, type SurfaceViewProps } from "@/viz";
import { usePersistentOption } from "@/functions/function-control-state";
import type { SurfaceInspectorProps } from "./SurfaceInspector";
import { SurfaceInspectorToggle } from "./SurfaceInspectorToggle";

export const SURFACE_VIEW_IDS: readonly SurfaceViewId[] = ["3d", "heat", "lines", "table"];

const KEYS_THAT_MOVE_SELECTION: ReadonlySet<string> = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  " ",
  "Enter",
]);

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
  /**
   * Optional data inspector (Summary, Raw JSON, Chart source, Log). When given, an
   * Inspector toggle sits under the chart; the drawer stays closed until asked for.
   */
  inspector?: Omit<SurfaceInspectorProps, "testId"> & { testId?: string };
  /**
   * Optional warning shown above the surface only while the 3D view is the active one
   * (for example a sparse-grid badge on a derived surface). Null hides it.
   */
  viewWarning?: ReactNode;
}

export function PersistentSurfaceView({
  storageKey,
  initialView = "heat",
  views,
  inspector,
  viewWarning,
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

  // Keyboard users move the selection with the arrow keys, which fires no click. The
  // selection has already moved by key-up, so the checked radio is read there.
  const onKeyUpCapture = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!KEYS_THAT_MOVE_SELECTION.has(event.key)) return;
    const checked = event.currentTarget.querySelector<HTMLElement>(
      '[role="radio"][aria-checked="true"]',
    );
    const id = checked ? LABEL_TO_ID[(checked.textContent ?? "").trim()] : undefined;
    if (id && offered.includes(id)) setStored(id);
  };

  return (
    <div
      onClickCapture={onClickCapture}
      onKeyUpCapture={onKeyUpCapture}
      data-surface-view-store={storageKey}
    >
      {viewWarning && defaultView === "3d" ? viewWarning : null}
      <SurfaceView
        key={offered.join(",")}
        {...rest}
        views={offered}
        defaultView={defaultView}
      />
      {inspector ? <SurfaceInspectorToggle inspector={inspector} /> : null}
    </div>
  );
}
