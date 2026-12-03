// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Hono Routes Generator (Per-Model)
 *
 * Generates one route file per Prisma model with CRUD operations.
 */

import type { PrismaModel, PrismaField } from './prisma-generator'
import { toCamelCase, getIdField, getIdTsType, getScalarFields, getRelationFields } from './prisma-generator'
import { GENERATED_FILE_LICENSE_HEADER } from './generated-file-license-header'

// ============================================================================
// Types
// ============================================================================

export interface RouteGeneratorConfig {
  /** Base path for routes (default: '/api') */
  basePath?: string
  /** File extension: 'ts' or 'tsx' (default: 'tsx') */
  fileExtension?: 'ts' | 'tsx'
  /**
   * Prisma enum values by enum name (DMMF `datamodel.enums`).
   *
   * A field of `kind: 'enum'` carries only the enum's NAME, so without this the
   * generator cannot tell a valid member from a typo and emits the field as a
   * pass-through string. With it, the generated route rejects a value that is
   * not a member with a 400 instead of letting Prisma answer 500.
   */
  enums?: { name: string; values: { name: string }[] }[]
}

export interface GeneratedRouteFile {
  /** Model name (e.g., 'Workspace') */
  modelName: string
  /** File name (e.g., 'workspace.routes.ts') */
  fileName: string
  /** Generated code */
  code: string
}

export interface GeneratedHooksFile {
  /** Model name (e.g., 'Workspace') */
  modelName: string
  /** File name (e.g., 'workspace.hooks.ts') */
  fileName: string
  /** Generated code */
  code: string
}

// ============================================================================
// Utilities
// ============================================================================

/**
 * Convert model name to route path (kebab-case, plural)
 */
function toRoutePath(name: string): string {
  const kebab = name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
  // Simple pluralization
  if (kebab.endsWith('y')) return kebab.slice(0, -1) + 'ies'
  if (kebab.endsWith('s') || kebab.endsWith('x') || kebab.endsWith('ch') || kebab.endsWith('sh')) {
    return kebab + 'es'
  }
  return kebab + 's'
}

/**
 * Convert model name to file name (kebab-case)
 */
function toFileName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
}

/**
 * Scalar/enum fields the client is allowed to set on create/update.
 *
 * Excludes the id field when it has a server-generated default (uuid, cuid,
 * autoincrement) — those are managed by the database. An id without a
 * default (e.g. `id String @id`) is still writable so callers can provide
 * an explicit primary key.
 */
function getWritableScalarFields(model: PrismaModel): PrismaField[] {
  return getScalarFields(model).filter(f => !(f.isId && f.hasDefaultValue))
}

/**
 * Render an array of strings as a TS string-literal array literal (`as const`).
 * Used to emit a compile-time-fixed allowlist of field names into the generated
 * route file.
 */
function tsStringArrayLiteral(names: readonly string[]): string {
  if (names.length === 0) return '[] as const'
  const inner = names.map(n => `"${n}"`).join(', ')
  return `[${inner}] as const`
}

/**
 * A plain `string[]` literal. Used where the emitted code calls a *runtime*
 * membership test with a non-literal key (`MODEL_FIELDS.includes(key)`), which
 * `as const` refuses to type-check against a plain `string`.
 */
function tsStringArray(names: readonly string[]): string {
  return `[${names.map(n => `"${n}"`).join(', ')}]`
}

/** The scalar kinds the emitted `coerceWritableValue` knows how to handle. */
type WritableFieldKind =
  | 'string'
  | 'date'
  | 'int'
  | 'float'
  | 'bigint'
  | 'boolean'
  | 'decimal'
  | 'json'
  | 'bytes'
  | 'enum'
  | 'any'

/**
 * Which coercion a writable field needs, from the Prisma field metadata.
 *
 * The allowlist of field NAMES was all the generated routes had, and it says
 * nothing about types: `{ readAt: 1795789274445 }` (what `Date.getTime()` and
 * every JSON client produce) reached Prisma as an Int for a DateTime column and
 * came back a 500. `enum` carries the member list when the DMMF supplied it
 * (`config.enums`), and is otherwise a pass-through string.
 */
function fieldKindFor(field: PrismaField, enums: Map<string, string[]>): { kind: WritableFieldKind; values?: string[] } {
  if (field.kind === 'enum') {
    const values = enums.get(field.type)
    return values && values.length > 0 ? { kind: 'enum', values } : { kind: 'string' }
  }
  switch (field.type) {
    case 'String':
      return { kind: 'string' }
    case 'DateTime':
      return { kind: 'date' }
    case 'Int':
      return { kind: 'int' }
    case 'Float':
      return { kind: 'float' }
    case 'BigInt':
      return { kind: 'bigint' }
    case 'Boolean':
      return { kind: 'boolean' }
    case 'Decimal':
      return { kind: 'decimal' }
    case 'Json':
      return { kind: 'json' }
    case 'Bytes':
      return { kind: 'bytes' }
    default:
      return { kind: 'any' }
  }
}

/** Emit the per-field spec object the generated routes coerce against. */
function tsFieldSpecsObject(fields: PrismaField[], enums: Map<string, string[]>): string[] {
  if (fields.length === 0) return ['const WRITABLE_FIELD_SPECS: Record<string, WritableFieldSpec> = {}']
  const entries = fields.map(f => {
    const spec = fieldKindFor(f, enums)
    const body = spec.values
      ? `{ kind: "enum", values: [${spec.values.map(v => `"${v}"`).join(', ')}] }`
      : `{ kind: "${spec.kind}" }`
    return `  "${f.name}": ${body},`
  })
  return [
    'const WRITABLE_FIELD_SPECS: Record<string, WritableFieldSpec> = {',
    ...entries,
    '}',
  ]
}

/**
 * Emit `parseId`, which turns the `:id` path segment into the key type the
 * schema declares. Prisma rejects a string for an `Int` key, so without this
 * every by-id route on an `Int @id` model answered 500.
 */
function parseIdLines(idTs: 'number' | 'string'): string[] {
  if (idTs === 'string') return []
  return [
    'function parseId(raw: string): number | null {',
    '  if (!/^[0-9]+$/.test(raw)) return null',
    '  const id = Number(raw)',
    '  return Number.isSafeInteger(id) ? id : null',
    '}',
    '',
  ]
}

function idParamLines(modelName: string, idTs: 'number' | 'string'): string[] {
  if (idTs === 'string') return ['      const id = c.req.param("id")']
  return [
    '      const id = parseId(c.req.param("id"))',
    '      if (id === null) {',
    `        return sendJson(c, { error: { code: "invalid_id", message: "${modelName} id must be a whole number" } }, 400)`,
    '      }',
  ]
}

// ============================================================================
// Route Generator (Per-Model)
// ============================================================================

/**
 * Generate route file for a single model
 */
export function generateModelRoutes(
  model: PrismaModel,
  config: RouteGeneratorConfig = {}
): GeneratedRouteFile | null {
  const idField = getIdField(model)
  if (!idField) {
    return null // Skip models without @id
  }

  const modelName = model.name
  const modelLower = toCamelCase(modelName)
  const idTs = getIdTsType(model)
  const ext = config.fileExtension || 'tsx'
  const fileName = `${toFileName(modelName)}.routes.${ext}`

  // Compute the field allowlists that drive `pickWritableFields` in the
  // generated file. These prevent two real failure modes that previously
  // crashed `prisma.X.create({ data: rawBody })`:
  //
  //   1. Relation-as-scalar bug. If a client posts `{ scorecards: 1 }` for a
  //      `scorecards: InterviewScorecard[]` relation, Prisma rejects with a
  //      cryptic "Expected ScorecardCreateNestedManyWithoutXInput, provided
  //      Int". We catch this at the route layer and return a 400 with a
  //      message that names the offending field.
  //   2. Unknown-key passthrough. `data: body` would forward arbitrary keys
  //      the schema doesn't expose. Prisma fails on those, but the error
  //      message is hard to debug. We just drop unknown keys.
  const writableScalarFields = getWritableScalarFields(model)
  const writableScalarFieldNames = writableScalarFields.map(f => f.name)
  const relationFieldNames = getRelationFields(model).map(f => f.name)
  // Every field a caller may name in a filter: scalars, enums and relations
  // (a relation is filterable, just not as a raw scalar). Anything else in the
  // query string is a typo, and used to reach Prisma as a `where` clause it
  // rejects — a 500 for what is a client mistake.
  const modelFieldNames = model.fields.map(f => f.name)
  const enumValues = new Map<string, string[]>(
    (config.enums ?? []).map(e => [e.name, e.values.map(v => v.name)]),
  )
  const hasRelations = relationFieldNames.length > 0

  const lines: string[] = [
    GENERATED_FILE_LICENSE_HEADER,
    '/**',
    ` * Auto-generated ${modelName} Routes`,
    ' *',
    ' * Generated by @shogo-ai/sdk - DO NOT EDIT DIRECTLY',
    ' */',
    '',
    'import { Hono } from "hono"',
    'import { PrismaClient } from "./prisma/client"',
    'import type { Prisma } from "./prisma/client"',
    `import type { ${modelName}Hooks } from "./${toFileName(modelName)}.hooks"`,
    '',
    '// JSON replacer that coerces native BigInt values to strings so they can',
    '// be serialized by JSON.stringify (and therefore by Hono\'s default json',
    '// helper, which throws on bare BigInt values). Strings preserve full',
    '// precision for very large counts (e.g. byte totals). Consumers that need',
    '// a numeric should coerce explicitly.',
    'const bigIntReplacer = (_key: string, value: unknown) =>',
    '  typeof value === "bigint" ? value.toString() : value',
    '',
    '// Drop-in replacement for c.json that uses bigIntReplacer. Keeps the same',
    '// (body, status?) ergonomics as c.json so call sites are mechanical.',
    'function sendJson(c: any, body: unknown, status: number = 200) {',
    '  return c.body(JSON.stringify(body, bigIntReplacer), status, {',
    '    "content-type": "application/json; charset=UTF-8",',
    '  })',
    '}',
    '',
    '// Prisma client instance (injected)',
    'let prisma: PrismaClient | null = null',
    '',
    '/**',
    ' * Optional route hooks that hooks files written before they existed may',
    ' * not declare on their interface.',
    ' */',
    'interface ResponseHooks {',
    '  /** Transform listed records before they are returned. */',
    '  afterList?: (items: any[], ctx: any) => Promise<any[] | void>',
    '  /** Transform a fetched record before it is returned. */',
    '  afterGet?: (item: any, ctx: any) => Promise<any | void>',
    '  /** Replace the default delete (e.g. to remove dependent rows in one transaction). */',
    `  performDelete?: (id: ${idTs}, ctx: any) => Promise<void>`,
    '}',
    '',
    `type RouteHooks = ${modelName}Hooks & ResponseHooks`,
    '',
    'let hooks: RouteHooks = {}',
    '',
    '/**',
    ' * Set the Prisma client instance',
    ' */',
    'export function setPrisma(client: PrismaClient) {',
    '  prisma = client',
    '}',
    '',
    '/**',
    ` * Set hooks for ${modelName} routes`,
    ' */',
    `export function set${modelName}Hooks(h: RouteHooks) {`,
    '  hooks = h',
    '}',
    '',
    '/**',
    ' * Get Prisma client (throws if not set)',
    ' */',
    'function getPrisma(): PrismaClient {',
    '  if (!prisma) {',
    '    throw new Error("Prisma client not set. Call setPrisma() first.")',
    '  }',
    '  return prisma',
    '}',
    '',
    '/**',
    ' * Build route context from Hono context',
    ' */',
    'function buildContext(c: any, body?: any) {',
    '  const auth = c.get("auth")',
    '  return {',
    '    body: body || {},',
    '    params: c.req.param() || {},',
    '    query: Object.fromEntries(new URL(c.req.url).searchParams),',
    '    userId: auth?.userId,',
    '    tunnelAuthenticated: !!auth?.tunnelAuthenticated,',
    '    auth,',
    '    prisma: getPrisma(),',
    '  }',
    '}',
    '',
    '/**',
    ' * HTTP status for a hook rejection. Hooks signal authorization failures',
    ' * with `unauthorized` / `forbidden` / `not_found` / `wrong_account` codes,',
    ' * and state conflicts with `already_member` / `last_owner` /',
    ' * `trial_seat_limit`.',
    ' */',
    'function hookErrorStatus(error: { code?: string } | undefined): number {',
    '  switch (error?.code) {',
    '    case "unauthorized": return 401',
    '    case "forbidden": return 403',
    '    case "wrong_account": return 403',
    '    case "not_found": return 404',
    '    case "already_member":',
    '    case "last_owner":',
    '    case "trial_seat_limit": return 409',
    '    default: return 400',
    '  }',
    '}',
    '',
    ...parseIdLines(idTs),
    '// Field allowlists derived from the Prisma schema at code-gen time. Used',
    '// by `pickWritableFields` to keep the create/update payload Prisma-safe.',
    `const WRITABLE_SCALAR_FIELDS = ${tsStringArrayLiteral(writableScalarFieldNames)}`,
    `const RELATION_FIELDS = ${tsStringArrayLiteral(relationFieldNames)}`,
    `const MODEL_FIELDS: readonly string[] = ${tsStringArray(modelFieldNames)}`,
    '',
    'type WritableFieldKind =',
    '  | "string" | "date" | "int" | "float" | "bigint" | "boolean"',
    '  | "decimal" | "json" | "bytes" | "enum" | "any"',
    'type WritableFieldSpec = { kind: WritableFieldKind; values?: readonly string[] }',
    'type Coerced = { ok: true; value: unknown } | { ok: false; message: string }',
    '',
    '// What each writable field IS, not just its name. The names above stop a body',
    '// from reaching fields the schema does not expose; this stops a value of the',
    '// wrong type from reaching a field it does.',
    ...tsFieldSpecsObject(writableScalarFields, enumValues),
    '',
    '/**',
    ' * Coerce one create/update value to the type the schema declares.',
    ' *',
    ' * Why: the allowlist above is a list of names, so `{ readAt: 1795789274445 }`',
    ' * — epoch millis, which is what `Date.getTime()` and any JSON client send —',
    ' * reached a DateTime column as an Int and Prisma answered 500. Date/Int/',
    ' * Float/BigInt/Boolean values are now coerced and an enum is checked against',
    ' * its members; a value that cannot be coerced is rejected here so the route',
    ' * can answer 400 and name the field.',
    ' *',
    ' * Anything already valid keeps working, including the Prisma field-operation',
    ' * shapes an update may carry (`{ increment: 1 }`, `{ set: [...] }`): a plain',
    ' * object is passed through untouched.',
    ' */',
    'function coerceWritableValue(key: string, value: unknown): Coerced {',
    '  const spec = WRITABLE_FIELD_SPECS[key]',
    '  if (!spec || spec.kind === "any" || value === null) return { ok: true, value }',
    '  if (Array.isArray(value)) {',
    '    const out: unknown[] = []',
    '    for (const item of value) {',
    '      const each = coerceScalar(spec, item)',
    '      if (!each.ok) return { ok: false, message: `Field "${key}" ${each.message}` }',
    '      out.push(each.value)',
    '    }',
    '    return { ok: true, value: out }',
    '  }',
    '  if (typeof value === "object" && !(value instanceof Date)) {',
    '    return { ok: true, value }',
    '  }',
    '  const coerced = coerceScalar(spec, value)',
    '  if (!coerced.ok) return { ok: false, message: `Field "${key}" ${coerced.message}` }',
    '  return { ok: true, value: coerced.value }',
    '}',
    '',
    'function coerceScalar(spec: WritableFieldSpec, value: unknown): Coerced {',
    '  switch (spec.kind) {',
    '    case "date": {',
    '      if (value instanceof Date) return { ok: true, value }',
    '      if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value: new Date(value) }',
    '      if (typeof value === "string" && value.trim() !== "") {',
    '        const raw = value.trim()',
    '        const date = /^-?[0-9]+$/.test(raw) ? new Date(Number(raw)) : new Date(raw)',
    '        if (!Number.isNaN(date.getTime())) return { ok: true, value: date }',
    '      }',
    '      return { ok: false, message: "must be an ISO string, epoch millis, or a Date" }',
    '    }',
    '    case "int": {',
    '      const n = typeof value === "number"',
    '        ? value',
    '        : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN',
    '      if (Number.isInteger(n)) return { ok: true, value: n }',
    '      return { ok: false, message: "must be an integer" }',
    '    }',
    '    case "float": {',
    '      const n = typeof value === "number"',
    '        ? value',
    '        : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN',
    '      if (Number.isFinite(n)) return { ok: true, value: n }',
    '      return { ok: false, message: "must be a number" }',
    '    }',
    '    case "boolean": {',
    '      if (typeof value === "boolean") return { ok: true, value }',
    '      if (value === "true" || value === 1) return { ok: true, value: true }',
    '      if (value === "false" || value === 0) return { ok: true, value: false }',
    '      return { ok: false, message: "must be a boolean" }',
    '    }',
    '    case "bigint": {',
    '      if (typeof value === "bigint") return { ok: true, value }',
    '      if (typeof value === "number" && Number.isInteger(value)) return { ok: true, value: BigInt(value) }',
    '      if (typeof value === "string" && /^[+-]?[0-9]+$/.test(value.trim())) {',
    '        return { ok: true, value: BigInt(value.trim()) }',
    '      }',
    '      return { ok: false, message: "must be an integer" }',
    '    }',
    '    case "string":',
    '      if (typeof value === "string") return { ok: true, value }',
    '      return { ok: false, message: "must be a string" }',
    '    case "enum":',
    '      if (typeof value === "string" && (!spec.values || spec.values.length === 0 || spec.values.includes(value))) {',
    '        return { ok: true, value }',
    '      }',
    '      return {',
    '        ok: false,',
    '        message:',
    '          spec.values && spec.values.length > 0',
    '            ? `must be one of: ${spec.values.join(", ")}`',
    '            : "must be a string",',
    '      }',
    '    default:',
    '      return { ok: true, value }',
    '  }',
    '}',
    '',
    'type WriteBodyResult<T> =',
    '  | { ok: true; data: T }',
    '  | { ok: false; error: { code: string; message: string } }',
    '',
    '/**',
    ' * Build a Prisma-safe `data` payload from the request body:',
    ' * - Scalar/enum fields are passed through (only fields the schema declares).',
    " * - Relation fields must use Prisma's nested-write shape (an object like",
    ' *   `{ connect: { id: ... } }` or `{ create: { ... } }`), not a raw scalar',
    ' *   or array. The common bug `{ scorecards: 1 }` would otherwise crash with',
    ' *   "Argument `scorecards`: Invalid value provided. Expected',
    ' *    XCreateNestedManyWithoutYInput, provided Int." We surface it as a 400.',
    ' * - Scalar values are coerced to the field type (see coerceWritableValue); a',
    ' *   value that cannot be is a 400 naming the field, not a Prisma 500.',
    " * - Unknown keys are silently dropped to prevent injection of fields the",
    ' *   schema does not expose.',
    ' */',
    'function pickWritableFields<T>(body: any): WriteBodyResult<T> {',
    '  if (body == null || typeof body !== "object" || Array.isArray(body)) {',
    '    return { ok: false, error: { code: "invalid_body", message: "Request body must be a JSON object." } }',
    '  }',
    '  const data: Record<string, unknown> = {}',
    '  for (const key of WRITABLE_SCALAR_FIELDS) {',
    '    if (body[key] === undefined) continue',
    '    const coerced = coerceWritableValue(key, body[key])',
    '    if (!coerced.ok) {',
    '      return { ok: false, error: { code: "invalid_field_value", message: coerced.message } }',
    '    }',
    '    data[key] = coerced.value',
    '  }',
    '  for (const key of RELATION_FIELDS) {',
    '    const value = body[key]',
    '    if (value === undefined || value === null) continue',
    '    if (typeof value !== "object" || Array.isArray(value)) {',
    '      return {',
    '        ok: false,',
    '        error: {',
    '          code: "invalid_relation_shape",',
    `          message: \`Field "\${key}" is a relation. Provide it as { connect: { id: ... } } or { create: { ... } }, not a scalar/array.\`,`,
    '        },',
    '      }',
    '    }',
    '    data[key] = value',
    '  }',
    '  return { ok: true, data: data as T }',
    '}',
    '',
    '/**',
    ` * Create ${modelName} CRUD routes`,
    ' */',
    `export function create${modelName}Routes(): Hono {`,
    '  const router = new Hono()',
    '',
  ]

  // LIST route
  lines.push('  // GET / - List all')
  lines.push('  router.get("/", async (c) => {')
  lines.push('    try {')
  lines.push('      const ctx = buildContext(c)')
  lines.push('      const prisma = getPrisma()')
  lines.push('      const query = ctx.query')
  lines.push('      ')
  lines.push('      // Build initial where from query params (exclude pagination/meta params)')
      lines.push('      const reservedParams = ["limit", "offset", "userId", "include", "orderBy"]')
      lines.push('      let where: any = {}')
      lines.push('      ')
      lines.push('      for (const [key, value] of Object.entries(query)) {')
      lines.push('        if (!reservedParams.includes(key) && value !== undefined && value !== null && value !== "") {')
      lines.push('          // A field the model does not have cannot be a filter. It used to')
      lines.push('          // be handed to Prisma as a `where` clause it rejects, so a typo')
      lines.push('          // came back a 500 "Unknown argument". Skip it — do not 400 it:')
      lines.push('          // generated list routes share their query string with the')
      lines.push('          // `beforeList` hook, and hooks legitimately read params that are')
      lines.push('          // not columns (chat-session.hooks.ts maps ?projectId= onto')
      lines.push('          // contextId). Rejecting those would break the caller before the')
      lines.push('          // hook ever ran, with a 400 it cannot recover from.')
      lines.push('          if (!MODEL_FIELDS.includes(key)) continue')
      lines.push('          // Try to parse as number or boolean')
  lines.push('          let parsedValue: any = value')
  lines.push('          if (value === "true") parsedValue = true')
  lines.push('          else if (value === "false") parsedValue = false')
  lines.push('          else if (!isNaN(Number(value)) && value !== "") parsedValue = Number(value)')
  lines.push('          ')
  lines.push('          where[key] = parsedValue')
  lines.push('        }')
  lines.push('      }')
  lines.push('      ')
      // A model with no relations has `include?: never` in its Prisma args, so
      // emitting `include` at all fails typecheck. Only models that can
      // actually include something get the variable and the argument.
      if (hasRelations) {
        lines.push('      let include: any = undefined')
      }
      lines.push('      let orderBy: any = undefined')
      lines.push('')
      lines.push('      // Honor an `orderBy` query param of the form "field:direction"')
      lines.push('      // (e.g. "createdAt:desc"). Without this, a `limit` returns an')
      lines.push('      // arbitrary DB-ordered slice rather than the newest/oldest rows.')
      lines.push('      if (typeof query.orderBy === "string" && query.orderBy) {')
      lines.push('        const [field, dir] = query.orderBy.split(":")')
      lines.push('        if (field) orderBy = { [field]: dir === "asc" ? "asc" : "desc" }')
      lines.push('      }')
      lines.push('')
      lines.push('      // Apply beforeList hook (can override where/include/orderBy)')
      lines.push('      if (hooks.beforeList) {')
      lines.push('        const result = await hooks.beforeList(ctx)')
      lines.push('        if (result && !result.ok) {')
      lines.push('          return sendJson(c, { error: result.error }, hookErrorStatus(result.error))')
      lines.push('        }')
      lines.push('        if (result?.data) {')
      lines.push('          where = result.data.where || where')
      if (hasRelations) {
        lines.push('          include = result.data.include || include')
      }
      lines.push('          orderBy = result.data.orderBy || orderBy')
      lines.push('        }')
      lines.push('      }')
      lines.push('')
      lines.push(`      const [items, total] = await Promise.all([`)
      lines.push(`        prisma.${modelLower}.findMany({`)
      lines.push('          where,')
      if (hasRelations) {
        lines.push('          include,')
      }
      lines.push('          orderBy,')
      lines.push('          take: query.limit ? parseInt(query.limit) : undefined,')
  lines.push('          skip: query.offset ? parseInt(query.offset) : undefined,')
  lines.push('        }),')
  lines.push(`        prisma.${modelLower}.count({ where }),`)
  lines.push('      ])')
  lines.push('')
  lines.push('      const shaped = hooks.afterList ? (await hooks.afterList(items, ctx)) ?? items : items')
  lines.push('      return sendJson(c, { ok: true, items: shaped, total })')
  lines.push('    } catch (error: any) {')
  lines.push(`      console.error("[${modelName}] List error:", error)`)
  lines.push('      return sendJson(c, { error: { code: "list_failed", message: error.message } }, 500)')
  lines.push('    }')
  lines.push('  })')
  lines.push('')

  // GET route
  lines.push('  // GET /:id - Get by ID')
  lines.push('  router.get("/:id", async (c) => {')
  lines.push('    try {')
  lines.push(...idParamLines(modelName, idTs))
  lines.push('      const ctx = buildContext(c)')
  lines.push('      const prisma = getPrisma()')
  lines.push('')
  lines.push('      // Apply beforeGet hook')
  lines.push('      if (hooks.beforeGet) {')
  lines.push('        const result = await hooks.beforeGet(id, ctx)')
  lines.push('        if (result && !result.ok) {')
  lines.push('          return sendJson(c, { error: result.error }, hookErrorStatus(result.error))')
  lines.push('        }')
  lines.push('      }')
  lines.push('')
  lines.push(`      const item = await prisma.${modelLower}.findUnique({`)
  lines.push('        where: { id },')
  lines.push('      })')
  lines.push('')
  lines.push('      if (!item) {')
  lines.push(`        return sendJson(c, { error: { code: "not_found", message: "${modelName} not found" } }, 404)`)
  lines.push('      }')
  lines.push('')
  lines.push('      const shaped = hooks.afterGet ? (await hooks.afterGet(item, ctx)) ?? item : item')
  lines.push('      return sendJson(c, { ok: true, data: shaped })')
  lines.push('    } catch (error: any) {')
  lines.push(`      console.error("[${modelName}] Get error:", error)`)
  lines.push('      return sendJson(c, { error: { code: "get_failed", message: error.message } }, 500)')
  lines.push('    }')
  lines.push('  })')
  lines.push('')

  // CREATE route
  lines.push('  // POST / - Create')
  lines.push('  router.post("/", async (c) => {')
  lines.push('    try {')
  lines.push('      let body = await c.req.json()')
  lines.push('      const ctx = buildContext(c, body)')
  lines.push('      const prisma = getPrisma()')
  lines.push('')
  lines.push('      // Apply beforeCreate hook')
  lines.push('      if (hooks.beforeCreate) {')
  lines.push('        const result = await hooks.beforeCreate(body, ctx)')
  lines.push('        if (result && !result.ok) {')
  lines.push('          return sendJson(c, { error: result.error }, hookErrorStatus(result.error))')
  lines.push('        }')
  lines.push('        if (result?.data) {')
  lines.push('          body = result.data')
  lines.push('        }')
  lines.push('      }')
  lines.push('')
  lines.push('      // Filter the body to schema-known scalars + relation-shaped relations.')
  lines.push('      // Prevents accidental relation-as-scalar errors and unknown-key Prisma crashes.')
  lines.push(`      const picked = pickWritableFields<Prisma.${modelName}UncheckedCreateInput>(body)`)
  lines.push('      if (!picked.ok) {')
  lines.push('        return sendJson(c, { error: picked.error }, 400)')
  lines.push('      }')
  lines.push('')
  lines.push(`      const item = await prisma.${modelLower}.create({`)
  lines.push('        data: picked.data,')
  lines.push('      })')
  lines.push('')
  lines.push('      // Apply afterCreate hook')
  lines.push('      if (hooks.afterCreate) {')
  lines.push('        await hooks.afterCreate(item, ctx)')
  lines.push('      }')
  lines.push('')
  lines.push('      return sendJson(c, { ok: true, data: item }, 201)')
  lines.push('    } catch (error: any) {')
  lines.push(`      console.error("[${modelName}] Create error:", error)`)
  lines.push('      return sendJson(c, { error: { code: "create_failed", message: error.message } }, 500)')
  lines.push('    }')
  lines.push('  })')
  lines.push('')

  // UPDATE route
  lines.push('  // PATCH /:id - Update')
  lines.push('  router.patch("/:id", async (c) => {')
  lines.push('    try {')
  lines.push(...idParamLines(modelName, idTs))
  lines.push('      let body = await c.req.json()')
  lines.push('      const ctx = buildContext(c, body)')
  lines.push('      const prisma = getPrisma()')
  lines.push('')
  lines.push('      // Apply beforeUpdate hook')
  lines.push('      if (hooks.beforeUpdate) {')
  lines.push('        const result = await hooks.beforeUpdate(id, body, ctx)')
  lines.push('        if (result && !result.ok) {')
  lines.push('          return sendJson(c, { error: result.error }, hookErrorStatus(result.error))')
  lines.push('        }')
  lines.push('        if (result?.data) {')
  lines.push('          body = result.data')
  lines.push('        }')
  lines.push('      }')
  lines.push('')
  lines.push('      // Same allowlist filter as on create — see pickWritableFields above.')
  lines.push(`      const picked = pickWritableFields<Prisma.${modelName}UncheckedUpdateInput>(body)`)
  lines.push('      if (!picked.ok) {')
  lines.push('        return sendJson(c, { error: picked.error }, 400)')
  lines.push('      }')
  lines.push('')
  lines.push(`      const item = await prisma.${modelLower}.update({`)
  lines.push('        where: { id },')
  lines.push('        data: picked.data,')
  lines.push('      })')
  lines.push('')
  lines.push('      // Apply afterUpdate hook')
  lines.push('      if (hooks.afterUpdate) {')
  lines.push('        await hooks.afterUpdate(item, ctx)')
  lines.push('      }')
  lines.push('')
  lines.push('      return sendJson(c, { ok: true, data: item })')
  lines.push('    } catch (error: any) {')
  lines.push(`      console.error("[${modelName}] Update error:", error)`)
  lines.push('      return sendJson(c, { error: { code: "update_failed", message: error.message } }, 500)')
  lines.push('    }')
  lines.push('  })')
  lines.push('')

  // DELETE route
  lines.push('  // DELETE /:id - Delete')
  lines.push('  router.delete("/:id", async (c) => {')
  lines.push('    try {')
  lines.push(...idParamLines(modelName, idTs))
  lines.push('      const ctx = buildContext(c)')
  lines.push('      const prisma = getPrisma()')
  lines.push('')
  lines.push('      // Apply beforeDelete hook')
  lines.push('      if (hooks.beforeDelete) {')
  lines.push('        const result = await hooks.beforeDelete(id, ctx)')
  lines.push('        if (result && !result.ok) {')
  lines.push('          return sendJson(c, { error: result.error }, hookErrorStatus(result.error))')
  lines.push('        }')
  lines.push('      }')
  lines.push('')
  lines.push('      if (hooks.performDelete) {')
  lines.push('        await hooks.performDelete(id, ctx)')
  lines.push('      } else {')
  lines.push(`        await prisma.${modelLower}.delete({`)
  lines.push('          where: { id },')
  lines.push('        })')
  lines.push('      }')
  lines.push('')
  lines.push('      // Apply afterDelete hook')
  lines.push('      if (hooks.afterDelete) {')
  lines.push('        await hooks.afterDelete(id, ctx)')
  lines.push('      }')
  lines.push('')
  lines.push('      return sendJson(c, { ok: true })')
  lines.push('    } catch (error: any) {')
  lines.push(`      console.error("[${modelName}] Delete error:", error)`)
  lines.push('      return sendJson(c, { error: { code: "delete_failed", message: error.message } }, 500)')
  lines.push('    }')
  lines.push('  })')
  lines.push('')

  lines.push('  return router')
  lines.push('}')
  lines.push('')

  return {
    modelName,
    fileName,
    code: lines.join('\n'),
  }
}

/**
 * Generate hooks file for a single model
 */
export function generateModelHooks(model: PrismaModel, config: RouteGeneratorConfig = {}): GeneratedHooksFile {
  const modelName = model.name
  const idTs = getIdTsType(model)
  const ext = config.fileExtension || 'tsx'
  const fileName = `${toFileName(modelName)}.hooks.${ext}`

  const lines: string[] = [
    GENERATED_FILE_LICENSE_HEADER,
    '/**',
    ` * ${modelName} Hooks`,
    ' *',
    ' * Customize business logic for CRUD operations.',
    ' * This file is safe to edit - it will not be overwritten.',
    ' */',
    '',
    '/**',
    ' * Result from a hook that can modify or reject the operation',
    ' */',
    'export interface HookResult<T = any> {',
    '  ok: boolean',
    '  error?: { code: string; message: string }',
    '  data?: T',
    '}',
    '',
    '/**',
    ` * Hook context with Prisma client`,
    ' */',
    'export interface HookContext {',
    '  body: any',
    '  params: Record<string, string>',
    '  query: Record<string, string>',
    '  userId?: string',
    '  tunnelAuthenticated: boolean',
    '  /** Full auth principal from the auth middleware (via, workspaceId, projectId, ...). */',
    '  auth?: any',
    '  prisma: any',
    '}',
    '',
    '/**',
    ` * Hooks for ${modelName} routes`,
    ' */',
    `export interface ${modelName}Hooks {`,
    '  /**',
    '   * Called before listing records. Can modify where/include/orderBy.',
    '   * Note: Query parameters (except limit, offset, userId, include, orderBy) are automatically',
    '   * added to the where clause. This hook receives them and can override/extend them.',
    '   */',
    '  beforeList?: (ctx: HookContext) => Promise<HookResult<{ where?: any; include?: any; orderBy?: any }> | void>',
    '  /** Called with listed records before they are returned. Return a replacement array to reshape them. */',
    '  afterList?: (items: any[], ctx: HookContext) => Promise<any[] | void>',
    '  /** Called before getting a single record. Can reject access. */',
    `  beforeGet?: (id: ${idTs}, ctx: HookContext) => Promise<HookResult | void>`,
    '  /** Called with a fetched record before it is returned. Return a replacement to reshape it. */',
    '  afterGet?: (item: any, ctx: HookContext) => Promise<any | void>',
    '  /** Called before creating a record. Can modify input or reject. */',
    '  beforeCreate?: (input: any, ctx: HookContext) => Promise<HookResult<any> | void>',
    '  /** Called after creating a record. Can perform side effects. */',
    '  afterCreate?: (record: any, ctx: HookContext) => Promise<void>',
    '  /** Called before updating a record. Can modify input or reject. */',
    `  beforeUpdate?: (id: ${idTs}, input: any, ctx: HookContext) => Promise<HookResult<any> | void>`,
    '  /** Called after updating a record. Can perform side effects. */',
    '  afterUpdate?: (record: any, ctx: HookContext) => Promise<void>',
    '  /** Called before deleting a record. Can reject deletion. */',
    `  beforeDelete?: (id: ${idTs}, ctx: HookContext) => Promise<HookResult | void>`,
    '  /** Replaces the default delete when set (e.g. to remove dependent rows in one transaction). */',
    `  performDelete?: (id: ${idTs}, ctx: HookContext) => Promise<void>`,
    '  /** Called after deleting a record. Can perform cleanup. */',
    `  afterDelete?: (id: ${idTs}, ctx: HookContext) => Promise<void>`,
    '}',
    '',
    '/**',
    ` * Default ${modelName} hooks (customize as needed)`,
    ' */',
    `export const ${toCamelCase(modelName)}Hooks: ${modelName}Hooks = {`,
    '  // beforeList: async (ctx) => {',
    '  //   // Query params are automatically added to where clause',
    '  //   // Example: GET /api/projects?workspaceId=123 => where: { workspaceId: "123" }',
    '  //   ',
    '  //   // You can override or extend the where clause:',
    '  //   // return { ok: true, data: { where: { ...ctx.query, userId: ctx.userId } } }',
    '  // },',
    '  // beforeCreate: async (input, ctx) => {',
    '  //   // Set userId on create',
    '  //   return { ok: true, data: { ...input, userId: ctx.userId } }',
    '  // },',
    '}',
    '',
  ]

  return {
    modelName,
    fileName,
    code: lines.join('\n'),
  }
}

/**
 * Generate routes for all models
 */
export function generateRoutes(
  models: PrismaModel[],
  config: RouteGeneratorConfig = {}
): { routes: GeneratedRouteFile[]; hooks: GeneratedHooksFile[] } {
  const routes: GeneratedRouteFile[] = []
  const hooks: GeneratedHooksFile[] = []

  for (const model of models) {
    const routeFile = generateModelRoutes(model, config)
    if (routeFile) {
      routes.push(routeFile)
      hooks.push(generateModelHooks(model, config))
    }
  }

  return { routes, hooks }
}

/**
 * Generate index file for routes
 */
export function generateRoutesIndex(models: PrismaModel[]): string {
  // Filter to only models with @id field (skip composite key models)
  const routeModels = models.filter(model => getIdField(model) !== undefined)

  const lines: string[] = [
    GENERATED_FILE_LICENSE_HEADER,
    '/**',
    ' * Auto-generated Routes Index',
    ' *',
    ' * Generated by @shogo-ai/sdk - DO NOT EDIT DIRECTLY',
    ' */',
    '',
    'import { Hono } from "hono"',
    'import { PrismaClient } from "./prisma/client"',
    '',
    '// Route imports',
  ]

  for (const model of routeModels) {
    const fileName = toFileName(model.name)
    lines.push(`import { create${model.name}Routes, setPrisma as setPrisma${model.name}, set${model.name}Hooks } from "./${fileName}.routes"`)
  }

  lines.push('')
  lines.push('// Hook imports')

  for (const model of routeModels) {
    const fileName = toFileName(model.name)
    const hookVarName = toCamelCase(model.name) + 'Hooks'
    lines.push(`import { ${hookVarName} } from "./${fileName}.hooks"`)
  }

  lines.push('')
  lines.push('// Re-export route creators and setters')
  lines.push('export {')
  
  const routeExports: string[] = []
  for (const model of routeModels) {
    routeExports.push(`  create${model.name}Routes`)
    routeExports.push(`  setPrisma${model.name}`)
    routeExports.push(`  set${model.name}Hooks`)
  }
  lines.push(routeExports.join(',\n'))
  lines.push('}')

  lines.push('')
  lines.push('// Re-export hooks (model-specific)')
  lines.push('export {')
  
  const hookExports: string[] = []
  for (const model of routeModels) {
    const hookVarName = toCamelCase(model.name) + 'Hooks'
    hookExports.push(`  ${hookVarName}`)
  }
  lines.push(hookExports.join(',\n'))
  lines.push('}')

  lines.push('')
  lines.push('// Re-export hook types')
  for (const model of routeModels) {
    const fileName = toFileName(model.name)
    lines.push(`export type { ${model.name}Hooks } from "./${fileName}.hooks"`)
  }

  lines.push('')
  lines.push('/**')
  lines.push(' * Create all routes and mount them on a single Hono app')
  lines.push(' */')
  lines.push('export function createAllRoutes(prisma: PrismaClient): Hono {')
  lines.push('  const app = new Hono()')
  lines.push('')
  lines.push('  // Set Prisma client for all routes')

  for (const model of routeModels) {
    lines.push(`  setPrisma${model.name}(prisma)`)
  }

  lines.push('')
  lines.push('  // Set hooks for all routes')

  for (const model of routeModels) {
    const hookVarName = toCamelCase(model.name) + 'Hooks'
    lines.push(`  set${model.name}Hooks(${hookVarName})`)
  }

  lines.push('')
  lines.push('  // Mount routes')

  for (const model of routeModels) {
    const routePath = toRoutePath(model.name)
    lines.push(`  app.route("/${routePath}", create${model.name}Routes())`)
  }

  lines.push('')
  lines.push('  return app')
  lines.push('}')
  lines.push('')

  return lines.join('\n')
}
