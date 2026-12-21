// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `:id` path-segment parsing shared by the generated route files.
 *
 * A by-id route reads the raw segment from the path, and Prisma refuses a
 * string for an `Int` or `BigInt` key — the request used to reach Prisma as
 * `{ where: { id: "12" } }` and answer 500. These helpers emit the parse step
 * once, for the routes generator and the admin routes generator alike, so the
 * two can never drift.
 */

import type { PrismaModel } from './prisma-generator'
import { getIdField } from './prisma-generator'

/** How a by-id route turns the `:id` segment into the key Prisma expects. */
export type IdParseKind = 'number' | 'bigint' | 'string'

/**
 * The parse kind for a model's primary key.
 *
 * `String` (and every non-numeric key) needs no parse: the raw segment is the
 * key. `Int` and `BigInt` do.
 */
export function getIdParseKind(model: PrismaModel): IdParseKind {
  const type = getIdField(model)?.type
  if (type === 'Int') return 'number'
  if (type === 'BigInt') return 'bigint'
  return 'string'
}

/** The generated function that parses `:id` for a kind (none for `string`). */
function parseFnName(kind: IdParseKind): string | null {
  if (kind === 'number') return 'parseId'
  if (kind === 'bigint') return 'parseBigIntId'
  return null
}

/**
 * Emit the parse helpers a file needs, one per distinct non-string kind.
 *
 * A file that covers several models (the admin routes) may need both: `Int`
 * keys get `parseId`, `BigInt` keys get `parseBigIntId`, because a single
 * function cannot return a type Prisma accepts for both columns.
 */
export function parseIdHelperLines(kinds: Iterable<IdParseKind>): string[] {
  const needed = new Set(kinds)
  const lines: string[] = []
  if (needed.has('number')) {
    lines.push(
      'function parseId(raw: string): number | null {',
      '  if (!/^[0-9]+$/.test(raw)) return null',
      '  const id = Number(raw)',
      '  return Number.isSafeInteger(id) ? id : null',
      '}',
      '',
    )
  }
  if (needed.has('bigint')) {
    lines.push(
      'function parseBigIntId(raw: string): bigint | null {',
      '  if (!/^[0-9]+$/.test(raw)) return null',
      '  return BigInt(raw)',
      '}',
      '',
    )
  }
  return lines
}

/**
 * The lines a by-id handler needs to resolve `id` (and answer 400 when the
 * segment is not a whole number). String-keyed output stays the single raw
 * `const id = c.req.param("id")` line it has always been.
 */
export function idParamLines(modelName: string, kind: IdParseKind): string[] {
  const fn = parseFnName(kind)
  if (!fn) return ['      const id = c.req.param("id")']
  return [
    `      const id = ${fn}(c.req.param("id"))`,
    '      if (id === null) {',
    `        return sendJson(c, { error: { code: "invalid_id", message: "${modelName} id must be a whole number" } }, 400)`,
    '      }',
  ]
}
