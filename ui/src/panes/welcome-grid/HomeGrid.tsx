/**
 * Home dashboard mount for the widget grid. Collapsed by default so the
 * classic home layout above it is unchanged; opening it reveals the grid.
 */
import { WidgetGrid } from "./WidgetGrid";
import { renderHomeWidget } from "./widgets/WidgetBodies";

export function HomeGrid() {
  return (
    <details className="wx-home-grid" data-testid="home-grid-disclosure">
      <summary className="wx-home-grid__summary">Widget grid</summary>
      <div className="wx-home-grid__body">
        <WidgetGrid scope="local" renderWidget={renderHomeWidget} />
      </div>
    </details>
  );
}
