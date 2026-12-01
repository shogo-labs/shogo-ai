# Store assets

The App Store and Google Play screenshot set: dark slides, a two-line sentence-case
headline in Skema Pro Display (the app's own display face), and **one real screenshot
of the shipped app** per slide. Same headlines, same order and same look on both stores.

```
bun run store-assets:web       # expo export --platform web → apps/mobile/dist
bun run store-assets:seed      # seed the demo chats (needs a local-mode API)
bun run store-assets:capture   # Playwright → captures/<device>/<slide>.png
bun run store-assets           # render.ts → out/<device>/NN.png
```

Or all four in one go: `bash scripts/ci/store-captures.sh` (it boots its own
throwaway local-mode stack; `STORE_CAPTURES_STACK=0` reuses one on `:8002`).
In CI: `gh workflow run store-captures.yml -f devices=all` — ubuntu, no Xcode.

## Why the web build

The captures come from `expo export --platform web` driven by Playwright in
Chromium. That is the same React Native components (`react-native-web`) the native
app renders, and it means the set can be re-shot anywhere — an agent checkout, an
ubuntu runner — instead of only on a Mac with simulators. `capture.ts` opens each
slide's seeded chat at the device's exact store viewport, asserts the slide's own
text is on screen, asserts no web-only UI is, and only then shoots.

Each slide is reached by its deep link (`/agent?chatSessionId=<id>&workspace=<id>`)
on a browser that has never signed in — the link a team-chat card or DM opens. The
capture run does not prime the session first: the app signs a cold browser in by
itself, and `hooks/useWorkspaceParamAdoption` waits for that session before asking
for the workspace list (a request made earlier 401s, and that failure could leave
a slide on an empty shell — SHO-645). A slide that lands on the wrong screen fails
the run rather than being retried away.

## Sizes

Each device's viewport is the store's screen size **minus its status bar**; the
frame draws a plain status bar (`9:41`, signal, wifi, battery, no carrier) in that
gap and nothing else. The bar's colour is sampled from the capture's top row, so
the app's background runs behind it with no seam.

| folder | store slot | screen | status bar | captured viewport |
|---|---|---|---|---|
| `out/ios-6.9` | App Store, 6.9″ iPhone | 1290 × 2796 | 177 px | 430 × 873 @3× |
| `out/ipad-13` | App Store, 13″ iPad | 2064 × 2752 | 48 px | 1032 × 1352 @2× |
| `out/play-phone` | Play, phone | 1080 × 1920 | 60 px | 432 × 744 @2.5× |
| `out/play/feature-graphic.png` | Play feature graphic | 1024 × 500 | — | drawn |
| `contact/<device>.png` | review strip, every slide in one row | not an upload | — | from `out/` |

App Store takes up to 10 per device, Play up to 8 phone screenshots.
`store-assets.test.ts` checks those sizes and limits, the captured viewport math,
and that `captures/`, `out/` and `contact/` hold a complete set at the exact
sizes.

## The slides

Order is `storeOrder` in `slides.json`; both stores use the same eight.

| # | Slide | Headline | What the capture shows | Component |
|---|---|---|---|---|
| 1 | `hero` | — | No phone: the rendered 3D buddy on the slide's own background | `assets/buddy/classic/*.webp` (same art) |
| 2 | `build` | Build apps\just by asking | Personal chat: the ask, the tool rows folded into "Worked for 2m 14s", the reply that says the page is built | `components/chat/ChatPanel.tsx`, `chat/turns/WorkGroup.tsx`, `chat/MarkdownText.tsx` |
| 3 | `week` | Your whole week,\nsorted in one ask | Agent reply with the week as a markdown table + expanded Google Calendar rows | `chat/MarkdownText.tsx`, `chat/ToolCallDisplay.tsx` |
| 4 | `receipt` | Snap a receipt.\nIt's filed. | User message with a photo attachment, then the reply and its expanded Sheets row | `chat/ChatPanel.tsx`, `chat/MarkdownText.tsx` |
| 5 | `trip` | Plan the trip.\nSkip the 40 tabs. | Itinerary in markdown and the city image under it | `chat/turns/messageParts.ts` (image part), `chat/MarkdownText.tsx` |
| 6 | `numbers` | Know your numbers\nbefore coffee | Last week's numbers as a markdown table + the one-line insight | `chat/MarkdownText.tsx` |
| 7 | `leads` | Every lead answered\nin minutes | Agent message, expanded Gmail send + Calendar create rows | `chat/ToolCallDisplay.tsx` |
| 8 | `buddy` | Pick the buddy\nthat's you | The "Dress up your Shogo" sheet with the 12 presets, from a chat's header buddy | `components/personal/BuddyLookSheet.tsx`, `island/buddy/BuddyCustomizer.tsx` |

Every slide in `storeOrder` carries `expect` — the text the capture waits for and
fails on. A slide reached by a click says how (`open`, plus the chat it opens
over); the sheet's own title is what proves the click worked.

### Not in the set yet

`slides.json` keeps these three with the reason; they come back when the seed can
produce the screen honestly.

- `approve` — the drafted-email card (`components/team-chat/EmailCard.tsx`) renders
  `blocks.email` from the mail API, so it needs a seeded mailbox and domain. Until
  then a capture would be a mock-up of an email card.
- `connect` — Settings → Integrations needs the demo workspace's real connection
  rows; faking the connected state is exactly what the old listing was criticised for.
- `voice` — dictation only reads in a still mid-utterance, which needs a microphone.
  The voice-mode overlay itself is web-only, so it can never appear in a capture.

**Spare:** `wake` ("Wake up to finished work") carries `spare: true` and is not in
`storeOrder`. It lost its slot to the buddy picker — week and numbers already show a
markdown table — and its chat is still seeded, so putting it back is a `storeOrder`
edit alone.

## What the web build could add that the phone does not

`capture.ts` fails a slide if any of these is on screen (`WEB_ONLY_UI`), and each
branch below was checked per slide:

- `ChatInput.tsx` — `ezAvailable` (`Platform.OS === "web" && features.ezMode`): the
  EZ voice-mode toggle and `EzModeChatPanel.web.tsx` ("Tap to talk", "Exit EZ Mode",
  "Peek at technical chat"). Absent on every capture.
- `ChatInput.tsx` — web-only paste/drop listeners and the DOM context menu: input
  handling, no pixels.
- `ChatPanel.tsx` — `measureSurfaceBottom` and the keyboard surface logic are
  native-only (`Platform.OS !== "web"`), so the transcript is laid out the same.
- `MobileWorkspaceShell.tsx` — `window.confirm` for delete, web context menus and
  project routing params: interactions, no pixels.
- `BuddyLookSheet.tsx` / `BuddyCustomizer.tsx` — no `Platform` branches at all: the
  sheet is the same component tree on both, which is why slide 8 ships.
- Install/desktop banners (`InstancePicker.tsx`, "Install Shogo Desktop") — not
  rendered in a plain browser context; asserted absent anyway.
- Browser scrollbars — hidden by a stylesheet the capture injects, since a
  scrollbar is not part of the app.

## Re-shooting (after any UI change)

1. `gh workflow run store-captures.yml -f devices=all` (or `-f devices=ios|ipad|play`),
   or locally `bash scripts/ci/store-captures.sh`.
2. Download the `store-captures` artifact, or use what the script wrote in place:
   `apps/mobile/store-assets/captures/<device>/`, `out/` and `contact/`.
3. Commit all three. `captures/` is committed on purpose — it is the input `out/`
   is rendered from, so a reviewer can re-render and diff — and `contact/` is the
   strip that review is done from, so it has to be the same run.
4. Post the contact sheet in the card thread before the card goes to review.

## The demo workspace

`seed.ts` writes everything through the app's own API, so the slides show rows the
product really creates. All of it is fictional: Priya, Dana Kim, Harbor Dental,
Lucia's café, Still Point Yoga.

```
SHOGO_LOCAL_MODE=true API_PORT=8002 bun --conditions=development apps/api/src/entry.ts
STORE_SEED_API=http://localhost:8002 bun run store-assets:seed
```

It also prints `browserState` — the first-run flags the app keeps per device
(AsyncStorage → localStorage on web), such as the one-time "Hi, I'm Shogo" personal
welcome card, keyed by workspace. `capture.ts` writes those into a fresh browser
context, so no saved browser profile is needed and nothing is clicked through.

The two photos in `seed-assets/` go into a message as a data URL — the storage form
`messageParts.ts` already renders as a chat image. Nothing else is invented: every
tool row is a real tool part of the shape the runtime writes, and the "Worked for …"
line comes from the same `data-turn-timing` part a live turn persists.

## Upload

Manual by default (Russell's call in the SHO-645 thread). No automation is wired up.

1. App Store Connect → the app → the 6.9″ and 13″ screenshot slots: upload `out/ios-6.9/01…08`
   and `out/ipad-13/01…08`. Biggest-first display order matches the numbering.
2. Play Console → Store listing → Phone screenshots: `out/play-phone/01…08`;
   Feature graphic: `out/play/feature-graphic.png`.
3. Check both listings side by side: same headlines, same order, sentence case, and
   the only orange in frame is the buddy and the logo.
