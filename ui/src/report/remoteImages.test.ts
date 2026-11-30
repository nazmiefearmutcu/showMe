import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_REMOTE_IMAGE_BYTES,
  MAX_REMOTE_IMAGES,
  REMOTE_IMAGE_TIMEOUT_MS,
  embedRemoteImage,
  createEmbedCache,
  embedRemoteImages,
  isEmbeddableImageDataUrl,
  remoteImageSources,
} from "./remoteImages";
import { createDocument, insertBlock, makeBlock, sequentialIds, type Block } from "./model";

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

/** A minimal stand-in for the fetch Response fields the embedder reads. */
function response(
  opts: {
    ok?: boolean;
    type?: string | null;
    length?: string | null;
    bytes?: Uint8Array;
  } = {},
): Response {
  const headers = new Map<string, string>();
  if (opts.type !== null) headers.set("content-type", opts.type ?? "image/png");
  if (opts.length) headers.set("content-length", opts.length);
  const bytes = opts.bytes ?? PNG_BYTES;
  return {
    ok: opts.ok ?? true,
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as Response;
}

function docWith(blocks: Block[]) {
  let doc = createDocument("Notes");
  for (const b of blocks) doc = insertBlock(doc, b);
  return doc;
}

const next = sequentialIds("r");
const image = (src: string, alt = "") =>
  ({ ...makeBlock("image", next), src, alt }) as Block;

describe("remote image sources", () => {
  it("lists distinct https image sources in document order", () => {
    const doc = docWith([
      image("https://a.example/1.png"),
      image("data:image/png;base64,AAAA"),
      image("https://a.example/1.png"),
      image("https://b.example/2.jpg"),
      makeBlock("divider", next),
    ]);
    expect(remoteImageSources(doc)).toEqual([
      "https://a.example/1.png",
      "https://b.example/2.jpg",
    ]);
  });

  it("is empty when the report has no remote image", () => {
    expect(remoteImageSources(docWith([image("data:image/png;base64,AAAA")]))).toEqual([]);
  });
});

describe("embeddable image data", () => {
  it("accepts raster base64 data URLs only", () => {
    expect(isEmbeddableImageDataUrl("data:image/png;base64,iVBORw0KCAo=")).toBe(true);
    expect(isEmbeddableImageDataUrl("data:image/webp;base64,QUJD")).toBe(true);
    expect(isEmbeddableImageDataUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(isEmbeddableImageDataUrl("data:image/png;base64,<script>")).toBe(false);
    expect(isEmbeddableImageDataUrl("https://a.example/1.png")).toBe(false);
    expect(isEmbeddableImageDataUrl(undefined)).toBe(false);
  });
});

describe("embedRemoteImage", () => {
  it("fetches a raster image without credentials and returns it as a data URL", async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => response());
    const out = await embedRemoteImage(
      "https://a.example/1.png",
      fetcher as unknown as typeof fetch,
    );
    expect(out).toBe("data:image/png;base64,iVBORw0KGgo=");
    const init = fetcher.mock.calls[0][1] as RequestInit;
    expect(init.credentials).toBe("omit");
    expect(init.referrerPolicy).toBe("no-referrer");
  });

  it("returns null for a failed request", async () => {
    const fetcher = vi.fn(async () => response({ ok: false }));
    expect(
      await embedRemoteImage("https://a.example/x.png", fetcher as unknown as typeof fetch),
    ).toBeNull();
  });

  it("returns null for a type that is not a raster image", async () => {
    const svg = vi.fn(async () => response({ type: "image/svg+xml" }));
    expect(
      await embedRemoteImage("https://a.example/x.svg", svg as unknown as typeof fetch),
    ).toBeNull();
    const html = vi.fn(async () => response({ type: "text/html; charset=utf-8" }));
    expect(
      await embedRemoteImage("https://a.example/x", html as unknown as typeof fetch),
    ).toBeNull();
    const none = vi.fn(async () => response({ type: null }));
    expect(
      await embedRemoteImage("https://a.example/x", none as unknown as typeof fetch),
    ).toBeNull();
  });

  it("returns null when the declared length is over the limit", async () => {
    const big = vi.fn(async () => response({ length: String(MAX_REMOTE_IMAGE_BYTES + 1) }));
    expect(
      await embedRemoteImage("https://a.example/big.png", big as unknown as typeof fetch),
    ).toBeNull();
  });

  it("returns null for an empty body or a body over the limit", async () => {
    const empty = vi.fn(async () => response({ bytes: new Uint8Array(0) }));
    expect(
      await embedRemoteImage("https://a.example/e.png", empty as unknown as typeof fetch),
    ).toBeNull();
    const over = new Uint8Array(MAX_REMOTE_IMAGE_BYTES + 1);
    const big = vi.fn(async () => response({ bytes: over }));
    expect(
      await embedRemoteImage("https://a.example/o.png", big as unknown as typeof fetch),
    ).toBeNull();
  });

  it("returns null when the network request throws", async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(
      await embedRemoteImage("https://a.example/x.png", fetcher as unknown as typeof fetch),
    ).toBeNull();
  });
});

describe("remote image timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up on a host that never answers and leaves the image out", async () => {
    vi.useFakeTimers();
    // A request that only settles when the embedder aborts it, as a real fetch does.
    const hang = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new TypeError("aborted")));
        }),
    );
    const pending = embedRemoteImage("https://slow.example/a.png", hang as unknown as typeof fetch);
    await vi.advanceTimersByTimeAsync(REMOTE_IMAGE_TIMEOUT_MS);
    expect(await pending).toBeNull();
    expect(hang.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("does not abort an image that answers in time", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => response());
    const out = await embedRemoteImage("https://ok.example/a.png", fetcher as unknown as typeof fetch);
    expect(out).toMatch(/^data:image\/png;base64,/);
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });

  it("bounds a multi-image export by the slowest image, not the sum", async () => {
    vi.useFakeTimers();
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new TypeError("aborted")));
      });
    const fetcher = vi.fn((url: string, init?: RequestInit) =>
      url.endsWith("slow.png") ? hang(url, init) : Promise.resolve(response()),
    );
    const pending = embedRemoteImages(
      ["https://a.example/fast.png", "https://a.example/slow.png", "https://a.example/b.png"],
      fetcher as unknown as typeof fetch,
    );
    await vi.advanceTimersByTimeAsync(REMOTE_IMAGE_TIMEOUT_MS);
    expect(Object.keys(await pending)).toEqual([
      "https://a.example/fast.png",
      "https://a.example/b.png",
    ]);
  });
});

describe("embedRemoteImages", () => {
  it("maps each embeddable source to its data URL and leaves the rest out", async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith("bad.png") ? response({ ok: false }) : response(),
    );
    const out = await embedRemoteImages(
      ["https://a.example/good.png", "https://a.example/bad.png"],
      fetcher as unknown as typeof fetch,
    );
    expect(out).toEqual({
      "https://a.example/good.png": "data:image/png;base64,iVBORw0KGgo=",
    });
  });

  it("embeds at most the first MAX_REMOTE_IMAGES sources", async () => {
    const urls = Array.from(
      { length: MAX_REMOTE_IMAGES + 5 },
      (_, i) => `https://a.example/${i}.png`,
    );
    const fetcher = vi.fn(async () => response());
    const out = await embedRemoteImages(urls, fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(MAX_REMOTE_IMAGES);
    expect(Object.keys(out)).toHaveLength(MAX_REMOTE_IMAGES);
  });
});

describe("createEmbedCache", () => {
  it("fetches each source once and reuses the embed on later builds", async () => {
    const fetcher = vi.fn(async () => response());
    const embed = createEmbedCache(fetcher as unknown as typeof fetch);
    const first = await embed(["https://img.example/a.png"]);
    const second = await embed(["https://img.example/a.png"]);
    expect(first["https://img.example/a.png"]).toMatch(/^data:image\/png;base64,/);
    expect(second).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not remember a failed fetch, so a later build retries it", async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(response());
    const embed = createEmbedCache(fetcher as unknown as typeof fetch);
    expect(await embed(["https://img.example/b.png"])).toEqual({});
    expect(Object.keys(await embed(["https://img.example/b.png"]))).toEqual([
      "https://img.example/b.png",
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("returns only the sources it can embed, keyed as given", async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith("bad.png") ? response({ type: "text/html" }) : response(),
    );
    const embed = createEmbedCache(fetcher as unknown as typeof fetch);
    const out = await embed(["https://x.example/ok.png", "https://x.example/bad.png"]);
    expect(Object.keys(out)).toEqual(["https://x.example/ok.png"]);
  });
});
