import { describe, expect, it } from "vitest";
import { dataModeLabel, sourceKeyWord } from "./CONX-model";

describe("data mode wording", () => {
  it("names each backend data mode in plain words", () => {
    expect(dataModeLabel("live_official")).toBe("Live, official");
    expect(dataModeLabel("delayed_reference")).toBe("Delayed or reference");
    expect(dataModeLabel("not_configured")).toBe("Not configured");
  });

  it("reads a missing or unknown mode as Unknown, never as live", () => {
    expect(dataModeLabel(null)).toBe("Unknown");
    expect(dataModeLabel(undefined)).toBe("Unknown");
    expect(dataModeLabel("")).toBe("Unknown");
    expect(dataModeLabel("some_new_mode")).toBe("some new mode");
  });
});

describe("source key wording", () => {
  it("marks keyless sources as keyless and never asks for a key", () => {
    expect(sourceKeyWord({ keyed: false, key_present: null })).toEqual({
      label: "Keyless",
      tone: "positive",
    });
  });

  it("marks a keyed source without its key as Key missing", () => {
    expect(sourceKeyWord({ keyed: true, key_present: false })).toEqual({
      label: "Key missing",
      tone: "warn",
    });
    expect(sourceKeyWord({ keyed: true, key_present: true })).toEqual({
      label: "Key set",
      tone: "positive",
    });
  });
});
