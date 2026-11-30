/**
 * Control-strip helpers for the option surfaces (IVOL, OVDV).
 *
 * Pure functions only: the request-parameter mapping for the IV method and the
 * DTE window, and the caption that states each control's default and whether the
 * current value came from the seed default or from the user. Nothing here invents
 * a value; an unset control sends nothing and the backend default applies.
 */
import { DTE_ALL, type DteBand, type DteRange } from "./surface-grid";

/** IV solver choices. "provider" keeps the vol the option chain reports (the seed default). */
export const IV_METHOD_IDS = ["provider", "newton", "bisection", "brent"] as const;
export type IvMethod = (typeof IV_METHOD_IDS)[number];
export const IV_METHOD_DEFAULT: IvMethod = "provider";

export const IV_METHOD_LABELS: Record<IvMethod, string> = {
  provider: "Provider IV",
  newton: "Newton",
  bisection: "Bisection",
  brent: "Brent",
};

/** One-line description of each solver, shown as the control's note. */
export const IV_METHOD_NOTES: Record<IvMethod, string> = {
  provider: "IV is the provider's impliedVolatility for each contract. No solver runs.",
  newton:
    "Each chain mid is re-solved with Newton-Raphson; bisection takes over for any cell Newton does not converge on.",
  bisection:
    "Each chain mid is re-solved by bisection only: slower, but it never overshoots.",
  brent: "Each chain mid is re-solved with Brent's root finder over the same bracket.",
};

/**
 * Query parameters for the DTE range. "All expiries" sends nothing; a preset sends the
 * band the seed-derived table holds for it (an unknown id sends nothing either).
 */
export function dteRequestParams(
  range: DteRange,
  bands: Record<string, DteBand> = {},
): { dte_min?: number; dte_max?: number } {
  if (range === DTE_ALL) return {};
  const band = bands[range];
  if (!band) return {};
  return { dte_min: band.min, dte_max: band.max };
}

/** Query parameter for the IV method. The seed default ("provider") sends nothing. */
export function ivMethodRequestParams(method: IvMethod): { iv_method?: IvMethod } {
  return method === IV_METHOD_DEFAULT ? {} : { iv_method: method };
}

/**
 * The source caption shown beside a control: the seed default when the value is the
 * default, otherwise the user's choice next to the default it replaced.
 */
export function sourceCaption(args: {
  current: string;
  defaultLabel: string;
  isDefault: boolean;
}): string {
  return args.isDefault
    ? `default ${args.defaultLabel} (seed)`
    : `${args.current} (you); seed default ${args.defaultLabel}`;
}

/**
 * IV method choices as the IVOL seed declares them. Only options this pane can
 * label are kept; with no manifest yet (or none usable) the local list is used.
 */
export function ivMethodsFromSeed(
  options: readonly string[] | null | undefined,
): readonly IvMethod[] {
  if (!options || options.length === 0) return IV_METHOD_IDS;
  const known = options.filter((o): o is IvMethod =>
    (IV_METHOD_IDS as readonly string[]).includes(o),
  );
  return known.length > 0 ? known : IV_METHOD_IDS;
}
