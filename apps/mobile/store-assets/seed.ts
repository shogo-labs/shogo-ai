// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Seed the demo content the store captures show.
 *
 *   STORE_SEED_API=http://localhost:8002 bun run store-assets:seed
 *
 * Writes one personal-workspace chat per slide through the app's own API (so
 * every row is a row the product really creates: session, messages, message
 * `parts`), then prints `{ chats: { <slide id>: <chatSessionId> } }` — the
 * capture run opens each chat by deep link.
 *
 * First-run state is seeded too, not clicked through: the app keeps its
 * per-device flags in AsyncStorage (localStorage on web), so `browserState` in
 * the printed payload holds the entries a returning user would already have —
 * the "Hi, I'm Shogo" welcome card, keyed by workspace. `capture.ts` writes
 * them into a fresh browser context verbatim.
 *
 * Everything is fictional (Priya, Dana Kim, Harbor Dental, Lucia's). The two
 * photos are the only binary inputs: they sit in `seed-assets/` and go into the
 * message as a data URL, which is the storage form the app already renders for
 * an attached image (see `messageParts.ts`: a `file` part with an image media
 * type becomes a chat image).
 *
 * SDK note: nothing here imports apps/api. Launching the local stack is the
 * workflow's job (see .github/workflows/store-captures.yml) — this script only
 * needs the API's URL, so it can seed a local or a cloud stack equally.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const API = (process.env.STORE_SEED_API ?? 'http://localhost:8002').replace(/\/$/, '')
const SEED_ASSETS = join(HERE, 'seed-assets')

/** Chat titles are also the on-screen names, so they must read like a person's chats. */
interface SlideSeed {
  id: string
  title: string
  messages: Array<{ role: 'user' | 'assistant'; text: string; parts?: unknown[] }>
}

/** A fixed epoch keeps the seeded transcript byte-identical between runs. */
const TURN_EPOCH = Date.UTC(2026, 11, 1, 9, 0, 0)

const timing = (startedAt: number, seconds: number) => ({
  type: 'data-turn-timing',
  data: { startedAt, completedAt: startedAt + seconds * 1000 },
})

const tool = (name: string, input: Record<string, unknown>, output: string, toolCallId: string) => ({
  type: 'dynamic-tool',
  toolName: name,
  toolCallId,
  state: 'output-available',
  input,
  output,
})

const image = (file: string) => {
  const path = join(SEED_ASSETS, file)
  if (!existsSync(path)) throw new Error(`missing seed image ${path} — see seed-assets/README.md`)
  const mediaType = file.endsWith('.png') ? 'image/png' : 'image/jpeg'
  return { type: 'file', url: `data:${mediaType};base64,${readFileSync(path).toString('base64')}`, mediaType }
}

/**
 * The demo chats, exported so a test can hold the visible claims to each other:
 * a reply that says "moved the dentist to Thu 4:30" must not show a table that
 * says 4:00, and the calendar call behind it must not land on a different day.
 */
export const SLIDE_SEEDS: SlideSeed[] = [
  {
    id: 'build',
    title: 'Yoga studio booking page',
    messages: [
      {
        role: 'user',
        text: 'Build a booking page for my yoga studio. Classes Mon–Sat, and take a $10 deposit when someone books.',
      },
      {
        role: 'assistant',
        text:
          '**Still Point Yoga** is built and running.\n\n' +
          '- A weekly schedule — Mon–Sat, 7am and 6pm\n' +
          '- $10 deposits through Stripe, refunded on the day if they show\n' +
          '- A reminder email the night before, and a waitlist when a class fills\n\n' +
          'Open **Preview** to book a class. Say the word and I’ll publish it to stillpoint.shogo.one.',
        parts: [
          timing(TURN_EPOCH, 134),
          tool('write_file', { path: 'src/App.tsx' }, 'Wrote 214 lines', 'call_build_1'),
          tool('write_file', { path: 'src/pages/Schedule.tsx' }, 'Wrote 96 lines', 'call_build_2'),
          tool('exec', { command: 'bun run build' }, 'built in 1.24s', 'call_build_3'),
          tool('exec', { command: 'bun run start --port 5173' }, 'serving on :5173', 'call_build_4'),
        ],
      },
    ],
  },
  {
    id: 'week',
    title: 'My week',
    messages: [
      {
        role: 'user',
        text: 'What does my week look like? Move anything that clashes.',
      },
      {
        role: 'assistant',
        text:
          'Here it is. I moved the dentist to Thu 4:30 — it was sitting on top of the board meeting.\n\n' +
          '| Day | Morning | Afternoon |\n' +
          '|---|---|---|\n' +
          '| Mon | Standup 9:00 | — |\n' +
          '| Tue | Standup 9:00 | Design review 3:00 |\n' +
          '| Wed | Standup 9:00 | 1:1 with Dana 2:00 |\n' +
          '| Thu | Standup 9:00 | Board meeting 3:00 · **Dentist 4:30** |\n' +
          '| Fri | Deep work, no meetings | Investor call 4:00 |\n\n' +
          'Friday is your only open block this week — I left it clear.',
        parts: [
          timing(TURN_EPOCH, 21),
          tool('mcp__googlecalendar__list_events', { timeMin: '2026-12-01', timeMax: '2026-12-08' }, '9 events', 'call_week_1'),
          tool('mcp__googlecalendar__update_event', { event: 'Dentist', start: '2026-12-03T16:30:00' }, 'moved', 'call_week_2'),
        ],
      },
    ],
  },
  {
    id: 'receipt',
    title: 'Client lunch receipt',
    messages: [
      {
        role: 'user',
        text: 'Lunch with the Harbor Dental team. Put it under client meals.',
        parts: [{ type: 'text', text: 'Lunch with the Harbor Dental team. Put it under client meals.' }, image('receipt.jpg')],
      },
      {
        role: 'assistant',
        text:
          'Filed it. **Lucia’s**, $64.20, category *client meals*, paid on the business card.\n\n' +
          'It’s row 148 in **Expenses 2026**. That puts client meals at $412 this month — $88 under budget.',
        parts: [
          timing(TURN_EPOCH, 9),
          tool('mcp__googlesheets__append_row', { sheet: 'Expenses 2026', row: 148 }, 'appended 1 row', 'call_receipt_1'),
        ],
      },
    ],
  },
  {
    id: 'trip',
    title: 'Lisbon long weekend',
    messages: [
      {
        role: 'user',
        text: 'Long weekend in Lisbon, first week of April. Two of us, no early flights.',
      },
      {
        role: 'assistant',
        text:
          '**Fri 3 Apr** — land 14:10, check in at Alfama, dinner at a tasca near the flat.\n\n' +
          '**Sat 4 Apr** — Belém in the morning, LX Factory in the afternoon.\n\n' +
          '**Sun 5 Apr** — train to Sintra, back for a late dinner in Bairro Alto.\n\n' +
          '**Mon 6 Apr** — slow morning, 18:40 flight home.\n\n' +
          'I kept every morning late, as asked. Say go and I’ll book the flat and the Sintra train.',
        parts: [timing(TURN_EPOCH, 47), image('lisbon.jpg')],
      },
    ],
  },
  {
    id: 'numbers',
    title: 'Last week’s numbers',
    messages: [
      {
        role: 'user',
        text: 'How did last week go?',
      },
      {
        role: 'assistant',
        text:
          '| Metric | Last week | Week before |\n|---|---|---|\n' +
          '| Revenue | $18,420 | $16,110 |\n' +
          '| Orders | 212 | 189 |\n' +
          '| Average order | $86.90 | $85.20 |\n' +
          '| Refunds | 3.1% | 2.4% |\n\n' +
          'Friday’s spike came from the newsletter. Refunds are up on the blue mug — I flagged that batch with your supplier.',
        parts: [
          timing(TURN_EPOCH, 16),
          tool('mcp__googlesheets__read_range', { sheet: 'Sales 2026', range: 'A1:D60' }, '60 rows', 'call_numbers_1'),
        ],
      },
    ],
  },
  {
    id: 'leads',
    title: 'New leads',
    messages: [
      {
        role: 'user',
        text: 'Handle whatever comes in from the site while I’m in meetings.',
      },
      {
        role: 'assistant',
        text:
          'Dana Kim from **Harbor Dental** asked for a quote at 9:12 for three offices in January.\n\n' +
          'I replied with your pricing page and the onboarding timeline, and booked Thursday 10:00 for the call. ' +
          'She’s expecting the proposal the day before.',
        parts: [
          timing(TURN_EPOCH, 38),
          tool('mcp__gmail__send_email', { to: 'dana@harbordental.example', subject: 'Pricing for 3 offices' }, 'sent in 1m 48s', 'call_leads_1'),
          tool('mcp__googlecalendar__create_event', { title: 'Harbor Dental — pricing call', start: '2026-12-03T10:00:00' }, 'booked', 'call_leads_2'),
        ],
      },
    ],
  },
  {
    id: 'wake',
    title: 'Overnight',
    messages: [
      {
        role: 'user',
        text: 'Sort out whatever’s waiting overnight and brief me in the morning.',
      },
      {
        role: 'assistant',
        text:
          'Good morning. Here’s the night shift:\n\n' +
          '| Job | Result |\n|---|---|\n' +
          '| Support inbox | 12 answered, 3 need you |\n' +
          '| Design review notes | Summarised, sent to #design |\n' +
          '| Pricing scan | 6 competitors, 2 changed |\n' +
          '| Weekly report | Drafted, waiting for your OK |\n\n' +
          'The three tickets that need you are all refunds over $200. Want to go through them now?',
        parts: [
          timing(TURN_EPOCH, 214),
          tool('mcp__gmail__list_messages', { query: 'in:inbox newer_than:1d' }, '31 messages', 'call_wake_1'),
          tool('mcp__googlesheets__read_range', { sheet: 'Competitors', range: 'A1:F7' }, '6 rows', 'call_wake_2'),
        ],
      },
    ],
  },
]

// ─── tiny HTTP client with a cookie jar ──────────────────────────────────────

const cookies = new Map<string, string>()

async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  for (const raw of res.headers.getSetCookie?.() ?? []) {
    const [pair] = raw.split(';')
    const index = pair.indexOf('=')
    if (index > 0) cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim())
  }
  const text = await res.text()
  let parsed: any = undefined
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = text
  }
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status} ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed)}`)
  }
  return parsed as T
}

async function main() {
  // The local stack seeds the local user and their workspaces on boot, so wait
  // for the API rather than racing it.
  for (let attempt = 1; ; attempt++) {
    try {
      await call('GET', '/api/health')
      break
    } catch (error) {
      if (attempt >= 60) throw error
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  await call('POST', '/api/local/auto-sign-in')
  const { items: workspaces } = await call<{ items: Array<{ id: string; kind: string; name: string }> }>('GET', '/api/workspaces')
  const personal = workspaces.find((w) => w.kind === 'personal')
  if (!personal) throw new Error('no personal workspace — is this stack in local mode?')

  const chats: Record<string, string> = {}
  const now = Date.now()
  for (const [index, slide] of SLIDE_SEEDS.entries()) {
    const { session } = await call<{ session: { id: string } }>('POST', `/api/workspaces/${personal.id}/sessions`, {
      name: slide.title,
      inferredName: slide.title,
    })
    chats[slide.id] = session.id

    let at = now - SLIDE_SEEDS.length * 60_000 + index * 60_000
    for (const message of slide.messages) {
      at += 30_000
      const created = await call<{ data: { id: string } }>('POST', '/api/chat-messages', {
        sessionId: session.id,
        role: message.role,
        content: message.text,
      })
      // `extractOrderedParts` renders only `parts`; `content` is what a search
      // reads. An assistant row therefore needs its prose as a text part too.
      // Everything before the LAST text part folds into the work log, so the
      // prose goes after the tool rows and any image after the prose — a photo
      // that sat before the text would be hidden inside "Worked for …".
      const parts = message.parts
        ? [
            ...message.parts.filter((part: any) => part?.type !== 'file' && part?.type !== 'image'),
            { type: 'text', text: message.text },
            ...message.parts.filter((part: any) => part?.type === 'file' || part?.type === 'image'),
          ]
        : [{ type: 'text', text: message.text }]
      await call('PATCH', `/api/chat-messages/${created.data.id}`, {
        // The API stores parts as a JSON string; it is the same column a live
        // turn writes.
        parts: JSON.stringify(parts),
        // Two rows created in the same second read back in insert order by
        // luck; the transcript needs a definite order.
        createdAt: new Date(at).toISOString(),
        ...(message.role === 'assistant' ? { model: 'auto' } : {}),
      })
    }
    console.log(`[store-assets:seed] ${slide.id.padEnd(8)} ${slide.title} → ${session.id}`)
  }

  const payload = {
    api: API,
    workspaceId: personal.id,
    chats,
    browserState: {
      // What a returning user already has on this device: the personal-space
      // welcome card is one-time and per workspace (useWelcomeMessage). Without
      // it the slides carry an onboarding card that covers the chat.
      [`shogo:personal-shell-welcome-seen:${personal.id}`]: 'true',
    },
  }
  if (process.env.STORE_SEED_OUT) writeFileSync(process.env.STORE_SEED_OUT, `${JSON.stringify(payload, null, 2)}\n`)
  console.log(JSON.stringify(payload))
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(`[store-assets:seed] ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  })
}
