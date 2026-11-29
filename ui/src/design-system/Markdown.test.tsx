import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Markdown } from "./Markdown";

describe("Markdown", () => {
  it("renders bold, italic and code as elements", () => {
    const { container } = render(<Markdown source="Price **up** and *slightly* `x`" />);
    expect(container.querySelector("strong")?.textContent).toBe("up");
    expect(container.querySelector("em")?.textContent).toBe("slightly");
    expect(container.querySelector("code")?.textContent).toBe("x");
  });

  it("renders lists and headings", () => {
    const { container } = render(<Markdown source={"## Risks\n\n- rates\n- oil"} />);
    expect(container.querySelector("h4")?.textContent).toBe("Risks");
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
  });

  it("never injects raw HTML or script from the source", () => {
    const { container } = render(
      <Markdown source={'<script>alert(1)</script> <img src=x onerror="alert(2)">'} />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("markdown").textContent).toContain(
      "<script>alert(1)</script>",
    );
  });

  it("opens only http(s) links, in a new tab with noopener", () => {
    const { container } = render(
      <Markdown source="[site](https://example.com) and [bad](javascript:void(0))" />,
    );
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(screen.getByTestId("markdown").textContent).toContain("bad");
  });
});
