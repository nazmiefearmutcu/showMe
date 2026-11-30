import { describe, expect, it } from "vitest";
import { leaf, split, type LeafNode, type SplitNode } from "@/lib/workspace";
import {
  TICKER_TARGETS,
  collectLeaves,
  countGroupFollowers,
  findNoteLeafId,
  pickLinkGroup,
  resolveNoteLeafId,
} from "./ticker-links";

function withGroup(node: LeafNode, group: string): LeafNode {
  return { ...node, linkGroup: group };
}

describe("ticker chip targets", () => {
  it("offers Description plus the other specified panes", () => {
    const codes = TICKER_TARGETS.map((t) => t.code);
    expect(codes).toEqual(["DES", "FA", "AIM", "NI", "WATCH", "BMTX"]);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe("collectLeaves", () => {
  it("walks nested splits in layout order", () => {
    const a = leaf("WATCH");
    const b = leaf("NOTE");
    const c = leaf("DES");
    const tree: SplitNode = split("h", [a, split("v", [b, c])]);
    expect(collectLeaves(tree).map((l) => l.code)).toEqual(["WATCH", "NOTE", "DES"]);
  });
});

describe("findNoteLeafId", () => {
  it("prefers the focused NOTE pane", () => {
    const n1 = leaf("NOTE");
    const n2 = leaf("NOTE");
    const tree = split("h", [n1, n2]);
    expect(findNoteLeafId(tree, n2.id)).toBe(n2.id);
  });

  it("falls back to the first NOTE pane, and is null when none is open", () => {
    const note = leaf("NOTE");
    const tree = split("h", [leaf("WATCH"), note]);
    expect(findNoteLeafId(tree, null)).toBe(note.id);
    expect(findNoteLeafId(split("h", [leaf("WATCH"), leaf("DES")]), null)).toBeNull();
  });
});

describe("pickLinkGroup and followers", () => {
  it("keeps a note's own group", () => {
    const note = withGroup(leaf("NOTE"), "C");
    const tree = split("h", [note, withGroup(leaf("WATCH"), "A")]);
    expect(pickLinkGroup(tree, note.id)).toBe("C");
  });

  it("joins the group the other panes already use", () => {
    const note = leaf("NOTE");
    const tree = split("h", [note, withGroup(leaf("DES"), "B")]);
    expect(pickLinkGroup(tree, note.id)).toBe("B");
    expect(countGroupFollowers(tree, note.id, "B")).toBe(1);
  });

  it("uses group A when no pane is linked yet, and counts zero followers", () => {
    const note = leaf("NOTE");
    const tree = split("h", [note, leaf("DES")]);
    expect(pickLinkGroup(tree, note.id)).toBe("A");
    expect(countGroupFollowers(tree, note.id, "A")).toBe(0);
  });
});

describe("resolveNoteLeafId", () => {
  it("uses the pane that rendered the chip, even when another NOTE pane has focus", () => {
    const n1 = leaf("NOTE");
    const n2 = leaf("NOTE");
    const tree = split("h", [n1, n2]);
    expect(resolveNoteLeafId(tree, n1.id, n2.id)).toBe(n1.id);
    expect(resolveNoteLeafId(tree, n2.id, n1.id)).toBe(n2.id);
  });

  it("ignores an own leaf that is not a NOTE pane and falls back to the focus rule", () => {
    const watch = leaf("WATCH");
    const note = leaf("NOTE");
    const tree = split("h", [watch, note]);
    expect(resolveNoteLeafId(tree, watch.id, null)).toBe(note.id);
  });

  it("falls back when the own leaf id is missing from the tree", () => {
    const note = leaf("NOTE");
    expect(resolveNoteLeafId(note, "gone", null)).toBe(note.id);
  });

  it("returns null when no NOTE pane is open", () => {
    const tree = split("h", [leaf("WATCH"), leaf("DES")]);
    expect(resolveNoteLeafId(tree, null, null)).toBeNull();
  });
});
