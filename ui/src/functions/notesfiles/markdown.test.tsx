import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Markdown, parseMarkdownBlocks, renderInline } from "./markdown";

describe("parseMarkdownBlocks", () => {
  it("parses headings, lists, quotes, rules and paragraphs", () => {
    const blocks = parseMarkdownBlocks(
      [
        "# Title",
        "",
        "Intro line",
        "continues here",
        "",
        "- one",
        "- two",
        "",
        "1. first",
        "",
        "> quoted",
        "",
        "---",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "Title" },
      { type: "paragraph", text: "Intro line continues here" },
      { type: "ul", items: ["one", "two"] },
      { type: "ol", items: ["first"] },
      { type: "quote", text: "quoted" },
      { type: "hr" },
    ]);
  });

  it("keeps fenced code verbatim, including markup-looking text", () => {
    const blocks = parseMarkdownBlocks("```\n# not a heading\n**not bold**\n```");
    expect(blocks).toEqual([{ type: "code", text: "# not a heading\n**not bold**" }]);
  });

  it("does not treat a hash without a space as a heading", () => {
    expect(parseMarkdownBlocks("#hashtag")).toEqual([
      { type: "paragraph", text: "#hashtag" },
    ]);
  });
});

describe("renderInline", () => {
  it("renders code, bold and italic spans as elements", () => {
    const { container } = render(<p>{renderInline("a `x` **b** *c*")}</p>);
    expect(container.querySelector("code")?.textContent).toBe("x");
    expect(container.querySelector("strong")?.textContent).toBe("b");
    expect(container.querySelector("em")?.textContent).toBe("c");
  });

  it("turns $TICKER into a button that reports the upper-cased symbol", () => {
    const onTicker = vi.fn();
    render(<p>{renderInline("Buy $aapl today", { onTicker })}</p>);
    fireEvent.click(screen.getByRole("button", { name: "Open AAPL" }));
    expect(onTicker).toHaveBeenCalledWith("AAPL");
  });

  it("renders tickers as static chips when no handler is given", () => {
    const { container } = render(<p>{renderInline("Hold $MSFT")}</p>);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector(".nf-md__ticker--static")?.textContent).toBe("$MSFT");
  });

  it("links only http and https targets", () => {
    const { container } = render(
      <p>{renderInline("[ok](https://example.com/a) and [bad](javascript:alert(1))")}</p>,
    );
    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/a");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.textContent).toContain("[bad](javascript:alert(1))");
  });
});

describe("Markdown", () => {
  it("never injects markup from note text", () => {
    const { container } = render(
      <Markdown
        source={'<script>window.__x = 1</script> <img src=x onerror="alert(1)">'}
      />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>");
  });

  it("wires ticker chips inside rendered lists", () => {
    const onTicker = vi.fn();
    render(<Markdown source={"- watch $NVDA"} onTicker={onTicker} />);
    fireEvent.click(screen.getByRole("button", { name: "Open NVDA" }));
    expect(onTicker).toHaveBeenCalledWith("NVDA");
  });
});

describe("ticker chips in notes", () => {
  it("reports each chip click once with the symbol, so the note can open its actions", () => {
    const onTicker = vi.fn();
    render(<Markdown source={"Watch $aapl and $msft"} onTicker={onTicker} />);
    fireEvent.click(screen.getByRole("button", { name: "Open AAPL" }));
    expect(onTicker).toHaveBeenCalledTimes(1);
    expect(onTicker).toHaveBeenLastCalledWith("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Open MSFT" }));
    expect(onTicker).toHaveBeenLastCalledWith("MSFT");
  });
});
