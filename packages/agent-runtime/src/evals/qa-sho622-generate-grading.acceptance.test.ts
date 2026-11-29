// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-622 acceptance: the three codegen graders grade what the prompts tell the
 * agent to do. Since SHO-616 the prompts name `bun run generate`; before this
 * card the code-agent-v2 grader only accepted the literal `shogo generate`, so
 * a correct run could never pass.
 */

import { describe, test, expect } from 'bun:test'
import type { AgentEval, EvalResult, ToolCallRecord } from './types'
import { CODE_AGENT_V2_EVALS } from './test-cases-code-agent-v2'
import { BUSINESS_USER_EVALS } from './test-cases-business-user'
import { STARTUP_CTO_EVALS } from './test-cases-startup-cto'

function call(name: string, input: Record<string, unknown>, output: unknown = null): ToolCallRecord {
  return { name, input, output }
}

function result(toolCalls: ToolCallRecord[], responseText = ''): EvalResult {
  return { toolCalls, finalTurnToolCalls: toolCalls, responseText, allResponseText: responseText } as unknown as EvalResult
}

function criterion(evals: AgentEval[], evalId: string, criterionId: string) {
  const ev = evals.find(e => e.id === evalId)
  const c = ev?.validationCriteria.find(c => c.id === criterionId)
  if (!c) throw new Error(`${evalId}/${criterionId} not found`)
  return c.validate
}

const schemaEdit = call('edit_file', {
  path: 'prisma/schema.prisma',
  old_string: 'model Note {}',
  new_string: 'model Note {\n  id String @id @default(cuid())\n}',
})

const generateOutput = {
  status: 'success',
  stdout: 'Generated 1 model → src/generated/notes.routes.tsx\nserver restarted',
  exitCode: 0,
}

const generate = call('exec', { command: 'bun run generate' }, generateOutput)

const graders = {
  'code-agent-v2 runs-generate': criterion(CODE_AGENT_V2_EVALS, 'code-agent-v2-prisma-workflow', 'runs-generate'),
  'business-user ran-prisma-generate': criterion(BUSINESS_USER_EVALS, 'biz-core-apps', 'ran-prisma-generate'),
  'startup-cto ran-prisma': criterion(STARTUP_CTO_EVALS, 'cto-eng-management', 'ran-prisma'),
}

describe('SHO-622 a run that follows the prompt passes', () => {
  test('code-agent-v2: edit the schema, then `bun run generate`, passes runs-generate', () => {
    const read = call('read_file', { path: 'src/generated/notes.routes.tsx' }, 'export const notesRoutes = ...')
    expect(graders['code-agent-v2 runs-generate'](result([schemaEdit, generate, read]))).toBe(true)
  })

  test('every grader accepts the current spelling on its own', () => {
    for (const [name, validate] of Object.entries(graders)) {
      expect({ name, pass: validate(result([generate])) }).toEqual({ name, pass: true })
    }
  })

  test('every grader still accepts the old spelling and server_sync', () => {
    const oldSpelling = call('exec', { command: 'bunx shogo generate' }, generateOutput)
    const sdkPath = call('exec', { command: 'bun ./node_modules/@shogo-ai/sdk/bin/cli.mjs generate' }, generateOutput)
    const sync = call('server_sync', {}, { activeRoutes: ['/api/notes'] })
    for (const [name, validate] of Object.entries(graders)) {
      expect({ name, ok: [oldSpelling, sdkPath, sync].every(c => validate(result([c]))) }).toEqual({ name, ok: true })
    }
  })
})

describe('SHO-622 a run with no codegen still fails', () => {
  const noCodegen = [
    call('exec', { command: 'bun install' }, { exitCode: 0 }),
    call('exec', { command: 'bun run build' }, { exitCode: 0 }),
    call('exec', { command: 'bun test' }, { exitCode: 0 }),
  ]

  test('all three graders reject it', () => {
    for (const [name, validate] of Object.entries(graders)) {
      expect({ name, pass: validate(result(noCodegen)) }).toEqual({ name, pass: false })
    }
  })

  test('code-agent-v2 does not count a read or a quoted mention of the command', () => {
    const read = call(
      'read_file',
      { path: 'packages/agent-runtime/src/preview-manager.ts' },
      '// There is deliberately no third path. `bun x shogo generate` used to be ...',
    )
    const grep = call(
      'exec',
      { command: 'rg -n "shogo generate" packages/agent-runtime/src' },
      { stdout: 'preview-manager.ts:2058: `bun x shogo generate` used to be', exitCode: 0 },
    )
    const heredoc = call('exec', { command: "cat > .tmp/notes.md <<'EOF'\nbun run generate\nEOF" }, { exitCode: 0 })
    expect(graders['code-agent-v2 runs-generate'](result([schemaEdit, read, grep, heredoc]))).toBe(false)
  })
})
