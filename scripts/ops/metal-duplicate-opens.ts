// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * How many projects did a metal-agent restart replace with a second VM?
 *
 * SHO-720: a restart starts serving control calls before `adopt()` has
 * re-attached the microVMs that survived it. An `/assign` served in that window
 * cold-boots a SECOND VM for the key from durable storage while `adopt()` adopts
 * the first one; the port forward then follows the new (older) VM and the
 * adopted one is orphaned with whatever it had never saved. Nada App lost 33
 * minutes that way on the v2.7.6 release, and the same shape showed up for three
 * more projects in the same release.
 *
 * This script reads agent logs for a window and lists every key where an
 * `/assign` cold-boot overlapped the adoption of that same key on the same host,
 * with the last durable backup each key reached before the restart — so a
 * release's blast radius is a number in the PR, not a guess.
 *
 * Usage:
 *   bun scripts/ops/metal-duplicate-opens.ts --file metal-agent.log [--file …]
 *   bun scripts/ops/metal-duplicate-opens.ts --journal --since "2026-12-12 05:00" --until "2026-12-12 07:00"
 *     (--journal runs `journalctl -u metal-agent …`; pass --unit to change the unit)
 *   … --window 600 --json
 *
 * Reading a log from stdin: `--file -`.
 */

const ISO_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?/
const JOURNAL_RE = /^([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}:\d{2}:\d{2})/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export interface LogLine {
  /** Epoch ms from the line's timestamp, or null when it carries none. */
  at: number | null
  text: string
}

export interface DuplicateOpen {
  key: string
  /** When adopt() reported adopting this key. */
  adoptedAt: number | null
  /** When the cold-boot open finished. */
  openedAt: number | null
  /** The `stale=` reason the open reported (what it restored from instead). */
  staleReason?: string
  /** Last durable backup this key reached before the restart, if the log says. */
  lastBackupAt: number | null
  adoptLine: string
  openLine: string
  /** The forward re-point that orphaned the adopted VM, if logged. */
  repointLine?: string
}

/** `[pool] adopted 47 live microVM(s) across restart: k1, k2, …` (and its sibling shapes). */
const ADOPT_RE = /adopted \d+ live (?:micro)?VM\(s\)(?: across restart)?: (.*)$/
/** `[pool] opened <key> mode=assigned stale=member_data …`. */
const OPEN_RE = /\[pool\] opened (\S+) mode=(\S+)(.*)$/
const STALE_RE = /\bstale=([^\s]+)/
/** `[fwd] reconcile: <key> forward points at A, VM is B — re-pointing`. */
const REPOINT_RE = /\[fwd\] reconcile: (\S+) forward points at \S+, VM is \S+ .*re-pointing/
/** A source or member backup that landed: `[pool] saved source backup for <key>` / member. */
const SAVED_SOURCE_RE = /\[pool\] saved source backup for (\S+)/
const SAVED_MEMBER_RE = /\[pool\] saved workspace member backup for (\S+)/

function parseStamp(line: string, now = new Date()): number | null {
  const iso = ISO_RE.exec(line)
  if (iso) return Date.parse(`${iso[1]}T${iso[2]}Z`)
  const j = JOURNAL_RE.exec(line)
  if (j) {
    const month = MONTHS.indexOf(j[1])
    if (month >= 0) {
      // journald prints no year; use the current one unless that lands in the future.
      let year = now.getUTCFullYear()
      let at = Date.parse(`${year}-${String(month + 1).padStart(2, '0')}-${j[2].padStart(2, '0')}T${j[3]}Z`)
      if (Number.isFinite(at) && at - now.getTime() > 24 * 60 * 60_000) {
        at = Date.parse(`${year - 1}-${String(month + 1).padStart(2, '0')}-${j[2].padStart(2, '0')}T${j[3]}Z`)
      }
      return Number.isFinite(at) ? at : null
    }
  }
  return null
}

export function parseLog(text: string, now = new Date()): LogLine[] {
  return text
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((text) => ({ at: parseStamp(text, now), text }))
}

/**
 * Every key a cold boot was started for while the same host was adopting that
 * key's live VM — i.e. every place this race could have orphaned a running VM.
 * An open counts as a cold boot when it reports a `stale=` reason (it had to
 * restore from durable storage rather than hand back the running VM).
 */
export function findDuplicateOpens(lines: LogLine[], windowMs = 10 * 60_000): DuplicateOpen[] {
  interface Adopt {
    at: number | null
    keys: Set<string>
    line: string
  }
  interface Open {
    key: string
    at: number | null
    stale?: string
    line: string
  }

  const adopts: Adopt[] = []
  const opens: Open[] = []
  const repoints: Array<{ key: string; at: number | null; line: string }> = []
  const backups: Array<{ key: string; at: number | null }> = []

  for (const line of lines) {
    const savedMember = SAVED_MEMBER_RE.exec(line.text)
    if (savedMember) {
      backups.push({ key: savedMember[1], at: line.at })
      continue
    }
    const savedSource = SAVED_SOURCE_RE.exec(line.text)
    if (savedSource) {
      backups.push({ key: savedSource[1], at: line.at })
      continue
    }

    const adopted = ADOPT_RE.exec(line.text)
    if (adopted) {
      adopts.push({
        at: line.at,
        keys: new Set(
          adopted[1]
            .split(',')
            .map((k) => k.trim())
            .filter((k) => k.length > 0),
        ),
        line: line.text.trim(),
      })
      continue
    }

    const opened = OPEN_RE.exec(line.text)
    if (opened) {
      opens.push({ key: opened[1], at: line.at, stale: STALE_RE.exec(opened[3])?.[1], line: line.text.trim() })
      continue
    }

    const repoint = REPOINT_RE.exec(line.text)
    if (repoint) repoints.push({ key: repoint[1], at: line.at, line: line.text.trim() })
  }

  // The open is logged BEFORE the adopt line — that is the race, not an edge
  // case: /assign was served at 06:03:50 and adopt() finished at 06:03:56. So
  // every open is matched against every adopt, inside the window, in either
  // order.
  const out: DuplicateOpen[] = []
  for (const open of opens) {
    // Only a cold boot can stand in for the running VM: an open with no
    // `stale=` handed the adopted VM back (`reused`).
    if (!open.stale) continue
    const adopt = adopts.find(
      (a) =>
        a.keys.has(open.key) &&
        (open.at == null || a.at == null ? true : Math.abs(open.at - a.at) <= windowMs),
    )
    if (!adopt) continue

    const lastBackupAt =
      backups
        .filter((b) => b.key === open.key && (b.at == null || adopt.at == null || b.at <= adopt.at))
        .reduce<number | null>((latest, b) => {
          if (b.at == null) return latest
          return latest == null || b.at > latest ? b.at : latest
        }, null) ?? null

    const repointLine = repoints.find((r) => r.key === open.key)?.line
    out.push({
      key: open.key,
      adoptedAt: adopt.at,
      openedAt: open.at,
      staleReason: open.stale,
      lastBackupAt,
      adoptLine: adopt.line,
      openLine: open.line,
      ...(repointLine ? { repointLine } : {}),
    })
  }
  return out
}

function fmt(at: number | null): string {
  return at == null ? '?' : new Date(at).toISOString().replace('T', ' ').replace('.000Z', 'Z')
}

function gapBetween(adoptedAt: number | null, openedAt: number | null): string {
  if (adoptedAt == null || openedAt == null) return ''
  const ms = openedAt - adoptedAt
  const secs = Math.abs(ms) / 1000
  const shown = secs < 120 ? `${Math.round(secs)}s` : `${Math.round(secs / 60)}m`
  return `${shown} ${ms >= 0 ? 'after' : 'before'} adoption finished`
}

async function readInputs(files: string[]): Promise<string> {
  const chunks: string[] = []
  for (const file of files) {
    if (file === '-') {
      chunks.push(await new Response(Bun.stdin.stream()).text())
    } else {
      chunks.push(await Bun.file(file).text())
    }
  }
  return chunks.join('\n')
}

function usage(): never {
  console.error(
    'usage: bun scripts/ops/metal-duplicate-opens.ts --file <log> [--file -] [--window <seconds>] [--json]\n' +
      '       bun scripts/ops/metal-duplicate-opens.ts --journal [--since <when>] [--until <when>] [--unit metal-agent]',
  )
  process.exit(2)
}

async function main(argv: string[]): Promise<void> {
  const files: string[] = []
  let fromJournal = false
  let since: string | undefined
  let until: string | undefined
  let unit = 'metal-agent'
  let windowMs = 10 * 60_000
  let asJson = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--file':
        files.push(argv[++i] ?? '')
        break
      case '--journal':
        fromJournal = true
        break
      case '--since':
        since = argv[++i]
        break
      case '--until':
        until = argv[++i]
        break
      case '--unit':
        unit = argv[++i] ?? unit
        break
      case '--window':
        windowMs = Math.max(0, Number(argv[++i] ?? '600')) * 1000
        break
      case '--json':
        asJson = true
        break
      default:
        if (arg.startsWith('-')) usage()
        files.push(arg)
    }
  }

  let text: string
  if (fromJournal) {
    const args = ['journalctl', '-u', unit, '--no-pager', '-o', 'short-iso']
    if (since) args.push('--since', since)
    if (until) args.push('--until', until)
    const proc = Bun.spawnSync(args)
    if (proc.exitCode !== 0) {
      console.error(`journalctl failed: ${proc.stderr.toString().trim().slice(0, 400)}`)
      process.exit(1)
    }
    text = proc.stdout.toString()
  } else if (files.length) {
    text = await readInputs(files)
  } else {
    usage()
  }

  const dupes = findDuplicateOpens(parseLog(text), windowMs)
  if (asJson) {
    console.log(JSON.stringify({ windowMs, duplicates: dupes }, null, 2))
    return
  }
  if (!dupes.length) {
    console.log('No duplicate opens: no cold boot overlapped adoption of its own key in this window.')
    return
  }
  console.log(`${dupes.length} key(s) cold-booted while their live VM was being adopted:\n`)
  for (const d of dupes) {
    console.log(`  ${d.key}`)
    console.log(`    adopted at        ${fmt(d.adoptedAt)}`)
    console.log(`    cold-booted at    ${fmt(d.openedAt)}  (${gapBetween(d.adoptedAt, d.openedAt)}, stale=${d.staleReason})`)
    console.log(`    last backup before ${fmt(d.lastBackupAt)}`)
    if (d.repointLine) console.log(`    orphaned:         ${d.repointLine}`)
  }
  console.log(
    '\nEvery key above may have lost the work its adopted VM had not saved. ' +
      'Check each one against its durable backup before assuming the newer tree is right.',
  )
}

if (import.meta.main) {
  await main(process.argv.slice(2))
}
