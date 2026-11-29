import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { canPlayHlsNatively, classifyVideoUrl } from "./video-source";

const STORAGE_KEY = "showme.home.video.url";

/** Per-viewer convenience only: the last stream URL typed. Storage may be blocked. */
function readStoredUrl(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeUrl(url: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, url);
  } catch {
    /* ignore: the URL simply is not remembered */
  }
}

/**
 * Inline player for a user-supplied stream. Nothing plays until the user submits a
 * URL, and nothing auto-plays after that. The source is shown with the player.
 */
export function VideoStreamTile() {
  const [draft, setDraft] = useState<string>(() => readStoredUrl());
  const [active, setActive] = useState<string>("");
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const source = useMemo(() => (active ? classifyVideoUrl(active) : null), [active]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next = draft.trim();
    setActive(next);
    storeUrl(next);
  };

  let player: ReactNode = null;
  let note: string | null = null;
  if (source && source.kind === "invalid") {
    note = source.reason;
  } else if (source && source.kind === "youtube") {
    player = (
      <iframe
        className="vid__frame"
        title="YouTube stream"
        src={source.embedUrl}
        allow="accelerometer; encrypted-media; picture-in-picture"
        referrerPolicy="strict-origin-when-cross-origin"
        allowFullScreen
      />
    );
  } else if (source && (source.kind === "mp4" || source.kind === "hls")) {
    const hlsBlocked =
      source.kind === "hls" &&
      typeof document !== "undefined" &&
      !canPlayHlsNatively(document.createElement("video"));
    if (hlsBlocked) {
      note =
        "This browser cannot play HLS (.m3u8) natively. Open the stream in a browser with HLS support, or use an MP4 link.";
    } else {
      player = (
        <video
          key={source.src}
          ref={videoRef}
          className="vid__player"
          src={source.src}
          controls
          preload="none"
          playsInline
        />
      );
    }
  }

  return (
    <div className="wgt wgt--video" data-testid="widget-video-stream">
      <form className="vid__form" onSubmit={submit} aria-label="Stream URL">
        <label className="vid__label">
          <span className="vid__label-text">Stream URL</span>
          <input
            type="url"
            className="vid__input"
            value={draft}
            placeholder="https://… (.mp4, .m3u8 or YouTube)"
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        <button type="submit" className="btn btn--accent" disabled={!draft.trim()}>
          Load
        </button>
      </form>
      {note ? (
        <p className="vid__note" role="status">
          {note}
        </p>
      ) : null}
      {player ? <div className="vid__stage">{player}</div> : null}
      {source && source.kind !== "invalid" ? (
        <footer className="wgt__foot">
          <span>
            Source:{" "}
            {source.kind === "youtube" ? "YouTube embed" : source.kind.toUpperCase()} · the
            URL you entered
          </span>
          <span>Playback is controlled by the stream host</span>
        </footer>
      ) : null}
    </div>
  );
}
