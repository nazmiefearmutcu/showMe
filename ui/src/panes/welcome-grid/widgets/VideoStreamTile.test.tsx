import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VideoStreamTile } from "./VideoStreamTile";
import { canPlayHlsNatively, classifyVideoUrl, youtubeId } from "./video-source";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("classifyVideoUrl", () => {
  it("accepts MP4 and HLS over http(s)", () => {
    expect(classifyVideoUrl("https://cdn.example.com/a.mp4")).toEqual({
      kind: "mp4",
      src: "https://cdn.example.com/a.mp4",
    });
    expect(classifyVideoUrl("https://cdn.example.com/live/index.m3u8?token=1").kind).toBe(
      "hls",
    );
  });

  it("turns YouTube links into a privacy-enhanced embed", () => {
    const watch = classifyVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10");
    expect(watch).toEqual({
      kind: "youtube",
      videoId: "dQw4w9WgXcQ",
      embedUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    });
    expect(youtubeId(new URL("https://youtu.be/dQw4w9WgXcQ"))).toBe("dQw4w9WgXcQ");
    expect(youtubeId(new URL("https://www.youtube.com/live/dQw4w9WgXcQ"))).toBe(
      "dQw4w9WgXcQ",
    );
    expect(youtubeId(new URL("https://www.youtube.com/watch?v=short"))).toBeNull();
  });

  it("refuses non-web schemes and unknown file types with a plain reason", () => {
    expect(classifyVideoUrl("javascript:alert(1)")).toMatchObject({ kind: "invalid" });
    expect(classifyVideoUrl("file:///etc/passwd.mp4")).toMatchObject({ kind: "invalid" });
    expect(classifyVideoUrl("https://example.com/page.html")).toMatchObject({
      kind: "invalid",
      reason: expect.stringMatching(/Supported/),
    });
    expect(classifyVideoUrl("   ")).toMatchObject({ kind: "invalid" });
  });

  it("reports HLS support from the browser's canPlayType answer", () => {
    expect(canPlayHlsNatively(null)).toBe(false);
    expect(canPlayHlsNatively({ canPlayType: () => "" })).toBe(false);
    expect(canPlayHlsNatively({ canPlayType: () => "maybe" })).toBe(true);
  });
});

describe("VideoStreamTile", () => {
  it("plays nothing until a URL is submitted", () => {
    const { container } = render(<VideoStreamTile />);
    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("loads an MP4 with native controls and remembers the URL for this viewer", () => {
    const { container } = render(<VideoStreamTile />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "https://cdn.example.com/a.mp4" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video).toHaveAttribute("src", "https://cdn.example.com/a.mp4");
    expect(video).toHaveAttribute("controls");
    expect(localStorage.getItem("showme.home.video.url")).toBe(
      "https://cdn.example.com/a.mp4",
    );
  });

  it("shows the reason for an unsupported URL instead of a player", () => {
    const { container } = render(<VideoStreamTile />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "https://example.com/x" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(screen.getByRole("status")).toHaveTextContent(/Supported/);
    expect(container.querySelector("video")).toBeNull();
  });

  it("embeds a YouTube link without autoplay", () => {
    const { container } = render(<VideoStreamTile />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "https://youtu.be/dQw4w9WgXcQ" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    const frame = container.querySelector("iframe");
    expect(frame).toHaveAttribute(
      "src",
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    );
    expect(frame?.getAttribute("src")).not.toMatch(/autoplay/);
  });
});
