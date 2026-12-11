// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Regenerate `apps/api/src/config/hosting-ip-ranges.generated.ts`.
 *
 *   bun scripts/generate-hosting-ip-ranges.ts
 *
 * Source: iptoasn.com's `ip2asn` tables (public domain, rebuilt hourly), which
 * map every routed address block to the ASN that announces it. We keep the
 * blocks of the big VPS / cloud providers, so `isHostingIp` can say that a
 * signup came from a rented server rather than a person's home connection.
 *
 * No per-request call and no paid API: the ranges are a committed file, the
 * same pattern as `disposable-domains.generated.ts`.
 *
 * ASNs: DigitalOcean, Akamai/Linode, IONOS, Hetzner, OVH, Vultr, AWS, Google,
 * Microsoft Azure, Oracle Cloud, Contabo. `US-ONLY` providers that rent
 * single IPs (e.g. a bare residential proxy) are deliberately absent: home
 * broadband carries the same weight whether or not a proxy is in front of it,
 * and a proxy is already covered by the IP/device link check.
 */

import { gunzipSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

interface Provider {
  asn: number
  name: string
}

export const HOSTING_IP_PROVIDERS: readonly Provider[] = [
  { asn: 14061, name: 'DigitalOcean' },
  { asn: 63949, name: 'Akamai / Linode' },
  { asn: 8560, name: 'IONOS' },
  { asn: 24940, name: 'Hetzner' },
  { asn: 16276, name: 'OVH' },
  { asn: 20473, name: 'Vultr' },
  { asn: 16509, name: 'AWS' },
  { asn: 14618, name: 'AWS (us-east-1)' },
  { asn: 15169, name: 'Google' },
  { asn: 396982, name: 'Google Cloud' },
  { asn: 8075, name: 'Microsoft Azure' },
  { asn: 31898, name: 'Oracle Cloud' },
  { asn: 51167, name: 'Contabo' },
]

const SOURCES = {
  v4: 'https://iptoasn.com/data/ip2asn-v4.tsv.gz',
  v6: 'https://iptoasn.com/data/ip2asn-v6.tsv.gz',
} as const

const OUTPUT = 'apps/api/src/config/hosting-ip-ranges.generated.ts'

async function fetchTsv(url: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`)
  const gz = new Uint8Array(await res.arrayBuffer())
  return gunzipSync(gz).toString('utf8')
}

interface Block {
  start: bigint
  end: bigint
}

function parseV4(ip: string): bigint {
  const parts = ip.split('.').map(Number)
  return parts.reduce((acc, part) => (acc << 8n) + BigInt(part), 0n)
}

function parseV6(ip: string): bigint {
  const [head, tail] = ip.split('::')
  const h = head ? head.split(':') : []
  const t = tail === undefined ? [] : tail ? tail.split(':') : []
  const missing = 8 - h.length - t.length
  const groups = [...h, ...Array(ip.includes('::') ? missing : 0).fill('0'), ...t]
  return groups.reduce((acc, group) => (acc << 16n) + BigInt(parseInt(group || '0', 16)), 0n)
}

/** Every (start, end) row this repo treats as a hosted network. */
function collectBlocks(tsv: string, version: 4 | 6): Block[] {
  const wanted = new Set(HOSTING_IP_PROVIDERS.map((p) => p.asn))
  const blocks: Block[] = []
  for (const line of tsv.split('\n')) {
    if (!line) continue
    const [start, end, asn] = line.split('\t')
    if (!start || !end || !asn) continue
    if (!wanted.has(Number(asn))) continue
    const parse = version === 4 ? parseV4 : parseV6
    try {
      blocks.push({ start: parse(start), end: parse(end) })
    } catch {
      // A malformed row is not worth failing the build over.
    }
  }
  return blocks
}

/** The smallest list of CIDR prefixes that covers exactly [start, end]. */
function toCidrs(block: Block, version: 4 | 6): string[] {
  const bits = BigInt(version === 4 ? 32 : 128)
  const max = (1n << bits) - 1n
  const out: string[] = []
  let start = block.start
  let end = block.end
  while (start <= end && start <= max) {
    // Largest aligned block that still fits under `end`.
    let size = 1n
    let sizeBits = 0n
    while (sizeBits < bits) {
      const next = size << 1n
      if ((start & (next - 1n)) !== 0n) break
      if (start + next - 1n > end) break
      size = next
      sizeBits++
    }
    out.push(`${formatIp(start, version)}/${Number(bits - sizeBits)}`)
    start += size
  }
  return out
}

function formatIp(value: bigint, version: 4 | 6): string {
  if (version === 4) {
    return [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 0xffn)).join('.')
  }
  const groups: string[] = []
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(((value >> shift) & 0xffffn).toString(16))
  }
  return groups.join(':')
}

/** Sorted, de-duplicated CIDR list. */
function cidrList(blocks: Block[], version: 4 | 6): string[] {
  const all = new Set<string>()
  for (const block of blocks) {
    for (const cidr of toCidrs(block, version)) all.add(cidr)
  }
  const toBig = version === 4 ? parseV4 : parseV6
  return [...all].sort((a, b) => {
    const [aStart, aBits] = a.split('/')
    const [bStart, bBits] = b.split('/')
    const delta = toBig(aStart) - toBig(bStart)
    if (delta !== 0n) return delta < 0n ? -1 : 1
    return Number(aBits) - Number(bBits)
  })
}

function emit(name: string, cidrs: string[]): string {
  return `export const ${name}: readonly string[] = \`\n${cidrs.join('\n')}\n\`.trim().split('\\n')\n`
}

async function main() {
  const [v4Tsv, v6Tsv] = await Promise.all([fetchTsv(SOURCES.v4), fetchTsv(SOURCES.v6)])
  const v4 = cidrList(collectBlocks(v4Tsv, 4), 4)
  const v6 = cidrList(collectBlocks(v6Tsv, 6), 6)

  const file = [
    '// SPDX-License-Identifier: AGPL-3.0-or-later',
    '// Copyright (C) 2026 Shogo Technologies, Inc.',
    '/**',
    ' * Hosting / VPS provider address ranges. GENERATED — do not edit by hand.',
    ' *',
    ' *   bun scripts/generate-hosting-ip-ranges.ts',
    ' *',
    ' * Source: iptoasn.com `ip2asn` tables (public domain), filtered to the ASNs',
    ' * in the generator. Read with `isHostingIp` in `config/hosting-ip.ts`.',
    ' */',
    '',
    `export const HOSTING_IP_RANGES_GENERATED_AT = ${JSON.stringify(new Date().toISOString())}`,
    '',
    emit('HOSTING_IPV4_RANGES', v4),
    emit('HOSTING_IPV6_RANGES', v6),
  ].join('\n')

  writeFileSync(OUTPUT, file)
  console.log(`${OUTPUT}: ${v4.length} IPv4 + ${v6.length} IPv6 ranges`)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
