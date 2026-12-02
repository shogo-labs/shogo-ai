// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

export const ISLAND_MAX_FILES = 10
/**
 * The cloud ceiling for one attachment, in bytes. The island runs inside the
 * desktop app, which is local mode and has no ceiling (SHO-627); this is the
 * number a cloud workspace's API still enforces, and the value to pass when a
 * caller wants the cloud check applied here too.
 */
export const ISLAND_MAX_FILE_SIZE = 500 * 1024 * 1024
export const ISLAND_MAX_ARCHIVE_SIZE = ISLAND_MAX_FILE_SIZE

export function isIslandArchive(name: string, type = ''): boolean {
  const lowerName = name.toLowerCase()
  const lowerType = type.toLowerCase()
  return (
    lowerName.endsWith('.zip') ||
    lowerName.endsWith('.shogo') ||
    lowerName.endsWith('.shogo-project') ||
    lowerType === 'application/zip' ||
    lowerType === 'application/x-zip-compressed'
  )
}

function formatMb(bytes: number): string {
  return `${bytes / (1024 * 1024)}MB`
}

export interface IslandFileLimits {
  /** Omitted or `null` = no ceiling. */
  maxFileSizeBytes?: number | null
}

export function validateIslandFiles(
  files: readonly { name: string; size: number; type: string }[],
  limits: IslandFileLimits = {},
): string | null {
  if (files.length > ISLAND_MAX_FILES) {
    return `Maximum ${ISLAND_MAX_FILES} files allowed`
  }
  const limit = limits.maxFileSizeBytes ?? null
  if (limit === null) return null
  for (const file of files) {
    if (file.size > limit) {
      return `File "${file.name}" exceeds ${formatMb(limit)} limit`
    }
  }
  return null
}
