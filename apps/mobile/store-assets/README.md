# Store assets

The App Store and Google Play screenshot set: dark slides, a two-line sentence-case
headline in Skema Pro Display (the app's own display face), and **one real screenshot
of the shipped app** per slide. Same headlines, same order and same look on both stores.

```
bun run store-assets                      # render every slide from captures/
bun run store-assets --ios-6.9 --play-phone   # one or two devices
bun run store-assets --smoke              # slide 1 + feature graphic only (frame edit)
```

Input is `captures/<device>/<slide id>.png` — native simulator/emulator screenshots.
Output is `out/<device>/NN.png` in store order, plus `out/play/feature-graphic.png`.
`render.ts` refuses to write a set when a capture is missing; there is no mock-up
fallback, because Apple 2.3.3 and Play both require the screenshots to show the app.

## Sizes

| folder | store slot | size |
|---|---|---|
| `out/ios-6.9` | App Store, 6.9″ iPhone | 1290 × 2796 |
| `out/ipad-13` | App Store, 13″ iPad | 2064 × 2752 |
| `out/play-phone` | Play, phone | 1080 × 1920 |
| `out/play/feature-graphic.png` | Play feature graphic | 1024 × 500 |

App Store takes up to 10 per device, Play up to 8 phone screenshots. `store-assets.test.ts`
checks those sizes and limits, and that a rendered `out/` folder is complete.

## The slides

Order is `storeOrder` in `slides.json`; both stores use the same eight.

| # | Slide | Headline | What the capture shows | Component |
|---|---|---|---|---|
| 1 | `hero` | — | No phone: the rendered 3D buddy on the slide's own background | `assets/buddy/classic/*.webp` (same art) |
| 2 | `build` | Build apps\just by asking | Personal chat: the ask, the tool rows folded into "Worked for 2m 14s", the reply that says the page is built | `components/chat/ChatPanel.tsx`, `chat/turns/WorkGroup.tsx`, `chat/MarkdownText.tsx` |
| 3 | `week` | Your whole week,\nsorted in one ask | Agent reply with the week as a markdown table + real Google Calendar tool rows | `chat/MarkdownText.tsx`, `chat/ToolCallDisplay.tsx` |
| 4 | `receipt` | Snap a receipt.\nIt's filed. | User message with a photo attachment, then the table/Markdown reply and its Sheets tool row | `chat/ChatPanel.tsx`, `chat/MarkdownText.tsx` |
| 5 | `trip` | Plan the trip.\nSkip the 40 tabs. | Itinerary in markdown and the city image under it | `chat/turns/messageParts.ts` (image part), `chat/MarkdownText.tsx` |
| 6 | `numbers` | Know your numbers\nbefore coffee | Last week's numbers as a markdown table + the one-line insight | `chat/MarkdownText.tsx` |
| 7 | `leads` | Every lead answered\nin minutes | Agent message, Gmail send + Calendar create tool rows | `chat/ToolCallDisplay.tsx` |
| 8 | `buddy` | Pick the buddy\nthat's you | The "Dress up your Shogo" sheet with the 12 presets, from a chat's header buddy | `components/personal/BuddyLookSheet.tsx`, `island/buddy/BuddyCustomizer.tsx` |

### Not in the set yet

`slides.json` keeps these three with the reason; they come back when the seed can
produce the screen honestly.

- `approve` — the drafted-email card (`components/team-chat/EmailCard.tsx`) renders
  `blocks.email` from the mail API, so it needs a seeded mailbox and domain. Until
  then a capture would be a mock-up of an email card.
- `connect` — Settings → Integrations needs the demo workspace's real connection
  rows; faking the connected state is exactly what the old listing was criticised for.
- `voice` — dictation only reads in a still mid-utterance, which needs microphone
  input on the simulator.

**Spare:** `wake` ("Wake up to finished work") carries `spare: true` and is not in
`storeOrder`. It lost its slot to the buddy picker — week and numbers already show a
markdown table — and its chat is still seeded, so putting it back is a `storeOrder`
edit alone.

## Re-shooting (after any UI change)

1. `gh workflow run store-captures.yml -f devices=all` (or `-f devices=ios`).
   It builds a capture binary against a throwaway local-mode stack
   (`scripts/ci/store-captures.sh`), seeds the demo workspace, and runs
   `.maestro/store-captures.yaml` on an iPhone 15 Pro Max, an iPad Pro 13″ and an
   Android emulator, each opening every slide by deep link.
2. Download the `captures-<device>` artifacts into `apps/mobile/store-assets/captures/<device>/`
   (`captures/` is gitignored — only the rendered `out/` is committed).
3. `bun run store-assets`, then commit `out/`.

## The demo workspace

`seed.ts` writes everything through the app's own API, so the slides show rows the
product really creates. All of it is fictional: Priya, Dana Kim, Harbor Dental,
Lucia's café, Still Point Yoga.

```
SHOGO_LOCAL_MODE=true bun run api:dev          # a local stack on :8002
bun run store-assets:seed                      # STORE_SEED_API, STORE_SEED_OUT
```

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
