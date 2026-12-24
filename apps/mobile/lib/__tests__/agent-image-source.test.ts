// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { renderHook, waitFor } from "@testing-library/react";
import { createAgentImageSource } from "../agent-image-source-core";

describe("createAgentImageSource", () => {
  test("uses the native session cookie for image requests", () => {
    expect(
      createAgentImageSource(
        "https://agent.example/image.png",
        "ios",
        "session=abc",
      ),
    ).toEqual({
      uri: "https://agent.example/image.png",
      headers: { Cookie: "session=abc" },
    });
  });

  test("leaves web image sources cookie-free", () => {
    expect(
      createAgentImageSource(
        "https://agent.example/image.png",
        "web",
        "session=abc",
      ),
    ).toEqual({ uri: "https://agent.example/image.png" });
  });
});

/**
 * The chat image loader: one request per URL, a cache that survives a
 * re-render, and a cap on how many images are in flight at once.
 *
 * A resumed chat mounts every photo in the turn window at the same moment.
 * Before this, each one fetched its full bytes and base64'd them on the JS
 * thread, with no cache — so a 10-photo chat re-downloaded and re-encoded
 * everything on every resume (SHO-407).
 *
 * SHO-620 added the three things that made an image-heavy chat unusable: a
 * thumbnail URL that asks the runtime for a preview, a cache that never revokes
 * an image a tile still paints, and a retry before "Unavailable".
 */

const fetchCalls: string[] = [];
/** Resolvers for the requests the loader has started, so a test can hold them. */
let pending: Array<() => void> = [];
let holdRequests = false;
/** What the runtime answers for a URL. Replaced per test. */
let responder: (uri: string) => Promise<Response> | Response = () => okResponse();

function okResponse(): Response {
  return new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { "content-type": "image/jpeg" },
  });
}

mock.module("react-native", () => ({
  Platform: { OS: "web", select: (spec: any) => spec.web ?? spec.default },
}));

mock.module("../auth-client", () => ({
  authClient: { getCookie: () => "session=abc" },
  nativeSessionCookie: () => "session=abc",
}));

mock.module("../agent-fetch", () => ({
  agentFetch: async (uri: string) => {
    fetchCalls.push(uri);
    if (holdRequests) {
      await new Promise<void>((resolve) => pending.push(resolve));
    }
    return responder(uri);
  },
}));

const objectUrls: string[] = [];
const revoked: string[] = [];
let objectUrlSeq = 0;
(globalThis as any).URL.createObjectURL = (_blob: unknown) => {
  const url = `blob:test/${++objectUrlSeq}`;
  objectUrls.push(url);
  return url;
};
(globalThis as any).URL.revokeObjectURL = (url: string) => {
  revoked.push(url);
};

const {
  MAX_CONCURRENT_IMAGE_LOADS,
  MAX_CACHED_IMAGES,
  acquireAgentImage,
  agentThumbnailUrl,
  configureAgentImageRetries,
  holdAgentImage,
  imageCacheKey,
  invalidateAgentImage,
  loadAgentImage,
  needsAgentImageLoad,
  peekAgentImage,
  releaseAgentImage,
  resetAgentImageCache,
  resetAgentImageRetries,
  useAgentImage,
} = await import("../agent-image-source");

const WORKSPACE_IMAGE =
  "https://api.example.com/api/projects/p1/agent-proxy/agent/workspace/download/files/a.jpg";

beforeEach(() => {
  resetAgentImageCache();
  // Real backoff is 0/1s/3s; tests must not spend it.
  configureAgentImageRetries({ delaysMs: [0, 0, 0], timeoutMs: 50 });
  fetchCalls.length = 0;
  objectUrls.length = 0;
  revoked.length = 0;
  pending = [];
  holdRequests = false;
  objectUrlSeq = 0;
  responder = () => okResponse();
});

afterAll(() => {
  resetAgentImageRetries();
});

describe("needsAgentImageLoad", () => {
  test("a workspace download URL is behind the session", () => {
    expect(needsAgentImageLoad(WORKSPACE_IMAGE)).toBe(true);
  });

  test("a capability URL, a data URL and a blob load directly", () => {
    expect(needsAgentImageLoad("/api/chat-attachments/artifacts/x.jpg?t=abc")).toBe(false);
    expect(needsAgentImageLoad("data:image/png;base64,AAAA")).toBe(false);
    expect(needsAgentImageLoad("blob:test/1")).toBe(false);
  });
});

/**
 * A thumbnail asks the runtime for a preview instead of the multi-MB original
 * (SHO-620). Everything else keeps its URL: an uploaded photo already points at
 * its own `.previews/` file, and a capability URL has nothing to resize.
 */
describe("agentThumbnailUrl", () => {
  test("appends the preview width to a workspace download URL", () => {
    expect(agentThumbnailUrl(WORKSPACE_IMAGE)).toBe(`${WORKSPACE_IMAGE}?w=640`);
    expect(agentThumbnailUrl(`${WORKSPACE_IMAGE}?v=2`)).toBe(`${WORKSPACE_IMAGE}?v=2&w=640`);
  });

  test("leaves an uploaded preview, a capability URL and a data URL alone", () => {
    const preview = "/agent/workspace/download/.previews/a-preview.jpg";
    expect(agentThumbnailUrl(preview)).toBe(preview);
    const capability = "/api/chat-attachments/artifacts/x.jpg?t=abc";
    expect(agentThumbnailUrl(capability)).toBe(capability);
    expect(agentThumbnailUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(agentThumbnailUrl(null)).toBeNull();
  });

  test("never asks twice, and clamps the width", () => {
    expect(agentThumbnailUrl(`${WORKSPACE_IMAGE}?w=320`)).toBe(`${WORKSPACE_IMAGE}?w=320`);
    expect(agentThumbnailUrl(WORKSPACE_IMAGE, 5000)).toBe(`${WORKSPACE_IMAGE}?w=1024`);
    expect(agentThumbnailUrl(WORKSPACE_IMAGE, 1)).toBe(`${WORKSPACE_IMAGE}?w=64`);
  });
});

describe("loadAgentImage", () => {
  test("fetches once and hands back an object URL", async () => {
    const first = await loadAgentImage(WORKSPACE_IMAGE);

    expect(first).toBe("blob:test/1");
    expect(fetchCalls).toEqual([WORKSPACE_IMAGE]);
  });

  test("a second call is a cache hit with no second fetch", async () => {
    const first = await loadAgentImage(WORKSPACE_IMAGE);
    const second = await loadAgentImage(WORKSPACE_IMAGE);

    expect(second).toBe(first);
    expect(fetchCalls).toHaveLength(1);
  });

  test("concurrent callers share one in-flight request", async () => {
    holdRequests = true;
    const a = loadAgentImage(WORKSPACE_IMAGE);
    const b = loadAgentImage(WORKSPACE_IMAGE);
    const c = loadAgentImage(WORKSPACE_IMAGE);

    // Let the single request start, then release it.
    await Promise.resolve();
    pending.forEach((release) => release());

    const results = await Promise.all([a, b, c]);

    expect(fetchCalls).toEqual([WORKSPACE_IMAGE]);
    expect(new Set(results).size).toBe(1);
  });

  test("runs at most MAX_CONCURRENT_IMAGE_LOADS at a time", async () => {
    holdRequests = true;
    const urls = Array.from({ length: MAX_CONCURRENT_IMAGE_LOADS + 2 }, (_, i) =>
      `${WORKSPACE_IMAGE}?n=${i}`,
    );

    const loads = urls.map((url) => loadAgentImage(url));
    await Promise.resolve();

    expect(fetchCalls).toHaveLength(MAX_CONCURRENT_IMAGE_LOADS);

    // Release one at a time; each release lets exactly one more start.
    let released = 0;
    let guard = 0;
    while (released < urls.length && guard < 200) {
      guard += 1;
      const release = pending.shift();
      if (!release) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        continue;
      }
      expect(fetchCalls.length - released).toBeLessThanOrEqual(MAX_CONCURRENT_IMAGE_LOADS);
      released += 1;
      release();
    }

    await Promise.all(loads);
    expect(fetchCalls).toHaveLength(urls.length);
  });

  test("a failed load resolves null instead of throwing", async () => {
    responder = () => new Response("nope", { status: 500 });

    expect(await loadAgentImage(WORKSPACE_IMAGE)).toBeNull();
  });
});

/**
 * A waking host answers 502/503/504 and a tunnel can drop the request; neither
 * means the image is gone. A 404/401 does — retrying it is just noise.
 */
describe("retry before giving up", () => {
  test("two 502s then a 200 shows the image on the third attempt", async () => {
    let calls = 0;
    responder = () => {
      calls += 1;
      return calls < 3 ? new Response("busy", { status: 502 }) : okResponse();
    };

    expect(await loadAgentImage(WORKSPACE_IMAGE)).toBe("blob:test/1");
    expect(fetchCalls).toHaveLength(3);
  });

  test("a 404 is not retried", async () => {
    responder = () => new Response("gone", { status: 404 });

    expect(await loadAgentImage(WORKSPACE_IMAGE)).toBeNull();
    expect(fetchCalls).toHaveLength(1);
  });

  test("a 401 is not retried", async () => {
    responder = () => new Response("no", { status: 401 });

    expect(await loadAgentImage(WORKSPACE_IMAGE)).toBeNull();
    expect(fetchCalls).toHaveLength(1);
  });

  test("a dropped request is retried", async () => {
    let calls = 0;
    responder = () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return okResponse();
    };

    expect(await loadAgentImage(WORKSPACE_IMAGE)).toBe("blob:test/1");
    expect(fetchCalls).toHaveLength(3);
  });

  test("a backing-off retry gives up its slot so other images still load", async () => {
    configureAgentImageRetries({ delaysMs: [0, 100, 100], timeoutMs: 50 });
    const order: string[] = [];
    responder = (uri) =>
      uri.includes("slow") ? new Response("busy", { status: 503 }) : okResponse();

    const slow = [1, 2, 3].map((n) =>
      loadAgentImage(`${WORKSPACE_IMAGE}?slow=${n}`).then((value) => {
        order.push("slow");
        return value;
      }),
    );
    const fast = loadAgentImage(`${WORKSPACE_IMAGE}?fast=1`).then((value) => {
      order.push("fast");
      return value;
    });

    expect(await fast).not.toBeNull();
    expect(order[0]).toBe("fast");
    await Promise.all(slow);
  });
});

/**
 * The bottom of a long chat is the first thing to load and therefore the first
 * thing the LRU used to drop — revoking a `blob:` a tile was still painting,
 * which is what turned those images into "Unavailable" on the next remount.
 */
describe("cache holds", () => {
  test("an image a mounted tile holds survives eviction; a released one does not", async () => {
    const heldUrl = `${WORKSPACE_IMAGE}?n=0`;
    const held = await loadAgentImage(heldUrl);
    expect(held).not.toBeNull();
    holdAgentImage(held!);

    for (let index = 1; index <= MAX_CACHED_IMAGES + 10; index += 1) {
      await loadAgentImage(`${WORKSPACE_IMAGE}?n=${index}`);
    }

    expect(revoked).not.toContain(held);
    expect(revoked.length).toBeGreaterThan(0);
    expect(peekAgentImage(heldUrl)).toBe(held);
    // The cap still holds for images nobody is painting.
    expect(revoked.length).toBe(10);

    releaseAgentImage(held!);
    for (let index = 0; index <= MAX_CACHED_IMAGES; index += 1) {
      await loadAgentImage(`${WORKSPACE_IMAGE}?after=${index}`);
    }
    expect(revoked).toContain(held as string);
  });

  test("an invalidated image is revoked once its last tile releases it", async () => {
    const display = await loadAgentImage(WORKSPACE_IMAGE);
    expect(display).not.toBeNull();
    holdAgentImage(display!);

    invalidateAgentImage(WORKSPACE_IMAGE);
    expect(revoked).not.toContain(display as string);
    expect(peekAgentImage(WORKSPACE_IMAGE)).toBeNull();

    releaseAgentImage(display!);
    expect(revoked).toContain(display as string);
  });

  test("acquireAgentImage takes a hold so the tile's first render is safe", async () => {
    await loadAgentImage(WORKSPACE_IMAGE);
    const acquired = acquireAgentImage(WORKSPACE_IMAGE);
    expect(acquired).toBe("blob:test/1");

    // 40 more images must not revoke it while the hold is out.
    for (let index = 0; index < MAX_CACHED_IMAGES + 5; index += 1) {
      await loadAgentImage(`${WORKSPACE_IMAGE}?acquired=${index}`);
    }
    expect(revoked).not.toContain(acquired);

    releaseAgentImage(acquired!);
  });
});

describe("imageCacheKey", () => {
  test("is stable for the same URL and differs between URLs", () => {
    expect(imageCacheKey(WORKSPACE_IMAGE)).toBe(imageCacheKey(WORKSPACE_IMAGE));
    expect(imageCacheKey(WORKSPACE_IMAGE)).not.toBe(imageCacheKey(`${WORKSPACE_IMAGE}?n=1`));
  });

  test("keeps a readable, filesystem-safe tail", () => {
    const key = imageCacheKey(WORKSPACE_IMAGE);
    expect(key.endsWith("-a.jpg")).toBe(true);
    expect(key).not.toContain("/");
  });
});

/**
 * The hook is what a tile renders. On web it must never hand `<Image>` the raw
 * workspace URL: that request has no session, so it fails too and the tile is
 * stuck on "Unavailable" with nothing to tap.
 */
describe("useAgentImage", () => {
  test("web: a failed load leaves no source, and a retry asks again", async () => {
    responder = () => new Response("gone", { status: 404 });

    const { result } = renderHook(() => useAgentImage(WORKSPACE_IMAGE));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.source).toBeNull();

    responder = () => okResponse();
    result.current.retry();
    await waitFor(() => expect(result.current.source?.uri).toBe("blob:test/1"));
    expect(fetchCalls).toHaveLength(2);
  });

  test("a source that errors once is reloaded before the caller gives up", async () => {
    const { result } = renderHook(() => useAgentImage(WORKSPACE_IMAGE));
    await waitFor(() => expect(result.current.source?.uri).toBe("blob:test/1"));

    expect(result.current.onImageError()).toBe(true);
    await waitFor(() => expect(result.current.source?.uri).toBe("blob:test/2"));
    expect(result.current.onImageError()).toBe(false);
    expect(fetchCalls).toHaveLength(2);
  });

  test("an image far from the screen does not queue", async () => {
    const { result, rerender } = renderHook(
      ({ visible }: { visible: boolean }) => useAgentImage(WORKSPACE_IMAGE, { visible }),
      { initialProps: { visible: false } },
    );

    await Promise.resolve();
    expect(fetchCalls).toHaveLength(0);
    expect(result.current.source).toBeNull();

    rerender({ visible: true });
    await waitFor(() => expect(result.current.source?.uri).toBe("blob:test/1"));
    expect(fetchCalls).toHaveLength(1);
  });
});
