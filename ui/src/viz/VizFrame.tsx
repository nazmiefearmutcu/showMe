/**
 * showMe viz kit — the frame every chart sits in.
 *
 * One quiet layout for all charts: a title row (title, subtitle, a slot for
 * view switches, CSV / PNG export), an optional legend whose chips toggle
 * series, the plot body, and a provenance footer (source · as of). Charts
 * render their canvas inside `children`; the frame never paints data.
 */
import type { CSSProperties, ReactNode } from "react";
import "./viz.css";

export interface LegendItem {
  id: string;
  label: string;
  color: string;
  hidden?: boolean;
  /** Optional value shown after the label (e.g. the last reading). */
  value?: string;
  dashed?: boolean;
}

export interface VizFrameProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  /** View switches, selectors — rendered right of the title. */
  controls?: ReactNode;
  legend?: LegendItem[];
  onToggleLegend?: (id: string) => void;
  onExportCsv?: () => void;
  onExportPng?: () => void;
  source?: string | null;
  asOf?: string | null;
  /** Footer note (method, caveat). */
  note?: ReactNode;
  /** Plot body height in px (the frame adds header / footer). Ignored with fill. */
  height?: number;
  /** Fill the parent's height instead of a fixed body height. */
  fill?: boolean;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  children: ReactNode;
}

export function VizFrame({
  title,
  subtitle,
  controls,
  legend,
  onToggleLegend,
  onExportCsv,
  onExportPng,
  source,
  asOf,
  note,
  height = 280,
  fill = false,
  className,
  style,
  testId,
  children,
}: VizFrameProps) {
  const hasHeader = title != null || subtitle != null || controls != null || onExportCsv != null || onExportPng != null;
  const hasFooter = !!source || !!asOf || note != null;
  return (
    <figure
      className={`viz-frame${fill ? " viz-frame--fill" : ""}${className ? ` ${className}` : ""}`}
      style={style}
      data-testid={testId}
    >
      {hasHeader && (
        <figcaption className="viz-frame__head">
          <div className="viz-frame__titles">
            {title != null && <span className="viz-frame__title">{title}</span>}
            {subtitle != null && <span className="viz-frame__subtitle">{subtitle}</span>}
          </div>
          <div className="viz-frame__controls">
            {controls}
            {onExportCsv && (
              <button type="button" className="viz-btn" onClick={onExportCsv} title="Download the data as CSV">
                CSV
              </button>
            )}
            {onExportPng && (
              <button type="button" className="viz-btn" onClick={onExportPng} title="Save the chart as PNG">
                PNG
              </button>
            )}
          </div>
        </figcaption>
      )}
      {legend && legend.length > 0 && (
        <div className="viz-legend" role="list" aria-label="Series">
          {legend.map((item) => (
            <button
              key={item.id}
              type="button"
              role="listitem"
              className={`viz-legend__item${item.hidden ? " is-hidden" : ""}`}
              aria-pressed={!item.hidden}
              onClick={onToggleLegend ? () => onToggleLegend(item.id) : undefined}
              disabled={!onToggleLegend}
              title={onToggleLegend ? (item.hidden ? "Show series" : "Hide series") : undefined}
            >
              <span
                className={`viz-legend__swatch${item.dashed ? " is-dashed" : ""}`}
                style={{ background: item.dashed ? undefined : item.color, borderColor: item.color }}
              />
              <span className="viz-legend__label">{item.label}</span>
              {item.value != null && <span className="viz-legend__value">{item.value}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="viz-frame__body" style={fill ? undefined : { height }}>
        {children}
      </div>
      {hasFooter && (
        <div className="viz-frame__foot">
          {source && <span>Source: {source}</span>}
          {asOf && <span>As of {asOf}</span>}
          {note != null && <span className="viz-frame__note">{note}</span>}
        </div>
      )}
    </figure>
  );
}

export interface SegmentedOption<T extends string> {
  id: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

/** Small segmented switch for chart views ("3D / Heat / Lines"), chart types, ranges. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <div className="viz-seg" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={o.id === value}
          className={`viz-seg__opt${o.id === value ? " is-active" : ""}`}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Honest empty state inside a chart body: says why there is nothing to draw. */
export function VizEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="viz-empty" role="status">
      {children}
    </div>
  );
}

export interface TooltipRow {
  label: string;
  value: string;
  color?: string;
}

/** Hover readout positioned near the pointer, flipped to stay inside the host. */
export function VizTooltip({
  x,
  y,
  hostWidth,
  hostHeight,
  title,
  rows,
  footer,
}: {
  x: number;
  y: number;
  hostWidth: number;
  hostHeight: number;
  title?: string;
  rows: TooltipRow[];
  /** Optional last line (e.g. "Source: FRED · observation 2026-11-01"). */
  footer?: string;
}) {
  const flipX = x > hostWidth * 0.6;
  const flipY = y > hostHeight * 0.6;
  const style: CSSProperties = {
    left: flipX ? undefined : x + 14,
    right: flipX ? hostWidth - x + 14 : undefined,
    top: flipY ? undefined : y + 12,
    bottom: flipY ? hostHeight - y + 12 : undefined,
  };
  return (
    <div className="viz-tooltip" style={style} role="tooltip">
      {title && <div className="viz-tooltip__title">{title}</div>}
      {rows.map((r, i) => (
        <div key={`${r.label}-${i}`} className="viz-tooltip__row">
          {r.color && <span className="viz-tooltip__dot" style={{ background: r.color }} />}
          <span className="viz-tooltip__label">{r.label}</span>
          <span className="viz-tooltip__value">{r.value}</span>
        </div>
      ))}
      {footer && <div className="viz-tooltip__foot">{footer}</div>}
    </div>
  );
}
