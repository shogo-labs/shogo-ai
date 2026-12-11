# Mobile cold-start payload

Per-module attribution of the JavaScript a cold start parses, for the web bundle
and the iOS bundle, plus the first cut at shrinking it (SHO-601).

Regenerate the numbers with:

```bash
# web: build, then attribute what the browser fetched before first paint
cd apps/mobile && bun run build && cd ../..
node scripts/perf/payload-report.mjs --top 40             # per-module table
node scripts/perf/cold-start-probe.mjs --cpu 4 --runs 3   # first paint / router mounted

# native: same attribution over the single JS bundle
cd apps/mobile && npx expo export --platform ios --no-bytecode \
  --source-maps external --output-dir .tmp/ios-export && cd ../..
node scripts/perf/payload-report.mjs --top 40 --native apps/mobile/.tmp/ios-export
```

`payload-report.mjs` measures the eager set rather than guessing it: it serves
the export from a throwaway server, opens it in Chromium and keeps every JS
response that lands before First Contentful Paint. Bytes per module are
*generated* bytes — each source-map segment owns the minified span up to the
next segment on its line — so the column adds up to the chunk size instead of
counting unminified source.

## Why `__common` is the whole problem

Expo Router's web output puts every module that **two or more chunks** need into
`__common-*.js`, and `__common` is script-tagged in `index.html`: the browser
parses it before anything paints. Route chunks themselves are lazy (412 chunks,
28 MB), but a dependency shared between two of them is promoted into the eager
chunk. That is how 2.6 MB of TextMate grammars — one async chunk per language,
none of them needed to paint Home — ended up in front of the first frame.

Two consequences worth keeping in mind when touching this:

- a dynamic `import()` written in a module that already lives in `__common` is
  folded into `__common`, so the import has to be one hop away, in a module that
  is itself async;
- a module imported by exactly one chunk stays in that chunk, however large it is.

## Web

19 files, **14,827,545 B → 12,080,220 B (−2,747,325 B, −18.5 %)**, 4652 → 4603
mapped modules. `__common` itself: 11,979,003 B → 9,231,678 B.

Attribution after the change (top 40 by eager bytes, with the before value and
the one-line reason each module is on the boot path):

| # | module | eager bytes | before | share | why it stays eager |
|---|---|---:|---:|---:|---|
| 1 | `livekit-client/dist/livekit-client.esm.mjs` | 508.2 KB | 508.2 KB | 4.3% | Huddle media (LiveKit). Loaded lazily by `lib/huddle-media.ts`; see “What could not leave”. |
| 2 | `@sentry/conventions/dist/attributes.mjs` | 340.4 KB | 340.4 KB | 2.9% | `Sentry.init()` runs in the first frame of the root layout. |
| 3 | `ai/dist/index.mjs` | 228.9 KB | 228.9 KB | 1.9% | Chat streaming; `ChatPanel` and the turn widgets are in the first-paint shell. |
| 4 | `react-dom/cjs/react-dom-client.production.js` | 171.0 KB | 171.0 KB | 1.4% | The renderer. |
| 5 | `@mediapipe/tasks-vision/vision_bundle.mjs` | 134.4 KB | 134.4 KB | 1.1% | Camera effects for huddles — same hoist as `livekit-client`. |
| 6 | `@sentry/replay/build/npm/esm/index.js` | 125.1 KB | 125.1 KB | 1.1% | Sentry `replayIntegration`, part of `@sentry/react-native`’s own graph. |
| 7 | `components/chat/ChatPanel.tsx` | 117.5 KB | 117.5 KB | 1.0% | First-paint shell (router layout, home screen, chat panel). |
| 8 | `mobx-state-tree/dist/mobx-state-tree.module.js` | 114.7 KB | 114.7 KB | 1.0% | The domain store is created before the first screen renders. |
| 9 | `packages/agent/dist/chunk-WFQHKM7T.js` | 90.9 KB | 90.9 KB | 0.8% | Shared SDK client used during boot. |
| 10 | `streamdown/dist/chunk-D32TOXHM.js` | 86.2 KB | 86.2 KB | 0.7% | Markdown renderer for chat bubbles. |
| 11 | `app/(app)/settings.tsx` | 79.8 KB | 79.8 KB | 0.7% | First-paint shell (router layout, home screen, chat panel). |
| 12 | `app/(app)/projects/[id]/_layout.tsx` | 72.9 KB | 72.9 KB | 0.6% | First-paint shell (router layout, home screen, chat panel). |
| 13 | `mobx/dist/mobx.esm.js` | 65.7 KB | 65.7 KB | 0.6% | The domain store is created before the first screen renders. |
| 14 | `components/island/buddy/buddy-webview.generated.ts` | 62.9 KB | 62.9 KB | 0.5% | First-paint shell (router layout, home screen, chat panel). |
| 15 | `zod/v3/types.js` | 60.4 KB | 60.4 KB | 0.5% | Every API response is validated through zod. |
| 16 | `components/analytics/SharedAnalytics.tsx` | 60.1 KB | 60.1 KB | 0.5% | First-paint shell (router layout, home screen, chat panel). |
| 17 | `@sentry/core/build/esm/index.js` | 56.4 KB | 56.4 KB | 0.5% | `Sentry.init()` runs in the first frame of the root layout. |
| 18 | `@ai-sdk/provider-utils/dist/index.mjs` | 42.3 KB | 54.7 KB | 0.4% | Chat streaming; `ChatPanel` and the turn widgets are in the first-paint shell. |
| 19 | `@sentry/core/build/esm/browser.js` | 52.2 KB | 52.2 KB | 0.4% | `Sentry.init()` runs in the first frame of the root layout. |
| 20 | `@ai-sdk/gateway/dist/index.mjs` | 51.8 KB | 51.8 KB | 0.4% | Chat streaming; `ChatPanel` and the turn widgets are in the first-paint shell. |
| 21 | `components/island/buddy/engine.ts` | 51.8 KB | 51.8 KB | 0.4% | First-paint shell (router layout, home screen, chat panel). |
| 22 | `parse5/dist/parser/index.js` | 50.2 KB | 50.2 KB | 0.4% | Markdown → HTML for chat bubbles on the first screen. |
| 23 | `components/project/panels/ide/Terminal.tsx` | 50.0 KB | 50.0 KB | 0.4% | First-paint shell (router layout, home screen, chat panel). |
| 24 | `parse5/dist/tokenizer/index.js` | 49.3 KB | — | 0.4% | Markdown → HTML for chat bubbles on the first screen. |
| 25 | `@sentry/feedback/build/npm/esm/index.js` | 48.3 KB | — | 0.4% | `Sentry.init()` runs in the first frame of the root layout. |
| 26 | `entities/dist/esm/generated/decode-data-html.js` | 46.6 KB | — | 0.4% | Markdown → HTML for chat bubbles on the first screen. |
| 27 | `marked/lib/marked.esm.js` | 46.2 KB | — | 0.4% | Markdown fallback renderer. |
| 28 | `components/chat/ChatInput.tsx` | 45.9 KB | — | 0.4% | First-paint shell (router layout, home screen, chat panel). |
| 29 | `date-fns/index.js` | 45.2 KB | — | 0.4% | Message and run timestamps. |
| 30 | `components/team-chat/MessageRow.tsx` | 41.0 KB | — | 0.3% | First-paint shell (router layout, home screen, chat panel). |
| 31 | `lib/api.ts` | 38.9 KB | — | 0.3% | First-paint shell (router layout, home screen, chat panel). |
| 32 | `components/project/panels/ChannelsPanel.tsx` | 38.8 KB | — | 0.3% | First-paint shell (router layout, home screen, chat panel). |
| 33 | `packages/sdk/dist/index.js` | 38.0 KB | — | 0.3% | Shared SDK client used during boot. |
| 34 | `zod/v4/core/schemas.js` | 37.7 KB | — | 0.3% | Every API response is validated through zod. |
| 35 | `components/project/panels/CapabilitiesPanel.tsx` | 36.2 KB | — | 0.3% | First-paint shell (router layout, home screen, chat panel). |
| 36 | `components/admin/ModelsCard.tsx` | 34.5 KB | — | 0.3% | First-paint shell (router layout, home screen, chat panel). |
| 37 | `app/(admin)/admin/settings.tsx` | 31.6 KB | — | 0.3% | First-paint shell (router layout, home screen, chat panel). |
| 38 | `tailwind-merge/dist/bundle-mjs.mjs` | 30.1 KB | — | 0.3% | `cn()` className merge on every component. |
| 39 | `zod/v4/classic/schemas.js` | 28.7 KB | — | 0.2% | Every API response is validated through zod. |

Modules that left the eager set (the 17 that were in the top 40 by eager bytes;
the remaining `@shikijs/langs` grammars sat below the cut — 2.62 MB in total, now
one async chunk loaded by the code previews):

| removed module | before |
|---|---:|
| `@shikijs/langs/dist/cpp.mjs` | 418.8 KB |
| `@shikijs/langs/dist/cpp-macro.mjs` | 234.2 KB |
| `@shikijs/langs/dist/typescript.mjs` | 186.3 KB |
| `@shikijs/langs/dist/jsx.mjs` | 183.5 KB |
| `@shikijs/langs/dist/tsx.mjs` | 181.3 KB |
| `@shikijs/langs/dist/javascript.mjs` | 180.6 KB |
| `@shikijs/langs/dist/php.mjs` | 115.7 KB |
| `@shikijs/langs/dist/less.mjs` | 105.6 KB |
| `@shikijs/langs/dist/csharp.mjs` | 97.1 KB |
| `@shikijs/langs/dist/fortran-free-form.mjs` | 96.3 KB |
| `@shikijs/langs/dist/c.mjs` | 76.3 KB |
| `@shikijs/langs/dist/python.mjs` | 75.4 KB |
| `@shikijs/langs/dist/markdown.mjs` | 63.8 KB |
| `@shikijs/langs/dist/html.mjs` | 61.0 KB |
| `@shikijs/langs/dist/css.mjs` | 51.0 KB |
| `@shikijs/langs/dist/ruby.mjs` | 50.7 KB |
| `@shikijs/langs/dist/go.mjs` | 50.7 KB |

## Native (iOS)

One bundle, no code splitting: `expo export --platform ios --no-bytecode`
weighs **20,446,533 B before and after** — byte-identical, because the
highlighting widgets are `.web.tsx` and `shiki` never entered the native graph
(0 shiki sources in the bundle). Every module in this table is therefore eager;
this is where native launch cost actually lives.

| # | module | bytes | share | why it is in the bundle |
|---|---|---:|---:|---|
| 1 | `react-native-css-interop/.cache/ios.js` | 1.80 MB | 9.2% | NativeWind: className → style at render time. |
| 2 | `components/project/panels/ide/monaco/extraLibs.generated.ts` | 1.08 MB | 5.5% | Monaco type definitions for the IDE panel; native has no code splitting. |
| 3 | `livekit-client/dist/livekit-client.esm.mjs` | 575.0 KB | 2.9% | Huddle media; inlined on native. |
| 4 | `lucide-react-native/dist/esm/lucide-react-native.js` | 506.5 KB | 2.5% | Icons; inlined on native. |
| 5 | `@xterm/xterm/lib/xterm.js` | 474.4 KB | 2.4% | Terminal; inlined on native (async-split on web). |
| 6 | `@sentry/conventions/dist/attributes.mjs` | 340.4 KB | 1.7% | `Sentry.init()` at boot. |
| 7 | `ai/dist/index.mjs` | 227.9 KB | 1.1% | Chat streaming. |
| 8 | `lucide-react-native/dist/esm/icons/index.js` | 174.1 KB | 0.9% | Icons; inlined on native. |
| 9 | `@sentry/replay/build/npm/esm/index.js` | 123.6 KB | 0.6% | `Sentry.init()` at boot. |
| 10 | `react-native/Libraries/Renderer/implementations/ReactFabric-prod.js` | 116.9 KB | 0.6% | The renderer. |
| 11 | `components/chat/ChatPanel.tsx` | 115.4 KB | 0.6% | First-paint shell. |
| 12 | `mobx-state-tree/dist/mobx-state-tree.module.js` | 114.7 KB | 0.6% | Domain store. |
| 13 | `packages/agent/dist/chunk-WFQHKM7T.js` | 90.8 KB | 0.5% | Shared SDK client. |
| 14 | `@livekit/components-react/dist/contexts-D4V9wQRc.mjs` | 82.1 KB | 0.4% | Huddle media. |
| 15 | `app/(app)/settings.tsx` | 78.2 KB | 0.4% | First-paint shell. |
| 16 | `@xterm/addon-search/lib/addon-search.js` | 76.9 KB | 0.4% | First-paint graph. |
| 17 | `@siteed/audio-studio/build/cjs/workers/wasmGlueString.web.js` | 69.9 KB | 0.3% | Audio recording for meetings/dictation. |
| 18 | `app/(app)/projects/[id]/_layout.tsx` | 66.8 KB | 0.3% | First-paint shell. |
| 19 | `mobx/dist/mobx.esm.js` | 65.7 KB | 0.3% | Domain store. |
| 20 | `components/project/panels/ide/Workbench.tsx` | 65.4 KB | 0.3% | First-paint shell. |
| 21 | `components/island/buddy/buddy-webview.generated.ts` | 62.9 KB | 0.3% | First-paint shell. |
| 22 | `web-streams-polyfill/dist/ponyfill.mjs` | 61.5 KB | 0.3% | First-paint graph. |
| 23 | `expo/virtual/streams.js` | 61.0 KB | 0.3% | First-paint graph. |
| 24 | `components/analytics/SharedAnalytics.tsx` | 59.3 KB | 0.3% | First-paint shell. |
| 25 | `@sentry/core/build/esm/index.js` | 56.3 KB | 0.3% | `Sentry.init()` at boot. |
| 26 | `zod/v3/types.cjs` | 55.9 KB | 0.3% | API payload validation. |
| 27 | `@ai-sdk/provider-utils/dist/index.mjs` | 54.5 KB | 0.3% | Chat streaming. |
| 28 | `@sentry/core/build/esm/browser.js` | 52.1 KB | 0.3% | `Sentry.init()` at boot. |
| 29 | `@ai-sdk/gateway/dist/index.mjs` | 51.7 KB | 0.3% | Chat streaming. |
| 30 | `components/island/buddy/engine.ts` | 51.3 KB | 0.3% | First-paint shell. |
| 31 | `app/(app)/projects/index.tsx` | 51.1 KB | 0.3% | First-paint shell. |
| 32 | `@sentry/feedback/build/npm/esm/index.js` | 48.1 KB | 0.2% | `Sentry.init()` at boot. |
| 33 | `packages/email/dist/chunk-T2TLSP7M.js` | 47.3 KB | 0.2% | Shared SDK client. |
| 34 | `@livekit/components-react/dist/hooks-hQJmeINB.mjs` | 45.9 KB | 0.2% | Huddle media. |
| 35 | `date-fns/index.js` | 45.2 KB | 0.2% | Timestamps. |
| 36 | `components/chat/ChatInput.tsx` | 43.3 KB | 0.2% | First-paint shell. |
| 37 | `@ai-sdk/provider-utils/dist/index.mjs` | 42.3 KB | 0.2% | Chat streaming. |
| 38 | `marked/lib/marked.esm.js` | 40.3 KB | 0.2% | First-paint graph. |
| 39 | `components/project/panels/ChannelsPanel.tsx` | 38.2 KB | 0.2% | First-paint shell. |
| 40 | `packages/sdk/dist/index.js` | 37.7 KB | 0.2% | Shared SDK client. |

## What could not leave, and why

- **`livekit-client` (508 KB) and `@mediapipe/tasks-vision` (134 KB) on web** —
  reached through `lib/huddle-media.ts`, whose `import('./huddle-room')` is folded
  into whichever chunk `huddle-media` itself lands in (the rule above: the hop has
  to be one module away, in a module that is already async). The eager entry is a
  **value** import of the whole call module:

      app/(app)/projects/[id]/_layout.tsx
        → components/team-chat/TeamChatSidebarProvider.tsx
        → components/team-chat/NewConversationModal.tsx
        → components/team-chat/NewMessagePicker.tsx      (imports huddleMediaSupported + joinHuddleCall)
        → lib/huddle-call.ts
        → lib/huddle-media.ts  →  import('./huddle-room') → livekit-client, @livekit/track-processors

  Not “every screen imports it for `HuddleDock`” (an earlier draft of this note
  said that; the chunk attribution below disproves it). Two levers, both on that
  chain rather than on the build: move the three support flags to a
  livekit-free module, and load `joinHuddleCall` lazily in the picker instead of
  importing the call module for its value.

  **Measured 2026-12-11 on `2e3898ad7`** (fresh `expo export`, chunk → route via
  its `.js.map` sources, `livekit` case-insensitive hits in the chunk body):

  | chunk | route | bytes | livekit hits |
  |---|---|---:|---:|
  | `__common` | shared (1,115 app sources) | 9,303,016 | **0** |
  | `_layout-209ed4c…` | `app/(app)/projects/[id]/_layout.tsx` | 1,375,150 | **193** |
  | `index-e8e4ce…` | entry | 1,125,796 | 0 |
  | `_layout-bbbdb3…` | `app/(app)/_layout.tsx` | 187,790 | 0 |
  | `[conversationId]-…` | `app/(app)/c/[conversationId].tsx` | 100,730 | 0 |

  Two consequences. **The chat channel boot carries no livekit at all** — cold
  opening `/c/<id>` fetches `__common`, the entry, `(app)/_layout` and the
  conversation chunk, and every one of them is clean; livekit is eager only when
  the boot route is a project workspace (the local-mode home). And all livekit
  bytes sit in one route chunk, so trimming them moves ~0.5–1.3 MB off the
  project-home boot, not off every boot.

  A `huddle-capabilities` split plus a dynamic `connectHuddleMedia` at the two
  join sites was written and reverted: it cut the static edge from `huddle-call`
  to `huddle-media` but left the payload where it was, because `huddle-media` was
  still reachable *synchronously* from the eager graph, so its `huddle-room` hop
  stayed folded in. Both levers above have to land together, which is why this is
  its own card rather than a line in this one.
- **Sentry (~1.0 MB)** — `Sentry.init()` runs in the root layout before the first
  frame, and `@sentry/react-native` pulls `@sentry/conventions`,
  `@sentry/replay` and `@sentry/feedback` as one graph. Splitting it means losing
  early error capture, which is a product decision.
- **`ai` + `@ai-sdk/*` (~330 KB), `streamdown`/`marked`/`parse5` (~270 KB),
  `zod` (~430 KB), `mobx-state-tree`/`mobx` (~180 KB)** — all on the path that
  renders a chat turn, which is the first screen of the app. Nothing to strip
  without changing what Home shows.
- **`app/(app)/settings.tsx` (80 KB) and the `(admin)` route group** — the router
  loads every route group's layout at boot; the admin group is only excluded when
  `EXPO_PUBLIC_LOCAL_MODE=true` (see `apps/mobile/metro.config.js`).

## Cold start (4× CPU, 390×844, sign-in path, 3 runs)

| | before | after |
|---|---:|---:|
| first contentful paint | 1668 ms | 1576 ms |
| router mounted (`root:layout:mounted`) | 1333 ms | 1238 ms |
| eager JS fetched before FCP | 13.81 MB | 11.19 MB |

The probe reaches the sign-in screen in both runs (the harness serves static
files with no API), so these are shell numbers rather than Home-with-data
numbers; the parse saving is the part that carries over. Neither metric
regressed.

## Update 2026-12-11 — the error reporter left the eager graph (SHO-705 §D)

`@sentry/react-native` was importing its whole module graph at module load, from
`app/_layout.tsx` and seven other files, so core + browser + conventions +
replay + feedback were all eager: **~1.5 MB** of a 9.3 MB `__common`, for an SDK
that nothing on the first screen writes to.

It is now imported on demand (`lib/telemetry.ts`), one idle window into the
boot, and a report made before it arrives is buffered and replayed — so an
early failure is still reported rather than lost. A build with no DSN never
downloads it at all. `Sentry.wrap()` is gone; `RootErrorBoundary` already
renders the crash screen, and the SDK's global handlers come with `init`.

Measured with `node scripts/perf/payload-report.mjs` on the same tree:

| | before | after |
|---|---:|---:|
| web eager set | 12,155,905 B (11.59 MB), 19 files, 4,719 modules | **10,581,545 B (10.09 MB), 19 files, 4,226 modules** |
| `__common` | 9,303,016 B (8.87 MB) | **7.35 MB** |
| `@sentry/*` in the eager set | ~1.49 MB | **0** |

Still eager, and what is left to get under 6.8 MB of `__common` (by source-map
attribution — `posthog-react-native` + `@posthog/core` ≈ 200 KB,
`@mediapipe/tasks-vision` 134 KB reached only through
`lib/huddle-camera-effects.ts`, and the admin/settings/analytics screens ≈
350 KB, all of which live in `__common` because a common module imports them
statically). `livekit-client` is **not** in `__common` — it is in the
`app/(app)/projects/[id]/_layout` chunk, so trimming it shortens a project-home
boot, not every boot.

## Update 2026-12-11 — AC5, AC6 and AC8 measured; what is left of AC7 (SHO-705)

### The page is asked for while the shell is still resolving (§A → AC5)

A `/c/<id>` boot knew the conversation from the URL but waited for
`GET /api/conversations/:id` before mounting the timeline, so `/messages`
started a round trip late. `lib/team-chat-prefetch.ts` starts the first page in
the same tick as the conversation detail and `useConversationTimeline` takes
that promise exactly once instead of asking again (`loadInitial`). A prefetch is
skipped when the device already has the channel (the warm path paints that slice
and only asks for a delta), and one nobody takes is dropped after a minute.

On the walkthrough (6× CPU, Slow 4G, exported build, local-mode API): cold load
of a channel **19.3 s → 17.0 s**, and the request list has exactly one
`/messages?limit=50` — the timeline consumed the prefetch rather than repeating
it. Boot requests before the message list: **25** (budget 25), no duplicate URL.

### The channel switch no longer blocks input (§E → AC8)

Switching channels — the interaction Russell reported as a 450–536 ms long task —
is **900 ms to the new channel's composer with a 90 ms worst long task**, against
a 250 ms budget. Two settings make it measurable: `--active-workspace <id>` pins
the workspace a desktop install would remember (local mode boots into the
personal one, whose chat can be off, so the sidebar lists nothing), and
`--other-channel <id> --other-channel-name <name>` names the channel to click in
it.

`click-messages-tab` (board → timeline) is likewise **232 ms with a 139 ms worst
task** (was 408 ms). The harness used to report a per-step "worst task" that was
really the page's whole lifetime (`PerformanceObserver` with `buffered: true`),
so every later step inherited the board's task; each step now observes only its
own window, which is why these numbers are attributable.

The AC8 run boots with the project workspace pinned, which fans out three more
requests than the local-mode default (28 before the message list, against the
default path's 25); AC3 is measured on that default path.

### Warm reload is 2.36 s, and the last 570 ms is auth (§C → AC6)

`warm-reload-channel` is **2,357 ms** (was 3,058 ms before §C, 4.3 s at the
report). The remaining gap does not close from the request side:

- **~570 ms is `GET /api/auth/get-session`**, and the shell genuinely waits for
  it. `(app)/_layout` returns null while `useAuth().isLoading`, and the ready
  marker (the composer) is inside that layout. The device-side session cache
  (`lib/auth-session-cache.ts`) is passed to the shared provider **on native
  only** — deliberately (SHO-580): on web the browser's cookie jar answers
  synchronously, so web keeps network-gated auth. Painting web from a cached
  user would show a signed-out account's chat for as long as `get-session` takes,
  which is why it is not done here.
- **~700 ms is route mount at 6×** (1.7 s of the 2.36 s at 1× CPU is CPU, not
  network), so this part moves only with less eager JS (§D).

### AC7: 9.30 MB → 7.29 MB; 6.8 MB needs the shared-module graph broken

`app/(app)/ai-models.tsx` imported the super-admin model catalog statically, and
that screen is also a route of its own, so Metro hoisted it — and
`ModelsCard`, `EmailSettingsTab`, `WorkspaceAccessTab` — into `__common` for
every boot. It is now `lazy()`.

| | start of card | now |
|---|---:|---:|
| `__common` | 9,303,016 B (9.30 MB) | **7,644,414 B (7.29 MB)** |
| web eager set | 12,155,905 B (11.59 MB) | **~10.0 MB** |
| mapped modules in `__common` | — | 3,201 |

What is left, by source-map attribution of `__common` alone:

| module | bytes | why it is in `__common` |
|---|---:|---|
| `ai/dist/index.mjs` + `@ai-sdk/*` | ~404 KB | `ChatPanel` needs `DefaultChatTransport`; `packages/sdk`'s barrel re-exports its LLM provider |
| `posthog-react-native` + `@posthog/core` | 44 KB | the shell's analytics provider wraps every screen (Planner estimated ~200 KB; measured 44 KB) |
| `@mediapipe/tasks-vision` | 134 KB | `@livekit/track-processors` → `huddle-camera-effects` → `huddle-room`, folded in because `huddle-media` (a `__common` module) dynamically imports `huddle-room` — Metro inlines a dynamic import written inside `__common` |
| `components/analytics/SharedAnalytics` | 59 KB | imported by 4+ admin routes, so shared-by-two-routes hoists it |
| `app/(app)/settings.tsx` + `app/(admin)/admin/settings.tsx` | 112 KB | more than one route reaches each |

`__common` is the shared chunk: a module used by two route chunks lands there,
so the remaining ~0.5 MB is not a stale import to delete but the cost of sharing
screens and SDK barrels across routes. Getting under 6.8 MB means moving the
huddle media factory behind an async boundary that is *not itself in
`__common`* (a registration seam mounted by the huddle host, not a line edit),
and doing the same for the admin analytics screens. Both are plumbing changes
with real regression surface (huddles, admin analytics), so they are left as a
measured table rather than rushed.
