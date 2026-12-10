// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Prisma Schema Generator
 *
 * Parses Prisma schema and generates:
 * - Hono routes (per-model)
 * - TypeScript types (per-model)
 * - OptimisticStore instances (per-model)
 * - Docusaurus documentation site
 * - Index files for re-exports
 */

import { generateTypes, generateTypesPerModel, generateTypesIndex } from './types-generator'
import { generateRoutes, generateRoutesIndex } from './routes-generator'
import { generateStores, generateStoresIndex } from './stores-generator'
import { generateMSTModels } from './mst-model-generator'
import { generateMSTCollections } from './mst-collection-generator'
import { generateMSTDomain } from './mst-domain-generator'
import { generateServer, generateDbModule, generateSqliteDbModule } from './server-generator'
import { generateApiClient } from './api-client'
import { generateAuthStore, getUserModel, hasUserModel } from './auth-store-generator'
import { generateDocs } from './docs-generator'
import { generateDocsSiteScaffold, generateDocsTsConfig } from './docs-site-generator'
import { generateAdminRoutes } from './admin-routes-generator'
import { generateShogoClient } from './shogo-client-generator'
import { generateVoiceComponents } from './voice-components-generator'
import { GENERATED_FILE_LICENSE_HEADER } from './generated-file-license-header'

// ============================================================================
// Types
// ============================================================================

export interface OutputConfig {
  /** Output directory */
  dir: string
  /**
   * What to generate.
   *
   * `shogo-client` emits a zero-config `src/lib/shogo.ts`-shaped file
   * that reads `PROJECT_ID` / `SHOGO_API_URL` from env and instantiates
   * the SDK client — used by generated pod apps to get the pod-native
   * runtime-token voice path without wiring up anything by hand.
   */
  generate: ('routes' | 'hooks' | 'types' | 'stores' | 'mst' | 'server' | 'db' | 'api-client' | 'auth' | 'docs' | 'admin-routes' | 'shogo-client' | 'voice-components')[]
  /** Generate per-model files (default: true) */
  perModel?: boolean
  /** File extension for generated files: 'ts' or 'tsx' (default: 'tsx') */
  fileExtension?: 'ts' | 'tsx'
  /** Override server generator config (port, import paths, etc.) */
  serverConfig?: import('./server-generator').ServerGeneratorConfig
  /** Database provider for db module generation: 'postgresql' (default) or 'sqlite' */
  dbProvider?: 'postgresql' | 'sqlite'
  /**
   * Options forwarded to the `shogo-client` generator. Ignored unless
   * `shogo-client` is included in `generate`.
   */
  shogoClient?: import('./shogo-client-generator').ShogoClientGeneratorOptions
  /**
   * Options forwarded to the `voice-components` generator. Ignored
   * unless `voice-components` is included in `generate`.
   */
  voiceComponents?: import('./voice-components-generator').VoiceComponentsGeneratorOptions
  /**
   * Fields the API attaches to responses that are not database columns
   * (e.g. computed permissions), keyed by model then field name. Added to
   * the `types` and `mst` outputs only; routes never see them.
   */
  extraFields?: Record<string, Record<string, ExtraFieldSpec>>
}

export interface ExtraFieldSpec {
  type: 'String' | 'Int' | 'Float' | 'Boolean' | 'DateTime' | 'Json'
  list?: boolean
}

/** Append `extraFields` to the matching models as optional scalars. */
export function withExtraFields(
  models: PrismaModel[],
  extraFields: OutputConfig['extraFields'],
): PrismaModel[] {
  if (!extraFields) return models
  return models.map((model) => {
    const extras = extraFields[model.name]
    if (!extras) return model
    const taken = new Set(model.fields.map((f) => f.name))
    const added: PrismaField[] = Object.entries(extras).map(([name, spec]) => {
      if (taken.has(name)) {
        throw new Error(`extraFields.${model.name}.${name} collides with a schema field`)
      }
      return {
        name,
        kind: 'scalar',
        type: spec.type,
        isRequired: false,
        isList: !!spec.list,
        isId: false,
        isUnique: false,
        hasDefaultValue: false,
        isExtra: true,
      }
    })
    return { ...model, fields: [...model.fields, ...added] }
  })
}

export interface GenerateOptions {
  /** Path to Prisma schema file */
  schemaPath: string
  /** Output directory for generated files (legacy single-dir mode) */
  outputDir?: string
  /** Models to generate (default: all) */
  models?: string[]
  /** Models to exclude */
  excludeModels?: string[]
  /** Multiple output configurations (new per-model mode) */
  outputs?: OutputConfig[]
}

export interface GenerateResult {
  /** Generated files */
  files: GeneratedFile[]
  /** Models that were processed */
  models: string[]
  /** Any warnings */
  warnings: string[]
}

export interface GeneratedFile {
  path: string
  content: string
  skipIfExists?: boolean  // If true, don't overwrite if file already exists
}

// ============================================================================
// Prisma DMMF Types
// ============================================================================

/**
 * Shape of `field.default` as surfaced by Prisma DMMF:
 * - Scalar literal: a plain string / number / boolean (e.g. `"s3"`, `0`, `true`).
 * - Function default (e.g. `@default(uuid())`, `@default(now())`):
 *   an object `{ name: "uuid", args: [...] }`.
 * - Enum default: a plain string holding the enum value name (e.g. `"s3"`).
 */
export type PrismaFieldDefault =
  | string
  | number
  | boolean
  | { name: string; args?: unknown[] }

export interface PrismaField {
  name: string
  kind: 'scalar' | 'object' | 'enum' | 'unsupported'
  type: string
  isRequired: boolean
  isList: boolean
  isId: boolean
  isUnique: boolean
  hasDefaultValue: boolean
  /** DMMF-supplied default value (when `hasDefaultValue` is true). */
  default?: PrismaFieldDefault
  relationName?: string
  relationFromFields?: string[]
  /** Response-only field from `OutputConfig.extraFields`; never written. */
  isExtra?: boolean
}

export interface PrismaModel {
  name: string
  dbName?: string | null
  fields: PrismaField[]
}

export interface PrismaDMMF {
  datamodel: {
    models: PrismaModel[]
    enums: { name: string; values: { name: string }[] }[]
  }
}

// ============================================================================
// Schema Parsing
// ============================================================================

/**
 * Parse Prisma schema file to DMMF
 * 
 * Note: Prisma 7 uses prisma.config.ts for datasource URL.
 * We pass the config path to getDMMF for proper parsing.
 */
export async function parsePrismaSchema(schemaPath: string): Promise<PrismaDMMF> {
  const { getDMMF } = await import('@prisma/internals')
  const { readFileSync, existsSync } = await import('fs')
  const { dirname, join, resolve } = await import('path')
  
  const schemaString = readFileSync(schemaPath, 'utf-8')
  const schemaDir = dirname(schemaPath)
  const projectRoot = resolve(schemaDir, '..')
  
  // Check for prisma.config.ts in the schema's parent directory (project root)
  const possibleConfigPaths = [
    join(projectRoot, 'prisma.config.ts'),
    join(schemaDir, 'prisma.config.ts'),
  ]
  
  const configPath = possibleConfigPaths.find(p => existsSync(p))
  
  // getDMMF in Prisma 7 requires the config path for datasource URL
  return await getDMMF({ 
    datamodel: schemaString,
    ...(configPath && { prismaConfigPath: configPath }),
  }) as unknown as PrismaDMMF
}

/**
 * Get scalar fields (non-relation) for a model
 */
export function getScalarFields(model: PrismaModel): PrismaField[] {
  return model.fields.filter(f => f.kind === 'scalar' || f.kind === 'enum')
}

/**
 * Get relation fields for a model
 */
export function getRelationFields(model: PrismaModel): PrismaField[] {
  return model.fields.filter(f => f.kind === 'object')
}

/**
 * Get the ID field for a model
 */
export function getIdField(model: PrismaModel): PrismaField | undefined {
  return model.fields.find(f => f.isId)
}

/**
 * TypeScript type of a model's primary key as it appears in JSON.
 *
 * `Int` keys are numbers; everything else (String, and BigInt, which the
 * generated routes serialise as strings) is a string.
 */
export function getIdTsType(model: PrismaModel): 'number' | 'string' {
  return getIdField(model)?.type === 'Int' ? 'number' : 'string'
}

/**
 * TypeScript type of a model's primary key *inside* the generated server code,
 * i.e. the value the by-id routes pass to Prisma and to hooks.
 *
 * This is the parsed key, so `Int` is a number and `BigInt` is a bigint — a
 * bigint is what Prisma requires for a `BigInt` column, and it is what the route
 * has after `parseBigIntId`. It differs from {@link getIdTsType} only for
 * `BigInt`, which JSON serialises as a string, so client-facing types stay
 * `string` while the server-side hook contract is `bigint`.
 */
export function getIdRouteTsType(model: PrismaModel): 'number' | 'bigint' | 'string' {
  const type = getIdField(model)?.type
  if (type === 'Int') return 'number'
  if (type === 'BigInt') return 'bigint'
  return 'string'
}

/**
 * Convert model name to camelCase
 */
export function toCamelCase(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1)
}

/**
 * Convert model name to kebab-case
 */
export function toKebabCase(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
}

// ============================================================================
// Main Generator
// ============================================================================

/**
 * Generate all code from Prisma schema
 *
 * Supports two modes:
 * 1. Legacy single-dir mode: outputDir + all types in one file
 * 2. New per-model mode: outputs[] with per-model files
 */
export async function generateFromPrisma(options: GenerateOptions): Promise<GenerateResult> {
  const { schemaPath, outputDir, models: includeModels, excludeModels = [], outputs } = options
  const warnings: string[] = []
  const files: GeneratedFile[] = []

  // Parse schema
  const dmmf = await parsePrismaSchema(schemaPath)
  
  // Filter models
  let models = dmmf.datamodel.models
  if (includeModels && includeModels.length > 0) {
    models = models.filter(m => includeModels.includes(m.name))
  }
  models = models.filter(m => !excludeModels.includes(m.name))

  const enums = dmmf.datamodel.enums
  const hasModels = models.length > 0

  // New per-model mode with multiple outputs
  if (outputs && outputs.length > 0) {
    for (const output of outputs) {
      const dir = output.dir
      const perModel = output.perModel !== false // default true
      const ext = output.fileExtension || 'tsx'
      const indexFile = `${dir}/index.${ext}`

      // Generate routes (requires models)
      if (hasModels && output.generate.includes('routes')) {
        if (perModel) {
          const { routes, hooks } = generateRoutes(models, { fileExtension: ext, enums })
          
          // Route files
          for (const route of routes) {
            files.push({
              path: `${dir}/${route.fileName}`,
              content: route.code,
            })
          }
          
          // Hooks files (only if hooks requested)
          // IMPORTANT: Skip hooks files that already exist - they're meant to be edited by users
          if (output.generate.includes('hooks')) {
            for (const hook of hooks) {
              files.push({
                path: `${dir}/${hook.fileName}`,
                content: hook.code,
                skipIfExists: true, // Don't overwrite user customizations
              })
            }
          }
          
          // Routes index
          files.push({
            path: indexFile,
            content: generateRoutesIndex(models),
          })
        }
      }

      // Generate types (requires models)
      if (hasModels && output.generate.includes('types')) {
        if (perModel) {
          const typeFiles = generateTypesPerModel(withExtraFields(models, output.extraFields), enums, ext)
          for (const typeFile of typeFiles) {
            files.push({
              path: `${dir}/${typeFile.fileName}`,
              content: typeFile.code,
            })
          }
          
          // Create types re-export file (for api-client imports)
          files.push({
            path: `${dir}/types.${ext}`,
            content: generateTypesIndex(models),
          })
          
          // Also append to index for convenience
          const existingIndex = files.find(f => f.path === indexFile)
          if (existingIndex) {
            existingIndex.content += '\n' + generateTypesIndex(models)
          } else {
            files.push({
              path: indexFile,
              content: generateTypesIndex(models),
            })
          }
        } else {
          // Single file mode
          files.push({
            path: `${dir}/types.${ext}`,
            content: generateTypes(withExtraFields(models, output.extraFields), enums),
          })
        }
      }

      // Generate stores (requires models)
      if (hasModels && output.generate.includes('stores')) {
        if (perModel) {
          const storeFiles = generateStores(models, { fileExtension: ext })
          for (const storeFile of storeFiles) {
            files.push({
              path: `${dir}/${storeFile.fileName}`,
              content: storeFile.code,
            })
          }
          
          // Stores index (append to existing index or create)
          const existingStoresIndex = files.find(f => f.path === indexFile)
          if (existingStoresIndex) {
            existingStoresIndex.content += '\n' + generateStoresIndex(models)
          } else {
            files.push({
              path: indexFile,
              content: generateStoresIndex(models),
            })
          }
        }
      }

      // Generate MST (requires models)
      if (hasModels && output.generate.includes('mst')) {
        if (perModel) {
          // Generate MST models (pass enums for proper enum value generation)
          const mstModels = withExtraFields(models, output.extraFields)
          const mstModelFiles = generateMSTModels(mstModels, mstModels, enums, ext)
          for (const modelFile of mstModelFiles) {
            files.push({
              path: `${dir}/${modelFile.fileName}`,
              content: modelFile.code,
            })
          }

          // Generate MST collections
          const mstCollectionFiles = generateMSTCollections(models, ext)
          for (const collectionFile of mstCollectionFiles) {
            files.push({
              path: `${dir}/${collectionFile.fileName}`,
              content: collectionFile.code,
            })
          }

          // Generate domain (root store)
          const domainFile = generateMSTDomain(models, ext)
          files.push({
            path: `${dir}/${domainFile.fileName}`,
            content: domainFile.code,
          })

          // Update or create index to export domain
          const existingMstIndex = files.find(f => f.path === indexFile)
          const mstExports = generateMSTIndex(models)
          if (existingMstIndex) {
            existingMstIndex.content += '\n' + mstExports
          } else {
            files.push({
              path: indexFile,
              content: mstExports,
            })
          }
        }
      }

      // Generate API client (requires models)
      if (hasModels && output.generate.includes('api-client')) {
        files.push({
          path: `${dir}/api-client.${ext}`,
          content: generateApiClient(models),
        })
      }

      // Generate auth store (requires User model with email field)
      if (hasModels && output.generate.includes('auth')) {
        if (hasUserModel(models)) {
          const userModel = getUserModel(models)!
          files.push({
            path: `${dir}/auth.${ext}`,
            content: generateAuthStore({ userModel }),
          })
        } else {
          warnings.push('Auth store generation skipped: No User model with email field found')
        }
      }

      // Generate server entry point (Hono)
      if (output.generate.includes('server')) {
        files.push({
          path: `${dir}/server.${ext}`,
          content: generateServer({
            ...output.serverConfig,
          }),
          skipIfExists: true, // Don't overwrite user customizations
        })
      }

      // Generate database module (requires models — the dynamic import in server handles absence)
      if (hasModels && output.generate.includes('db')) {
        files.push({
          path: `${dir}/db.${ext}`,
          content: output.dbProvider === 'sqlite' ? generateSqliteDbModule() : generateDbModule(),
          skipIfExists: true, // Don't overwrite user customizations
        })
      }

      // Generate Docusaurus documentation site (requires models)
      if (hasModels && output.generate.includes('docs')) {
        // Scaffold the Docusaurus site (skipIfExists — won't overwrite user edits)
        const scaffoldFiles = generateDocsSiteScaffold({
          projectName: 'My App',
        })
        for (const sf of scaffoldFiles) {
          files.push({
            path: `${dir}/${sf.path}`,
            content: sf.content,
            skipIfExists: sf.skipIfExists,
          })
        }

        // tsconfig for the docs site
        const tsConfig = generateDocsTsConfig()
        files.push({
          path: `${dir}/${tsConfig.path}`,
          content: tsConfig.content,
          skipIfExists: true,
        })

        // Generate documentation content (always regenerated)
        const docFiles = generateDocs(models, enums, {
          apiBasePath: '/api',
        })
        for (const df of docFiles) {
          files.push({
            path: `${dir}/${df.path}`,
            content: df.content,
            skipIfExists: df.skipIfExists,
          })
        }
      }

      // Generate admin routes (requires models)
      if (hasModels && output.generate.includes('admin-routes')) {
        const adminFile = generateAdminRoutes(models, { fileExtension: ext as 'ts' | 'tsx' })
        files.push({
          path: `${dir}/${adminFile.fileName}`,
          content: adminFile.code,
        })
      }

      // Generate zero-config Shogo SDK client (`shogo.ts`).
      //
      // Does NOT require models — a schema-less app can still opt in to
      // voice / other Shogo features without any Prisma bindings.
      if (output.generate.includes('shogo-client')) {
        const shogoFile = generateShogoClient({
          fileExtension: (ext as 'ts' | 'tsx') === 'tsx' ? 'ts' : (ext as 'ts' | 'tsx'),
          ...(output.shogoClient ?? {}),
        })
        files.push({
          path: `${dir}/${shogoFile.fileName}`,
          content: shogoFile.code,
        })
      }

      // Generate Shogo voice component scaffolds (VoiceButton /
      // VoiceSphere / PhoneButton). All written with `skipIfExists`
      // so user customizations survive future runs.
      if (output.generate.includes('voice-components')) {
        const voiceFiles = generateVoiceComponents({
          fileExtension: ext as 'ts' | 'tsx',
          ...(output.voiceComponents ?? {}),
        })
        for (const f of voiceFiles) {
          files.push({
            path: `${dir}/${f.fileName}`,
            content: f.code,
            skipIfExists: f.skipIfExists,
          })
        }
      }
    }

    return {
      files,
      models: models.map(m => m.name),
      warnings,
    }
  }

  // Legacy single-dir mode (backward compatible)
  if (!outputDir) {
    throw new Error('Either outputDir or outputs[] must be provided')
  }

  if (!hasModels) {
    throw new Error('No models found to generate')
  }

  // Generate types (single file)
  const typesCode = generateTypes(models, enums)
  files.push({
    path: `${outputDir}/types.tsx`,
    content: typesCode,
  })

  // Generate hooks template (user-editable)
  const hooksCode = generateHooksTemplate(models)
  files.push({
    path: `${outputDir}/hooks.tsx`,
    content: hooksCode,
  })

  // Generate index file
  const indexCode = generateIndexFile(models)
  files.push({
    path: `${outputDir}/index.tsx`,
    content: indexCode,
  })

  return {
    files,
    models: models.map(m => m.name),
    warnings,
  }
}

/**
 * Generate hooks template for customization
 */
function generateHooksTemplate(models: PrismaModel[]): string {
  const lines: string[] = [
    GENERATED_FILE_LICENSE_HEADER,
    '/**',
    ' * Server Function Hooks',
    ' *',
    ' * Customize CRUD behavior with before/after hooks.',
    ' * This file is safe to edit - it will not be overwritten.',
    ' */',
    '',
    'import type { ServerFunctionHooks } from \'./types\'',
    '',
    'export const hooks: ServerFunctionHooks = {',
  ]

  for (const model of models) {
    const name = model.name
    lines.push(`  ${name}: {`)
    lines.push(`    // beforeList: async (ctx) => {`)
    lines.push(`    //   // Filter by user ownership`)
    lines.push(`    //   return { where: { userId: ctx.userId } }`)
    lines.push(`    // },`)
    lines.push(`    // beforeCreate: async (input, ctx) => {`)
    lines.push(`    //   // Set userId on create`)
    lines.push(`    //   return { ...input, userId: ctx.userId }`)
    lines.push(`    // },`)
    lines.push(`  },`)
  }

  lines.push('}')
  lines.push('')
  lines.push('export default hooks')
  lines.push('')

  return lines.join('\n')
}

/**
 * Generate index file that exports everything
 */
function generateIndexFile(models: PrismaModel[]): string {
  const lines: string[] = [
    GENERATED_FILE_LICENSE_HEADER,
    '/**',
    ' * Generated Shogo SDK Code',
    ' *',
    ' * DO NOT EDIT - regenerate with `shogo generate`',
    ' */',
    '',
    '// Types',
    'export * from \'./types\'',
    '',
    '// Server Functions',
    'export * from \'./server-functions\'',
    '',
    '// Domain Store (MST/MobX)',
    'export * from \'./domain\'',
    '',
    '// Hooks (customizable)',
    'export { hooks } from \'./hooks\'',
    '',
  ]

  return lines.join('\n')
}

/**
 * Generate MST index exports.
 *
 * `./domain` already re-exports every collection class, model, and type, so a
 * wildcard re-export here keeps `@shogo/domain-stores` barrel exhaustive. Using
 * a narrow named list caused runtime "Cannot read properties of undefined"
 * errors when consumers imported collection classes directly from the barrel.
 */
function generateMSTIndex(_models: PrismaModel[]): string {
  const lines: string[] = [
    GENERATED_FILE_LICENSE_HEADER,
    '/**',
    ' * MST Domain Exports',
    ' *',
    ' * Generated by @shogo-ai/sdk - DO NOT EDIT DIRECTLY',
    ' */',
    '',
    'export * from "./domain"',
    '',
  ]

  return lines.join('\n')
}
