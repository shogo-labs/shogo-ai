// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Test-only stub for `expo-image`.
 *
 * The real module is a native view: importing it under happy-dom pulls in
 * Flow-typed React Native internals that Bun's parser rejects, so any suite
 * that renders a component with a buddy (or any other expo-image use) died at
 * module load. Tests never assert on pixels — they need a component that
 * renders *something* without throwing, and carries the source through so a
 * test can tell which render a screen asked for.
 */
import { createElement, forwardRef } from 'react'

function resolveSource(source: unknown): string | undefined {
  if (typeof source === 'string') return source
  if (typeof source === 'number') return String(source)
  if (source && typeof source === 'object') {
    const record = source as { uri?: unknown; src?: unknown }
    return typeof record.uri === 'string' ? record.uri : typeof record.src === 'string' ? record.src : undefined
  }
  return undefined
}

export const Image = forwardRef<unknown, Record<string, unknown>>(function Image(props, ref) {
  const { source, style, accessible, ...rest } = props
  return createElement('img', {
    ...rest,
    ref,
    style,
    'aria-hidden': accessible === false ? true : undefined,
    'data-expo-image': resolveSource(source) ?? '',
  })
})

export const ImageBackground = Image

export default { Image, ImageBackground }
