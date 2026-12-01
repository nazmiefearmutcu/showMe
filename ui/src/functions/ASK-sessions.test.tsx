/**
 * ASK conversation sidebar: list, search, new, inline rename (F2 request and the
 * Rename button), two-step delete, export, and the honest error / empty states.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASKSessionsSidebar, type ASKSessionsSidebarProps } from "./ASK-sessions";

const sessions = [
  {
    id: "s1",
    title: "Apple week",
    created_at: "2026-11-27T09:00:00Z",
    updated_at: "2026-11-28T09:00:00Z",
    message_count: 4,
  },
  {
    id: "s2",
    title: "Crypto scan",
    created_at: "2026-11-20T09:00:00Z",
    updated_at: "2026-11-20T09:00:00Z",
    message_count: 2,
  },
];

function setup(overrides: Partial<ASKSessionsSidebarProps> = {}) {
  const props: ASKSessionsSidebarProps = {
    sessions,
    loading: false,
    error: null,
    query: "",
    activeId: null,
    renameRequest: null,
    onQueryChange: vi.fn(),
    onSelect: vi.fn(),
    onNew: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onExport: vi.fn(),
    ...overrides,
  };
  const utils = render(<ASKSessionsSidebar {...props} />);
  return { ...utils, props };
}

afterEach(() => cleanup());

describe("ASKSessionsSidebar", () => {
  it("lists saved conversations with message counts and marks the active one", () => {
    setup({ activeId: "s2" });
    expect(screen.getByRole("button", { name: /apple week/i })).not.toHaveAttribute(
      "aria-current",
    );
    expect(screen.getByRole("button", { name: /crypto scan/i })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(screen.getByText(/4 msg/)).toBeInTheDocument();
  });

  it("selects a conversation and starts a new one", () => {
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { name: /apple week/i }));
    expect(props.onSelect).toHaveBeenCalledWith("s1");
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(props.onNew).toHaveBeenCalled();
  });

  it("forwards the search text to the pane", () => {
    const { props } = setup();
    fireEvent.change(screen.getByRole("searchbox", { name: /search conversations/i }), {
      target: { value: "apple" },
    });
    expect(props.onQueryChange).toHaveBeenCalledWith("apple");
  });

  it("shows a no-match message when a search has no results", () => {
    setup({ sessions: [], query: "zzz" });
    expect(screen.getByText(/no conversation matches this search/i)).toBeInTheDocument();
  });

  it("shows an honest empty state with no saved conversations", () => {
    setup({ sessions: [] });
    expect(screen.getByText(/no saved conversations yet/i)).toBeInTheDocument();
  });

  it("names the failing store instead of showing an empty list", () => {
    setup({ sessions: [], error: "HTTP 503" });
    expect(screen.getByTestId("ask-sessions-error")).toHaveTextContent(
      /store unavailable: HTTP 503/i,
    );
    expect(screen.queryByText(/no saved conversations yet/i)).toBeNull();
  });

  it("deletes only after an inline confirmation", () => {
    const { props } = setup({ activeId: "s1" });
    fireEvent.click(screen.getByRole("button", { name: "Delete conversation" }));
    expect(props.onDelete).not.toHaveBeenCalled();
    expect(screen.getByText(/delete this conversation\?/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith("s1");
  });

  it("keeps the conversation when the delete confirmation is declined", () => {
    const { props } = setup({ activeId: "s1" });
    fireEvent.click(screen.getByRole("button", { name: "Delete conversation" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(props.onDelete).not.toHaveBeenCalled();
  });

  it("exports the active conversation", () => {
    const { props } = setup({ activeId: "s1" });
    fireEvent.click(
      screen.getByRole("button", { name: "Export conversation as Markdown" }),
    );
    expect(props.onExport).toHaveBeenCalledWith("s1");
  });

  it("renames in place from the Rename button and commits on Enter", () => {
    const { props } = setup({ activeId: "s1" });
    fireEvent.click(screen.getByRole("button", { name: "Rename conversation" }));
    const input = screen.getByRole("textbox", {
      name: /rename conversation/i,
    }) as HTMLInputElement;
    expect(input.value).toBe("Apple week");
    fireEvent.change(input, { target: { value: "  Apple Q4  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onRename).toHaveBeenCalledWith("s1", "Apple Q4");
  });

  it("cancels a rename on Escape without saving", () => {
    const { props } = setup({ activeId: "s1" });
    fireEvent.click(screen.getByRole("button", { name: "Rename conversation" }));
    const input = screen.getByRole("textbox", { name: /rename conversation/i });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(props.onRename).not.toHaveBeenCalled();
  });

  it("opens the rename editor when the pane raises a rename request (F2)", () => {
    const { rerender, props } = setup({ activeId: "s2" });
    rerender(
      <ASKSessionsSidebar
        {...props}
        activeId="s2"
        renameRequest={{ id: "s2", nonce: 1 }}
      />,
    );
    const input = screen.getByRole("textbox", {
      name: /rename conversation/i,
    }) as HTMLInputElement;
    expect(input.value).toBe("Crypto scan");
  });

  it("Escape discards an edited title and saves nothing", () => {
    const onRename = vi.fn();
    setup({ activeId: "s1", onRename });
    fireEvent.click(screen.getByRole("button", { name: "Rename conversation" }));
    const input = screen.getByRole("textbox", { name: /rename conversation/i });
    fireEvent.change(input, { target: { value: "Changed title" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: /rename conversation/i })).toBeNull();
  });

  it("Enter saves the title exactly once", () => {
    const onRename = vi.fn();
    setup({ activeId: "s1", onRename });
    fireEvent.click(screen.getByRole("button", { name: "Rename conversation" }));
    const input = screen.getByRole("textbox", { name: /rename conversation/i });
    fireEvent.change(input, { target: { value: "  Renamed  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith("s1", "Renamed");
  });
});
