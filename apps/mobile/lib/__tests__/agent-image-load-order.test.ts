// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test"

/**
 * The tail of a resumed chat loads first (SHO-620, AC1).
 *
 * A resumed chat mounts every image in its turn window at once. The loader
 * allows `MAX_CONCURRENT_IMAGE_LOADS` at a time, and which queued load it takes
 * next decides what a reader actually sees: mounting walks oldest turn to
 * newest, so the *last* request queued is the image nearest the bottom of the
 * screen. The queue is a stack on purpose — before this, a chat with dozens of
 * images left the ones at the bottom waiting behind all of them.
 *
 * Pinned here rather than in the browser spec: in a browser the mount order and
 * the near-viewport gate both move the queue, so the assertion would depend on
 * timing. `chat-agent-image-previews.test.ts` covers what a reader sees.
 */

const started: string[] = []
/** Requests the loader has started and this test is holding open. */
let release: Array<() => void> = []

mock.module("react-native", () => ({
  Platform: { OS: "web", select: (spec: any) => spec.web ?? spec.default },
}))

mock.module("../auth-client", () => ({
  authClient: { getCookie: () => "session=abc" },
  nativeSessionCookie: () => "session=abc",
}))

mock.module("../agent-fetch", () => ({
  agentFetch: async (uri: string) => {
    started.push(uri)
    await new Promise<void>((resolve) => release.push(resolve))
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    })
  },
}))

let objectUrlSeq = 0
;(globalThis as any).URL.createObjectURL = () => `blob:order/${++objectUrlSeq}`
;(globalThis as any).URL.revokeObjectURL = () => {}

const { MAX_CONCURRENT_IMAGE_LOADS, loadAgentImage, resetAgentImageCache } = await import(
  "../agent-image-source"
)

const image = (index: number) =>
  `https://api.example.com/api/projects/p1/agent-proxy/agent/workspace/download/generated/img-${index}.png?w=640`

/** Let the loader's microtasks and its one-tick slot handoff settle. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

beforeEach(() => {
  resetAgentImageCache()
  started.length = 0
  release = []
})

afterAll(() => {
  resetAgentImageCache()
})

describe("which image a resumed chat loads next", () => {
  test("the newest queued load goes before an older one still waiting", async () => {
    // Fill every slot with loads this test holds open.
    const running = Array.from({ length: MAX_CONCURRENT_IMAGE_LOADS }, (_, index) =>
      loadAgentImage(image(index)),
    )
    await tick()
    expect(started.length).toBe(MAX_CONCURRENT_IMAGE_LOADS)

    // Two more queue behind them: one for an image near the top of the chat,
    // then one for the image at the very bottom.
    const older = loadAgentImage(image(100))
    const newer = loadAgentImage(image(199))
    await tick()
    expect(started.length, "a queued load started before a slot was free").toBe(
      MAX_CONCURRENT_IMAGE_LOADS,
    )

    // One slot frees up. The image at the bottom — queued last — must take it,
    // not the one that queued first.
    release.shift()!()
    await tick()
    expect(started.at(-1), "the load that took the free slot was not the newest").toBe(
      image(199),
    )

    // Drain: each release hands its slot to the next waiting load, which pushes
    // a resolver of its own, so keep going until nothing is left holding one.
    for (let guard = 0; guard < 20 && release.length; guard += 1) {
      const batch = release
      release = []
      batch.forEach((resolve) => resolve())
      await tick()
    }
    await Promise.all([...running, older, newer])
  })
})
