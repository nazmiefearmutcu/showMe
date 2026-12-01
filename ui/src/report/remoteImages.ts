/**
 * Remote image embedding for the self-contained HTML export.
 *
 * An image block may point at an https URL. The exported file must open with no
 * network access, so the export never writes a remote address into an image source.
 * Before the file is built, the pane fetches each remote image once and stores it as a
 * data URL; the file then carries the picture itself. An image that cannot be fetched,
 * is not a raster type, or is over the size limit is left out, and the export says so
 * beside the figure. The fetch is the app's own request at export time, not part of the
 * file.
 */
import type { ReportDocument } from "./model";

/** Largest remote image embedded, in bytes as fetched. */
export const MAX_REMOTE_IMAGE_BYTES = 2_000_000;
/** Most remote images embedded in one export; the rest are left out with a note. */
export const MAX_REMOTE_IMAGES = 20;
/**
 * Longest wait for one remote image, request and body together. A host that never answers
 * must not hold the export or the preview open; the image is left out instead.
 */
export const REMOTE_IMAGE_TIMEOUT_MS = 10_000;

const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const EMBEDDABLE_DATA_URL = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/;

/** True for a raster data URL the export may write into an image source. */
export function isEmbeddableImageDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 4_000_000 &&
    EMBEDDABLE_DATA_URL.test(value)
  );
}

/** Distinct https image sources the report uses, in document order. */
export function remoteImageSources(doc: ReportDocument): string[] {
  const seen = new Set<string>();
  for (const block of doc.blocks) {
    if (block.type !== "image") continue;
    if (/^https:\/\//i.test(block.src)) seen.add(block.src);
  }
  return Array.from(seen);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Fetches one remote image and returns it as a data URL, or null when it cannot be
 * embedded: the request failed, the type is not a raster image, or it is empty or too
 * large. Credentials and the referrer are withheld from the request.
 */
export async function embedRemoteImage(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REMOTE_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetcher(url, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!RASTER_TYPES.has(type)) return null;
    const length = Number(res.headers.get("content-length") ?? "0");
    if (length > MAX_REMOTE_IMAGE_BYTES) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_IMAGE_BYTES) return null;
    const dataUrl = `data:${type};base64,${toBase64(bytes)}`;
    return isEmbeddableImageDataUrl(dataUrl) ? dataUrl : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Embeds the given https sources. Returns the data URL of each source that could be
 * embedded; a source missing from the result is left out of the file.
 */
export async function embedRemoteImages(
  urls: string[],
  fetcher: typeof fetch = fetch,
): Promise<Record<string, string>> {
  const picked = urls.slice(0, MAX_REMOTE_IMAGES);
  // In parallel: each fetch has its own timeout, so the wait is bounded by the slowest image.
  const results = await Promise.all(picked.map((url) => embedRemoteImage(url, fetcher)));
  const out: Record<string, string> = {};
  picked.forEach((url, i) => {
    const dataUrl = results[i];
    if (dataUrl) out[url] = dataUrl;
  });
  return out;
}

/**
 * Returns an embedder that remembers each successful embed for as long as it lives, so a
 * preview that rebuilds does not fetch the same picture again. A failed fetch is not
 * remembered, so a later build retries it. The result holds only the sources that could be
 * embedded, keyed as in the input.
 */
export function createEmbedCache(fetcher: typeof fetch = fetch) {
  const done = new Map<string, string>();
  return async (urls: string[]): Promise<Record<string, string>> => {
    const missing = urls.filter((u) => !done.has(u));
    if (missing.length > 0) {
      const got = await embedRemoteImages(missing, fetcher);
      for (const [url, dataUrl] of Object.entries(got)) done.set(url, dataUrl);
    }
    const out: Record<string, string> = {};
    for (const url of urls) {
      const dataUrl = done.get(url);
      if (dataUrl) out[url] = dataUrl;
    }
    return out;
  };
}
