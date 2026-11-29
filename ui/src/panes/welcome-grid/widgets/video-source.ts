/**
 * Classifies a user-entered stream URL for the video tile. Only http(s) URLs are
 * accepted. MP4 and HLS (.m3u8) play in a native video element; YouTube links become
 * a privacy-enhanced embed. Anything else is refused with a plain reason. No stream
 * is ever resolved or extracted on the server.
 */

export type VideoSource =
  | { kind: "mp4"; src: string }
  | { kind: "hls"; src: string }
  | { kind: "youtube"; embedUrl: string; videoId: string }
  | { kind: "invalid"; reason: string };

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** Video id from a youtube.com or youtu.be URL, or null. */
export function youtubeId(url: URL): string | null {
  const host = url.hostname.replace(/^www\./, "").replace(/^m\./, "");
  let id: string | null = null;
  if (host === "youtu.be") {
    id = url.pathname.split("/").filter(Boolean)[0] ?? null;
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (url.pathname === "/watch") {
      id = url.searchParams.get("v");
    } else {
      const m = /^\/(embed|live|shorts)\/([^/?#]+)/.exec(url.pathname);
      id = m ? m[2] : null;
    }
  }
  return id && YOUTUBE_ID.test(id) ? id : null;
}

export function classifyVideoUrl(raw: string): VideoSource {
  const text = raw.trim();
  if (!text) return { kind: "invalid", reason: "Enter a stream URL." };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { kind: "invalid", reason: "That is not a valid URL." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { kind: "invalid", reason: "Only http and https streams are supported." };
  }
  const id = youtubeId(url);
  if (id) {
    return {
      kind: "youtube",
      videoId: id,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}`,
    };
  }
  const path = url.pathname.toLowerCase();
  if (path.endsWith(".m3u8")) return { kind: "hls", src: url.toString() };
  if (path.endsWith(".mp4")) return { kind: "mp4", src: url.toString() };
  return {
    kind: "invalid",
    reason: "Supported: MP4 (.mp4), HLS (.m3u8) or a YouTube link.",
  };
}

/** True when this browser can play HLS natively (no extra player library). */
export function canPlayHlsNatively(
  video: Pick<HTMLVideoElement, "canPlayType"> | null,
): boolean {
  if (!video || typeof video.canPlayType !== "function") return false;
  return (
    video.canPlayType("application/vnd.apple.mpegurl") !== "" ||
    video.canPlayType("application/x-mpegURL") !== ""
  );
}
