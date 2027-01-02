// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Which older page to ask for, if any.
 *
 * A chat painted from the device and kept current by the delta (SHO-260) has
 * never been through `loadPage`, so its collection holds only the rows the
 * delta carried: `hasMore` is false and the row count is no offset. There the
 * delta's `total`, against what is on screen, says whether older rows exist.
 */

export interface OlderMessagesInput {
  collection: {
    /** Set by `loadPage` only; 0 means no page was ever loaded. */
    total: number
    hasMore: boolean
    count: number
  }
  /** The chat's row count as of the last delta, or null if none was applied. */
  serverTotal: number | null
  /** Rows on screen. */
  shown: number
  pageSize: number
}

export function olderMessagesRequest({
  collection,
  serverTotal,
  shown,
  pageSize,
}: OlderMessagesInput): { offset: number; limit: number } | null {
  if (collection.total > 0) {
    return collection.hasMore ? { offset: collection.count, limit: pageSize } : null
  }
  if (shown === 0 || serverTotal === null || serverTotal <= shown) return null
  // Refetch what is on screen along with the page above it, so the collection
  // holds an unbroken run and ordinary paging can continue from its count.
  return { offset: 0, limit: shown + pageSize }
}
