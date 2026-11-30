/**
 * Inspector toggle under a surface chart. The drawer is closed until the user asks for it,
 * so the pane stays calm; the button states the open state with aria-expanded.
 */
import { useState } from "react";
import { SurfaceInspector, type SurfaceInspectorProps } from "./SurfaceInspector";

export interface SurfaceInspectorToggleProps {
  inspector: Omit<SurfaceInspectorProps, "testId"> & { testId?: string };
}

export function SurfaceInspectorToggle({ inspector }: SurfaceInspectorToggleProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="surface-inspector-host">
      <button
        type="button"
        className="btn"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? "Hide inspector" : "Inspector"}
      </button>
      {open ? <SurfaceInspector {...inspector} /> : null}
    </div>
  );
}
