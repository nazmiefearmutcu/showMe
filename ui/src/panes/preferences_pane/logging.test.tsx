/**
 * Logging settings section: loads the saved settings, validates logger names,
 * and saves through the sidecar with the typed values.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { fetchMock, saveMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  saveMock: vi.fn(),
}));

vi.mock("@/lib/logging-settings-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging-settings-api")>();
  return {
    ...actual,
    fetchLoggingStatus: () => fetchMock(),
    saveLoggingSettings: (body: unknown) => saveMock(body),
  };
});

import { LoggingSection } from "./logging";

const STATUS = {
  settings: { level: "info", tags: { "showme.mis": "debug" }, json: false },
  levels: ["debug", "info", "warning", "error"],
  log_dir: "C:/Users/test/AppData/Roaming/showMe/logs",
  current_file: "C:/Users/test/AppData/Roaming/showMe/logs/sidecar.log",
  current_file_bytes: 2048,
  effective_root_level: "info",
};

beforeEach(() => {
  fetchMock.mockReset();
  saveMock.mockReset();
  fetchMock.mockResolvedValue(STATUS);
  saveMock.mockResolvedValue({
    ...STATUS,
    settings: { level: "warning", tags: {}, json: true },
  });
});
afterEach(() => cleanup());

describe("LoggingSection", () => {
  it("shows the saved level, the override, the folder and the file size", async () => {
    render(<LoggingSection />);
    expect(await screen.findByLabelText("Logger name 1")).toHaveValue("showme.mis");
    expect(screen.getByLabelText("Global log level")).toHaveValue("info");
    expect(screen.getByLabelText("Level for logger 1")).toHaveValue("debug");
    expect(screen.getByText(/showMe\/logs/)).toBeTruthy();
    expect(screen.getByText(/2048 bytes/)).toBeTruthy();
  });

  it("saves the typed level, overrides and format", async () => {
    render(<LoggingSection />);
    await screen.findByLabelText("Logger name 1");
    fireEvent.change(screen.getByLabelText("Global log level"), {
      target: { value: "warning" },
    });
    fireEvent.click(screen.getByLabelText(/Write JSON lines/));
    fireEvent.click(screen.getByRole("button", { name: "Remove override 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Add override" }));
    fireEvent.change(screen.getByLabelText("Logger name 2"), {
      target: { value: "showme.alrt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and apply" }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(saveMock.mock.calls[0][0]).toEqual({
      level: "warning",
      tags: { "showme.alrt": "debug" },
      json: true,
    });
    expect(await screen.findByText(/Saved and applied/)).toBeTruthy();
  }, 20_000);

  it("blocks saving a logger name the backend would refuse", async () => {
    render(<LoggingSection />);
    const name = await screen.findByLabelText("Logger name 1");
    fireEvent.change(name, { target: { value: "Bad Name!" } });
    expect(screen.getByRole("button", { name: "Save and apply" })).toBeDisabled();
    expect(screen.getByText(/lower-case letters/)).toBeTruthy();
  });

  it("explains a failed save without claiming success", async () => {
    saveMock.mockRejectedValueOnce(new Error("level must be one of debug, info"));
    render(<LoggingSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Save and apply" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not saved: level must be one of",
    );
  });

  it("says when the sidecar is unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    render(<LoggingSection />);
    expect(await screen.findByRole("alert")).toHaveTextContent("sidecar is not reachable");
  });
});
