import { renderHook, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectTextDirection,
  directionFor,
  directionStorageKey,
  readDirectionMode,
  useTextDirection,
} from "./direction";

describe("detectTextDirection", () => {
  it("marks Arabic, Hebrew, Persian and Urdu headlines right-to-left", () => {
    expect(detectTextDirection("مرحبا بالعالم")).toBe("rtl");
    expect(detectTextDirection("שלום לכולם")).toBe("rtl");
    expect(detectTextDirection("سلام دنیا")).toBe("rtl");
    expect(detectTextDirection("پاکستان کی معیشت")).toBe("rtl");
  });

  it("keeps Latin headlines left-to-right, including with digits and tickers", () => {
    expect(detectTextDirection("Fed holds rates at 5.25%")).toBe("ltr");
    expect(detectTextDirection("NVDA beats estimates")).toBe("ltr");
  });

  it("follows the majority of letters in mixed text", () => {
    expect(detectTextDirection("NVDA מניות עולות")).toBe("rtl");
    expect(detectTextDirection("Oil rises ש")).toBe("ltr");
  });

  it("treats empty text and digit-only text as left-to-right", () => {
    expect(detectTextDirection("")).toBe("ltr");
    expect(detectTextDirection(null)).toBe("ltr");
    expect(detectTextDirection("12345 %")).toBe("ltr");
  });
});

describe("directionFor", () => {
  it("forces the pane mode when it is ltr or rtl", () => {
    expect(directionFor("ltr", "مرحبا")).toBe("ltr");
    expect(directionFor("rtl", "Fed holds")).toBe("rtl");
  });

  it("detects per string in auto mode", () => {
    expect(directionFor("auto", "مرحبا")).toBe("rtl");
    expect(directionFor("auto", "Fed holds")).toBe("ltr");
  });
});

describe("persisted direction override", () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keys the choice per pane code", () => {
    expect(directionStorageKey("ni")).toBe("aw.dir.NI");
  });

  it("reads a stored choice and falls back to auto for anything else", () => {
    store.set("aw.dir.NI", "rtl");
    expect(readDirectionMode("NI")).toBe("rtl");
    store.set("aw.dir.NI", "sideways");
    expect(readDirectionMode("NI")).toBe("auto");
    expect(readDirectionMode("TOP")).toBe("auto");
  });

  it("persists a change made through the hook", () => {
    const { result } = renderHook(() => useTextDirection("TOP"));
    act(() => result.current[1]("ltr"));
    expect(result.current[0]).toBe("ltr");
    expect(store.get("aw.dir.TOP")).toBe("ltr");
    const again = renderHook(() => useTextDirection("TOP"));
    expect(again.result.current[0]).toBe("ltr");
  });

  it("starts on auto when storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readDirectionMode("NI")).toBe("auto");
    const { result } = renderHook(() => useTextDirection("NI"));
    expect(() => act(() => result.current[1]("rtl"))).not.toThrow();
    expect(result.current[0]).toBe("rtl");
  });
});
