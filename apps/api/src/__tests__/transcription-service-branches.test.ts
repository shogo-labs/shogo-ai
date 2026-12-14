// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

let existingPaths = new Set<string>()
let spawnPlan: {
  code?: number
  stdout?: string
  stderr?: string
  error?: Error
} = {}
const spawnCalls: any[] = []
let readFileResult = Buffer.from('fake audio')

// Spread the real modules and override only what this test drives. A factory
// that returns a partial object breaks the whole import graph the moment a
// transitive module (lib/prisma reaches this file, for instance) needs another
// export — on Linux that surfaces as `Export named 'readFileSync' not found in
// module 'node:fs'` before a single test runs.
const realFs = await import('fs')
const realFsp = await import('fs/promises')
const realChildProcess = await import('child_process')

mock.module('fs', () => ({
  ...realFs,
  existsSync: (path: string) => existingPaths.has(path),
}))

mock.module('fs/promises', () => ({
  ...realFsp,
  readFile: mock(async () => readFileResult),
}))

mock.module('child_process', () => ({
  ...realChildProcess,
  spawn: mock((binaryPath: string, args: string[], options: any) => {
    spawnCalls.push({ binaryPath, args, options })
    const proc: any = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    setTimeout(() => {
      if (spawnPlan.error) {
        proc.emit('error', spawnPlan.error)
        return
      }
      if (spawnPlan.stdout) proc.stdout.emit('data', Buffer.from(spawnPlan.stdout))
      if (spawnPlan.stderr) proc.stderr.emit('data', Buffer.from(spawnPlan.stderr))
      proc.emit('exit', spawnPlan.code ?? 0)
    }, 0)
    return proc
  }),
}))

const {
  getSherpaLibDir,
  getSherpaOfflinePath,
  getWhisperModelDir,
  transcribe,
  transcribeCloud,
  transcribeLocal,
} = await import('../services/transcription.service')

const ENV_KEYS = ['SHOGO_SHERPA_DIR', 'OPENAI_API_KEY', 'AI_PROXY_URL', 'AI_PROXY_TOKEN'] as const
let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.SHOGO_SHERPA_DIR = '/tmp/sherpa'
  existingPaths = new Set<string>()
  spawnPlan = {}
  spawnCalls.length = 0
  readFileResult = Buffer.from('fake audio')
  delete (globalThis as any).fetch
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  delete (globalThis as any).fetch
})

function installSherpa(model = 'base.en') {
  existingPaths.add('/tmp/sherpa/bin/sherpa-onnx-offline')
  existingPaths.add(`/tmp/sherpa/models/whisper-${model}/${model}-encoder.onnx`)
  existingPaths.add(`/tmp/sherpa/models/whisper-${model}/${model}-decoder.onnx`)
  existingPaths.add(`/tmp/sherpa/models/whisper-${model}/${model}-tokens.txt`)
}

describe('transcription path helpers', () => {
  test('resolves lib dir and installed whisper model from SHOGO_SHERPA_DIR', () => {
    installSherpa('small.en')

    expect(getSherpaOfflinePath()).toBe('/tmp/sherpa/bin/sherpa-onnx-offline')
    expect(getSherpaLibDir()).toBe('/tmp/sherpa/lib')
    expect(getWhisperModelDir('small.en')).toBe('/tmp/sherpa/models/whisper-small.en')
  })
})

describe('transcribeLocal', () => {
  test('runs sherpa and parses token timestamps plus duration', async () => {
    installSherpa()
    spawnPlan.stdout = [
      'loading model',
      JSON.stringify({
        text: ' hello world ',
        tokens: ['hello', 'world'],
        timestamps: [0, 1.25],
        lang: 'en',
      }),
      'Real time factor = 0.1 / 2.5 = 0.04',
    ].join('\n')

    const result = await transcribeLocal('/audio/input.wav')

    expect(spawnCalls[0].binaryPath).toBe('/tmp/sherpa/bin/sherpa-onnx-offline')
    expect(spawnCalls[0].args).toContain('/audio/input.wav')
    expect(spawnCalls[0].args).toContain('--num-threads=4')
    // transcription.service.ts picks DYLD_LIBRARY_PATH on darwin, PATH on
    // win32, and LD_LIBRARY_PATH everywhere else. Assert against whichever
    // one the host OS actually sets so CI (Linux) and dev (macOS) both pass.
    const libEnvKey =
      process.platform === 'darwin'
        ? 'DYLD_LIBRARY_PATH'
        : process.platform === 'win32'
          ? 'PATH'
          : 'LD_LIBRARY_PATH'
    expect(spawnCalls[0].options.env[libEnvKey]).toContain('/tmp/sherpa/lib')
    expect(result).toEqual({
      text: 'hello world',
      language: 'en',
      duration: 2.5,
      segments: [
        { start: 0, end: 1.25, text: 'hello' },
        { start: 1.25, end: 1.75, text: 'world' },
      ],
    })
  })

  test('creates a single full-text segment when tokens and timestamps are absent', async () => {
    installSherpa()
    spawnPlan.stdout = JSON.stringify({ text: 'just text' })

    const result = await transcribeLocal('/audio/input.wav')

    expect(result).toEqual({
      text: 'just text',
      language: 'en',
      duration: 0,
      segments: [{ start: 0, end: 0, text: 'just text' }],
    })
  })

  test('throws when model files are missing', async () => {
    existingPaths.add('/tmp/sherpa/bin/sherpa-onnx-offline')

    await expect(transcribeLocal('/audio/input.wav')).rejects.toThrow('Whisper ONNX model')
  })

  test('surfaces spawn errors, non-zero exits, and parse failures', async () => {
    installSherpa()
    spawnPlan.error = new Error('spawn failed')
    await expect(transcribeLocal('/audio/input.wav')).rejects.toThrow('Failed to run sherpa-onnx-offline')

    spawnPlan = { code: 2, stderr: 'bad stderr' }
    await expect(transcribeLocal('/audio/input.wav')).rejects.toThrow('exited with code 2: bad stderr')

    spawnPlan = { stdout: 'not json' }
    await expect(transcribeLocal('/audio/input.wav')).rejects.toThrow('No JSON output found')
  })
})

describe('transcribeCloud and transcribe orchestrator', () => {
  test('uses OpenAI API key, default base URL, mime fallback, and response defaults', async () => {
    process.env.OPENAI_API_KEY = 'openai-key'
    const calls: any[] = []
    globalThis.fetch = (async (url: string, init: any) => {
      calls.push({ url, init })
      return Response.json({})
    }) as any

    const result = await transcribeCloud('/audio/input.unknown')

    expect(calls[0].url).toBe('https://api.openai.com/v1/audio/transcriptions')
    expect(calls[0].init.headers.Authorization).toBe('Bearer openai-key')
    expect(result).toEqual({ text: '', segments: [], language: 'en', duration: 0 })
  })

  test('falls back to cloud when local transcription fails', async () => {
    installSherpa()
    spawnPlan = { code: 1, stderr: 'local failed' }
    globalThis.fetch = (async () => Response.json({
      text: 'cloud text',
      language: 'en',
      duration: 3,
      segments: [],
    })) as any

    // The caller's own proxy credential pays for the cloud fallback; the
    // server's token is never used for audio (SHO-725).
    const result = await transcribe('/audio/input.wav', {
      preferLocal: true,
      cloudAuth: { proxyUrl: 'https://proxy.example/api/ai/v1', proxyToken: 'proxy-token' },
    })

    expect(result.text).toBe('cloud text')
  })

  test('skips local lookup when preferLocal is false', async () => {
    globalThis.fetch = (async () => Response.json({ text: 'cloud only' })) as any

    const result = await transcribe('/audio/input.wav', {
      preferLocal: false,
      language: 'fr',
      cloudAuth: { proxyUrl: 'https://proxy.example/api/ai/v1', proxyToken: 'proxy-token' },
    })

    expect(result.text).toBe('cloud only')
    expect(spawnCalls).toEqual([])
  })
})

// ═══════════════════════════════════════════════════════════════════════
// gap-closing: platform branches + parseSherpaOutput JSON catch arm
// ═══════════════════════════════════════════════════════════════════════

describe('transcribeLocal — per-platform env var selection', () => {
  const realPlatform = process.platform

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  })

  test('darwin: prepends libDir to DYLD_LIBRARY_PATH (closes L106)', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    installSherpa()
    spawnPlan.stdout = JSON.stringify({ text: 'ok', tokens: [], timestamps: [], lang: 'en' })
    await transcribeLocal('/audio/x.wav')
    expect(spawnCalls[0].options.env.DYLD_LIBRARY_PATH).toContain('/tmp/sherpa/lib')
  })

  test('win32: prepends sherpaBinDir + libDir to PATH (closes L108-109)', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    installSherpa()
    spawnPlan.stdout = JSON.stringify({ text: 'ok', tokens: [], timestamps: [], lang: 'en' })
    await transcribeLocal('/audio/x.wav')
    expect(spawnCalls[0].options.env.PATH).toContain('/tmp/sherpa/lib')
    expect(spawnCalls[0].options.env.PATH).toContain('/tmp/sherpa/bin')
  })
})

describe('parseSherpaOutput — JSON catch arm', () => {
  test('skips lines that look like JSON but fail to parse (closes L154 catch)', async () => {
    installSherpa()
    spawnPlan.stdout = [
      '{ not_actually_valid_json: yes }',
      JSON.stringify({ text: 'good', tokens: ['good'], timestamps: [0.5], lang: 'en' }),
    ].join('\n')
    const result = await transcribeLocal('/audio/x.wav')
    expect(result.text).toBe('good')
  })
})
