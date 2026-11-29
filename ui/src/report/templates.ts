/**
 * Report templates: starting layouts that bind real showMe function codes.
 *
 * A template leaves its symbol empty. Data blocks then say "choose a symbol" until
 * the author sets one, so an applied template never shows a made-up figure. The
 * gallery lists the bound codes before a template is applied, so the author sees
 * exactly which data the report will pull.
 */
import {
  boundCodes,
  createDocument,
  makeBlock,
  type Block,
  type BlockType,
  type IdFactory,
  type ReportDocument,
  type ThemeId,
  sequentialIds,
} from "./model";

export interface ReportTemplate {
  id: string;
  name: string;
  description: string;
  /** Block layout as [type, overrides] pairs; ids are assigned when the template is applied. */
  layout: Array<[BlockType, Record<string, unknown>?]>;
}

const h = (text: string, level: 1 | 2 | 3 = 2): [BlockType, Record<string, unknown>] => [
  "heading",
  { text, level },
];
const t = (markdown: string): [BlockType, Record<string, unknown>] => [
  "text",
  { markdown },
];
const table = (
  code: string,
  title: string,
  maxRows = 15,
): [BlockType, Record<string, unknown>] => [
  "table",
  { code, title, symbol: "", field: "", maxRows },
];

export const TEMPLATES: readonly ReportTemplate[] = [
  {
    id: "corporate",
    name: "Corporate",
    description:
      "Equity overview: live price, company profile, financials, DCF and relative value.",
    layout: [
      h("Company overview", 1),
      ["market", { symbol: "", label: "Last price" }],
      t(
        "Set the symbol in the properties panel. Every figure below comes from its own source and carries an as-of time.",
      ),
      h("Profile"),
      table("DES", "Company profile"),
      h("Financials"),
      table("FA", "Financial statements"),
      h("Valuation"),
      table("DCF", "Discounted cash flow"),
      table("RV", "Relative value"),
    ],
  },
  {
    id: "crypto",
    name: "Crypto",
    description:
      "Digital assets: live price, on-chain activity, whale flows and market sentiment.",
    layout: [
      h("Digital asset brief", 1),
      ["market", { symbol: "", label: "Spot price" }],
      h("On-chain"),
      table("ONCH", "On-chain activity"),
      h("Flows"),
      table("WHAL", "Large holder transfers"),
      h("Sentiment"),
      table("MSENT", "Market sentiment"),
    ],
  },
  {
    id: "fixed-income",
    name: "Fixed income",
    description: "Bonds and rates: yield analysis, the yield curve and credit spreads.",
    layout: [
      h("Fixed income note", 1),
      h("Bond analysis"),
      table("YAS", "Yield and spread analysis"),
      h("Curve"),
      table("CRVF", "Curve fit"),
      h("Credit"),
      table("CRPR", "Credit pricing"),
    ],
  },
  {
    id: "quant-risk",
    name: "Quant and risk",
    description:
      "Portfolio review: performance, correlations, option Greeks and factor exposures.",
    layout: [
      h("Portfolio risk review", 1),
      t(
        "Read each table with its methodology. Risk figures are computed on the history the provider returned.",
      ),
      h("Performance and exposure"),
      table("PORT", "Portfolio performance"),
      h("Correlation"),
      table("CORR", "Correlation matrix"),
      h("Option risk"),
      table("GREEKS", "Option Greeks"),
      h("Factors"),
      table("PFA", "Factor attribution"),
    ],
  },
  {
    id: "macro",
    name: "Macro",
    description: "Economy note: indicators, the economic calendar, rates and regulation.",
    layout: [
      h("Macro note", 1),
      h("Indicators"),
      table("ECO", "Economic indicators"),
      table("ECST", "Economic statistics"),
      h("Rates and policy"),
      table("BTMM", "Rates monitor"),
      table("REGM", "Regulatory monitor"),
    ],
  },
  {
    id: "general",
    name: "General",
    description: "Blank layout with a title, text, a callout and a list. No data bindings.",
    layout: [
      h("Report title", 1),
      t("Write the summary here. Use **bold** for key terms."),
      ["callout", { tone: "info", text: "Key point for the reader." }],
      h("Findings"),
      ["list", { ordered: false, items: ["Finding one", "Finding two"] }],
    ],
  },
];

export function findTemplate(id: string): ReportTemplate | undefined {
  return TEMPLATES.find((t) => t.id === id);
}

/** Builds the template's blocks with fresh ids. Each call returns a separate document. */
export function buildFromTemplate(
  template: ReportTemplate,
  theme: ThemeId = "paper",
  nextId: IdFactory = sequentialIds(),
): ReportDocument {
  const blocks: Block[] = template.layout.map(([type, overrides]) => {
    const base = makeBlock(type, nextId);
    return { ...base, ...(overrides ?? {}) } as Block;
  });
  return createDocument(template.name + " report", theme, blocks);
}

/** The function codes a template reads, shown in the gallery before the template is applied. */
export function templateCodes(template: ReportTemplate): string[] {
  return boundCodes(buildFromTemplate(template, "paper", sequentialIds("t")));
}
