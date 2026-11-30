import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, inTauri } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  inTauri: { value: true },
}));

vi.mock("./tauri", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
  isInTauri: () => inTauri.value,
}));

import {
  CLOSE_BEHAVIOUR_KEY,
  readCloseBehaviour,
  syncCloseBehaviour,
  writeCloseBehaviour,
} from "./window-close";

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  inTauri.value = true;
  localStorage.clear();
});

afterEach(() => {
  inTauri.value = true;
});

describe("last-window-close preference", () => {
  it("defaults to quit, and reads unknown stored values as quit", () => {
    expect(readCloseBehaviour()).toBe("quit");
    localStorage.setItem(CLOSE_BEHAVIOUR_KEY, "minimise");
    expect(readCloseBehaviour()).toBe("quit");
  });

  it("saves the choice and sends it to the shell", async () => {
    await expect(writeCloseBehaviour("hide")).resolves.toBe(true);
    expect(localStorage.getItem(CLOSE_BEHAVIOUR_KEY)).toBe("hide");
    expect(invokeMock).toHaveBeenCalledWith("set_close_behavior", { mode: "hide" });
  });

  it("re-sends the saved choice at start-up", async () => {
    localStorage.setItem(CLOSE_BEHAVIOUR_KEY, "hide");
    await syncCloseBehaviour();
    expect(invokeMock).toHaveBeenCalledWith("set_close_behavior", { mode: "hide" });
  });

  it("keeps the choice but reports that the shell did not apply it", async () => {
    invokeMock.mockRejectedValue(new Error("no shell"));
    await expect(writeCloseBehaviour("quit")).resolves.toBe(false);
    expect(readCloseBehaviour()).toBe("quit");
  });

  it("does not call the shell in a plain browser tab", async () => {
    inTauri.value = false;
    await expect(writeCloseBehaviour("hide")).resolves.toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
