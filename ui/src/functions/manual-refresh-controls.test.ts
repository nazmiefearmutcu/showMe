import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return file.endsWith(".tsx") && !file.includes(".test.") ? [file] : [];
  });
}

describe("automatic data updates", () => {
  it("has no manual refresh controls in any application pane", () => {
    const controls: string[] = [];
    for (const file of sourceFiles(sourceRoot)) {
      const source = readFileSync(file, "utf8");
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node) => {
        if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
          const opening = ts.isJsxElement(node) ? node.openingElement : node;
          const tag = opening.tagName.getText(parsed);
          const labels = opening.attributes.properties.filter((attribute) =>
            ts.isJsxAttribute(attribute) && ["title", "aria-label"].includes(attribute.name.getText(parsed)),
          ).map((attribute) => attribute.getText(parsed)).join(" ");
          const body = labels + (ts.isJsxElement(node) ? node.children.map((child) => child.getText(parsed)).join(" ") : "");
          if (tag === "RefreshButton" || (tag === "button" && /\brefresh(?:ing)?\b/i.test(body))) {
            const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
            controls.push(`${relative(sourceRoot, file)}:${line}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(parsed);
    }
    expect(controls).toEqual([]);
  });
});
