import { describe, expect, it } from "vitest";
import { buildReportHtml, cssString, printPageCss, type SnapshotMap } from "./exportHtml";
import {
  createDocument,
  insertBlock,
  makeBlock,
  sequentialIds,
  setTheme,
  type Block,
  type ReportDocument,
} from "./model";
import { printTheme, THEMES } from "./themes";

function docWith(blocks: Block[], title = "Quarterly note"): ReportDocument {
  let doc = createDocument(title);
  for (const b of blocks) doc = insertBlock(doc, b);
  return doc;
}

const next = sequentialIds("e");
const GEN = "2026-11-29T10:00:00.000Z";

describe("self-contained HTML export", () => {
  it("is one document with inline CSS and no external request", () => {
    const html = buildReportHtml(docWith([makeBlock("heading", next)]), {
      generatedAt: GEN,
    });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<link[^>]+href=/);
    expect(html).not.toMatch(/<script/);
    expect(html).not.toMatch(/src="https?:/);
  });

  it("escapes the title and every text block", () => {
    const html = buildReportHtml(
      docWith([{ ...makeBlock("heading", next), text: "<b>x</b>" } as Block], "A & <B>"),
      { generatedAt: GEN },
    );
    expect(html).toContain("<title>A &amp; &lt;B&gt;</title>");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
  });

  it("states that an unbound data block has no source", () => {
    const html = buildReportHtml(docWith([makeBlock("table", next)]), { generatedAt: GEN });
    expect(html).toContain("No data captured for this block.");
  });

  it("writes each captured table with its source and as-of", () => {
    const table = {
      ...makeBlock("table", next),
      code: "DES",
      symbol: "AAPL",
      title: "Profile",
    } as Block;
    const snapshots: SnapshotMap = {
      [table.id]: {
        source: "DES · AAPL",
        asOf: "2026-11-29T09:30:00Z",
        status: "ok",
        rows: [{ name: "Apple", employees: 150000, listed: true }],
      },
    };
    const html = buildReportHtml(docWith([table]), { generatedAt: GEN, snapshots });
    expect(html).toContain("<th>name</th>");
    expect(html).toContain('<td class="num">150000</td>');
    expect(html).toContain("Source: DES · AAPL · As of 2026-11-29T09:30:00Z");
    expect(html).toContain("Sources: DES · AAPL (as of 2026-11-29T09:30:00Z)");
  });

  it("says why a block that failed or was empty shows no numbers", () => {
    const chart = {
      ...makeBlock("chart", next),
      code: "HP",
      symbol: "MSFT",
      title: "Price",
    } as Block;
    const snapshots: SnapshotMap = {
      [chart.id]: {
        source: "HP · MSFT",
        asOf: null,
        status: "error",
        reason: "Provider unavailable.",
      },
    };
    const html = buildReportHtml(docWith([chart]), { generatedAt: GEN, snapshots });
    expect(html).toContain("The source did not answer.");
    expect(html).toContain("Provider unavailable.");
    expect(html).not.toContain("<table>");
    expect(html).toContain("As of not reported");
  });

  it("exports a chart as its data table, with the last points when there are many", () => {
    const chart = {
      ...makeBlock("chart", next),
      code: "HP",
      symbol: "MSFT",
      title: "Price",
    } as Block;
    const points = Array.from({ length: 600 }, (_, i) => ({
      t: Date.UTC(2026, 0, 1) + i * 86_400_000,
      v: i === 5 ? null : i,
    }));
    const html = buildReportHtml(docWith([chart]), {
      generatedAt: GEN,
      snapshots: { [chart.id]: { source: "HP · MSFT", asOf: GEN, status: "ok", points } },
    });
    expect(html).toContain("Last 500 of 600 points.");
    expect(html).toContain('<td class="num">599</td>');
    expect(html).not.toContain("<td>2026-01-01</td>");
  });

  it("writes a market block's value and pairs", () => {
    const market = {
      ...makeBlock("market", next),
      symbol: "BTCUSDT",
      label: "Bitcoin",
    } as Block;
    const html = buildReportHtml(docWith([market]), {
      generatedAt: GEN,
      snapshots: {
        [market.id]: {
          source: "QUOTE · binance · BTCUSDT",
          asOf: GEN,
          status: "ok",
          value: "64,210",
          pairs: [["Change", "+1.20%"]],
        },
      },
    });
    expect(html).toContain("Bitcoin");
    expect(html).toContain("64,210");
    expect(html).toContain("<span>Change</span><b>+1.20%</b>");
  });

  it("labels a typed stat as entered rather than sourced", () => {
    const stat = {
      ...makeBlock("stat", next),
      label: "Target",
      value: "180",
      unit: "USD",
    } as Block;
    const html = buildReportHtml(docWith([stat]), { generatedAt: GEN });
    expect(html).toContain("Entered by the author, not from a data source.");
    expect(html).toContain('180 <span class="unit">USD</span>');
  });

  it("renders markdown text with escaped content", () => {
    const text = {
      ...makeBlock("text", next),
      markdown: "**Bold** <i>not italic</i>",
    } as Block;
    const html = buildReportHtml(docWith([text]), { generatedAt: GEN });
    expect(html).toContain("<strong>Bold</strong>");
    expect(html).toContain("&lt;i&gt;not italic&lt;/i&gt;");
  });

  it("drops an image whose source was refused", () => {
    const refused = { ...makeBlock("image", next), src: "", alt: "gone" } as Block;
    expect(buildReportHtml(docWith([refused]), { generatedAt: GEN })).not.toContain("<img");
  });

  it("never writes a remote https address into an image source", () => {
    const remote = {
      ...makeBlock("image", next),
      src: "https://example.com/a.png",
      alt: "Chart",
    } as Block;
    const html = buildReportHtml(docWith([remote]), { generatedAt: GEN });
    expect(html).not.toMatch(/src="https?:/i);
    expect(html).not.toContain("<img");
    expect(html).toContain("This image is not in the file.");
    expect(html).toContain("<figcaption>Chart</figcaption>");
  });

  it("embeds a remote image only through its data URL", () => {
    const PNG_DATA = "data:image/png;base64,iVBORw0KGgo=";
    const remote = {
      ...makeBlock("image", next),
      src: "https://example.com/a.png",
      alt: "Chart",
    } as Block;
    const html = buildReportHtml(docWith([remote]), {
      generatedAt: GEN,
      embeddedImages: { "https://example.com/a.png": PNG_DATA },
    });
    expect(html).toContain(`<img src="${PNG_DATA}" alt="Chart">`);
    expect(html).not.toMatch(/src="https?:/i);
  });

  it("refuses an embedded copy that is not a raster data URL", () => {
    const remote = {
      ...makeBlock("image", next),
      src: "https://example.com/a.svg",
      alt: "",
    } as Block;
    const html = buildReportHtml(docWith([remote]), {
      generatedAt: GEN,
      embeddedImages: { "https://example.com/a.svg": "data:image/svg+xml;base64,PHN2Zz4=" },
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("svg+xml");
  });

  it("writes no http(s) image source for a report that mixes sources", () => {
    const PNG_DATA = "data:image/png;base64,iVBORw0KGgo=";
    const blocks = [
      { ...makeBlock("image", next), src: "https://a.example/1.png", alt: "one" } as Block,
      { ...makeBlock("image", next), src: "https://b.example/2.png", alt: "two" } as Block,
      { ...makeBlock("image", next), src: PNG_DATA, alt: "inline" } as Block,
    ];
    const html = buildReportHtml(docWith(blocks), {
      generatedAt: GEN,
      embeddedImages: { "https://a.example/1.png": PNG_DATA },
    });
    expect(html).not.toMatch(/src\s*=\s*["']?https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/@import/);
    expect((html.match(/<img /g) ?? []).length).toBe(2);
  });

  it("uses the document's theme colours", () => {
    const doc = setTheme(docWith([]), "terminal");
    const html = buildReportHtml(doc, { generatedAt: GEN });
    expect(html).toContain(`--page:${THEMES.terminal.page}`);
    expect(html).toContain(`--accent:${THEMES.terminal.accent}`);
  });

  it("forces the paper theme and adds page rules for print", () => {
    const doc = setTheme(docWith([]), "slate");
    const html = buildReportHtml(doc, { generatedAt: GEN, print: true });
    expect(html).toContain(`--page:${printTheme().page}`);
    expect(html).toContain("@page");
    expect(html).toContain("counter(page)");
    expect(html).toContain("counter(pages)");
    expect(buildReportHtml(doc, { generatedAt: GEN })).not.toContain("@page");
  });

  it("writes the running header title for print from the report title", () => {
    const css = printPageCss('Q "3"\\ note', GEN);
    expect(css).toContain('@top-left { content: "Q \\"3\\"\\\\ note"');
    expect(css).toContain(`Generated ${GEN}`);
  });

  it("escapes a CSS string so a title cannot close the rule", () => {
    expect(cssString('a"b')).toBe('"a\\"b"');
    expect(cssString("line\nbreak")).toBe('"line break"');
    expect(cssString("back\\slash")).toBe('"back\\\\slash"');
  });

  it("says that no live data was captured when the report has none", () => {
    const html = buildReportHtml(docWith([]), { generatedAt: GEN });
    expect(html).toContain("No live data was captured for this report.");
  });
});

describe("contents block in the export", () => {
  it("lists the report headings with escaped text", () => {
    const heading = { ...makeBlock("heading", next), level: 1, text: "A & <B>" } as Block;
    const toc = makeBlock("toc", next);
    const html = buildReportHtml(docWith([heading, toc]), { generatedAt: GEN });
    expect(html).toContain(
      '<nav class="toc"><h3>Contents</h3><ol><li class="lvl-1">A &amp; &lt;B&gt;</li></ol></nav>',
    );
  });

  it("says when the report has no headings to list", () => {
    const html = buildReportHtml(docWith([makeBlock("toc", next)]), { generatedAt: GEN });
    expect(html).toContain("No headings in this report.");
  });
});

describe("review: user text can never leave its CSS or HTML context", () => {
  it("escapes angle brackets in a CSS string so a title cannot close the style element", () => {
    const css = cssString('</style><img src=x onerror="alert(1)">');
    expect(css).not.toContain("<");
    expect(css).not.toContain(">");
    expect(css.startsWith('"')).toBe(true);
    expect(css.endsWith('"')).toBe(true);
  });

  it("keeps the print title intact and free of raw markup in the built document", () => {
    const evil = "</style><script>window.x=1</script>";
    const html = buildReportHtml(docWith([makeBlock("divider", sequentialIds("z"))], evil), {
      generatedAt: GEN,
      print: true,
    });
    expect(html).not.toContain("</style><script>");
    expect(html).not.toContain("<script");
    const css = printPageCss(evil, GEN);
    expect(css).not.toContain("</style>");
    expect(css).not.toContain("<script");
  });

  it("drops the snapshot of a deleted block from the sources footer", () => {
    const next = sequentialIds("s");
    const kept = makeBlock("heading", next);
    const snapshots: SnapshotMap = {
      [kept.id]: { source: "QUOTE · live", asOf: null, status: "ok" },
      gone: { source: "DCF · OLD", asOf: "2026-01-01T00:00:00Z", status: "ok" },
    };
    const html = buildReportHtml(docWith([kept]), { generatedAt: GEN, snapshots });
    expect(html).toContain("QUOTE · live");
    expect(html).not.toContain("DCF · OLD");
  });
});

describe("chart images and freshness in the export", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgo=";
  const chartBlock = {
    ...makeBlock("chart", next),
    code: "HP",
    symbol: "MSFT",
    title: "Price",
  } as Block;
  const points = [
    { t: Date.UTC(2026, 0, 1), v: 1 },
    { t: Date.UTC(2026, 0, 2), v: 2 },
  ];
  const snapshot = (asOf: string) => ({
    [chartBlock.id]: { source: "HP · MSFT", asOf, status: "ok" as const, points },
  });

  it("embeds a chart PNG beside its data table", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
      chartImages: { [chartBlock.id]: PNG },
    });
    expect(html).toContain(`<figure class="chart-image"><img src="${PNG}" alt="Price">`);
    expect(html.indexOf('<figure class="chart-image">')).toBeLessThan(html.indexOf("<table>"));
    expect(html).toContain("<table>");
  });

  it("says why a chart has no picture, beside its data table", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
      chartSkipped: { [chartBlock.id]: "unreadable" },
    });
    expect(html).not.toContain('<figure class="chart-image">');
    expect(html).toContain("The chart picture could not be read from the page");
    expect(html).toContain("<table>");
  });

  it("does not print a picture note when the picture is present", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
      chartImages: { [chartBlock.id]: PNG },
      chartSkipped: { [chartBlock.id]: "too-large" },
    });
    expect(html).toContain('<figure class="chart-image">');
    expect(html).not.toContain("larger than the export limit");
  });

  it("keeps the data table alone when no chart image was captured", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
    });
    expect(html).not.toContain('<figure class="chart-image">');
    expect(html).not.toContain("data:image");
    expect(html).toContain("<table>");
  });

  it("says in the export why a chart has no picture, instead of dropping it silently", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
      chartSkipped: { [chartBlock.id]: "too-large" },
    });
    expect(html).toContain('<p class="chart-note">');
    expect(html).toContain("larger than the export limit");
    expect(html).toContain("<table>");
  });

  it("shows no note on a chart that does have a picture", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
      chartImages: { [chartBlock.id]: PNG },
      chartSkipped: {},
    });
    expect(html).not.toContain(`<p class="chart-note">`);
  });

  it("notes a chart that was never drawn when no capture reason is given", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
    });
    expect(html).toContain("has not been drawn");
  });

  it("refuses to embed anything that is not a PNG data URL", () => {
    const refused = [
      "data:image/svg+xml;base64,PHN2Zz4=",
      "https://example.com/chart.png",
      'data:image/png;base64,"><script>x</script>',
    ];
    for (const bad of refused) {
      const html = buildReportHtml(docWith([chartBlock]), {
        generatedAt: GEN,
        snapshots: snapshot(GEN),
        chartImages: { [chartBlock.id]: bad },
      });
      expect(html).not.toContain('<figure class="chart-image">');
      expect(html).not.toContain("<script>x");
    }
  });

  it("marks a value that was already older than the window when it was exported", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot("2026-11-29T08:00:00.000Z"),
    });
    expect(html).toContain("STALE: older than the freshness window when exported");
  });

  it("does not mark a value stamped at the export time", () => {
    const html = buildReportHtml(docWith([chartBlock]), {
      generatedAt: GEN,
      snapshots: snapshot(GEN),
    });
    expect(html).not.toContain("STALE");
  });
});
