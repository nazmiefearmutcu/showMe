import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PropsEditor } from "./PropsEditor";
import { makeBlock, sequentialIds, type Block } from "./model";

function editor(block: Block) {
  const onChange = vi.fn();
  const view = render(<PropsEditor block={block} onChange={onChange} />);
  return { onChange, ...view };
}

function blockOf(
  type: Parameters<typeof makeBlock>[0],
  extra: Record<string, unknown> = {},
): Block {
  return { ...makeBlock(type, sequentialIds("p")), ...extra } as Block;
}

describe("properties panel commits edits with coalesce keys", () => {
  afterEach(() => cleanup());

  it("commits a single-line field as the author types, under a per-field key", () => {
    const block = blockOf("stat", { label: "Target", value: "", unit: "" });
    const { onChange } = editor(block);
    fireEvent.change(screen.getByDisplayValue("Target"), {
      target: { value: "Fair value" },
    });
    expect(onChange).toHaveBeenCalledWith({ label: "Fair value" }, `${block.id}:label`);
  });

  it("uppercases a function code and a symbol as they are typed", () => {
    const block = blockOf("table", {
      code: "",
      symbol: "",
      title: "T",
      maxRows: 25,
      field: "",
    });
    const { onChange } = editor(block);
    const inputs = screen.getAllByRole("textbox");
    const codeInput = inputs.find(
      (i) => (i as HTMLInputElement).value === "",
    ) as HTMLInputElement;
    fireEvent.change(codeInput, { target: { value: "des" } });
    expect(onChange).toHaveBeenCalledWith({ code: "DES" }, `${block.id}:code`);
  });

  it("commits a multi-line field as the author types, without dropping a newline", () => {
    const block = blockOf("text", { markdown: "one" });
    const { onChange } = editor(block);
    fireEvent.change(screen.getByDisplayValue("one"), { target: { value: "one\n" } });
    expect(onChange).toHaveBeenCalledWith({ markdown: "one\n" }, `${block.id}:markdown`);
  });

  it("holds list items locally and applies them only when the field loses focus", () => {
    const block = blockOf("list", { ordered: false, items: ["a", "b"] });
    const { onChange } = editor(block);
    const area = document.querySelector("textarea") as HTMLTextAreaElement;
    expect(area.value).toBe("a\nb");
    fireEvent.change(area, { target: { value: "a\nb\n" } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(area);
    expect(onChange).toHaveBeenCalledWith(
      { items: ["a", "b", ""] },
      `${block.id}:items:blur`,
    );
  });

  it("changes a callout tone from a select", () => {
    const block = blockOf("callout", { tone: "info", text: "x" });
    const { onChange } = editor(block);
    fireEvent.change(screen.getByDisplayValue("info"), { target: { value: "negative" } });
    expect(onChange).toHaveBeenCalledWith({ tone: "negative" }, `${block.id}:tone`);
  });

  it("switches a fundamental block between FA filings ratios and DES key statistics", () => {
    const block = blockOf("fundamental", { symbol: "AAPL", field: "pb", label: "P/B" });
    const { onChange } = editor(block);
    fireEvent.change(screen.getByDisplayValue("FA filings ratios"), {
      target: { value: "DES" },
    });
    expect(onChange).toHaveBeenCalledWith({ source: "DES" }, `${block.id}:source`);
  });

  it("changes a heading level as a number", () => {
    const block = blockOf("heading", { level: 2, text: "H" });
    const { onChange } = editor(block);
    fireEvent.change(screen.getByDisplayValue("Level 2"), { target: { value: "3" } });
    expect(onChange).toHaveBeenCalledWith({ level: 3 }, `${block.id}:level`);
  });

  it("says a divider has no settings", () => {
    editor(blockOf("divider"));
    expect(screen.getByText("This block has no settings.")).toBeTruthy();
  });

  it("holds the contents title for editing", () => {
    const block = blockOf("toc", { title: "Contents" });
    const { onChange } = editor(block);
    fireEvent.change(screen.getByDisplayValue("Contents"), { target: { value: "Index" } });
    expect(onChange).toHaveBeenCalledWith({ title: "Index" }, `${block.id}:title`);
  });
});
