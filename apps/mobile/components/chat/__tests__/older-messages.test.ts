// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from "bun:test"
import { olderMessagesRequest } from "../older-messages"

const unpaged = { total: 0, hasMore: false, count: 1 }

describe("olderMessagesRequest", () => {
  test("a paged collection pages on from its own count", () => {
    const collection = { total: 260, hasMore: true, count: 50 }
    expect(olderMessagesRequest({ collection, serverTotal: null, shown: 50, pageSize: 50 })).toEqual({
      offset: 50,
      limit: 50,
    })
  })

  test("a paged collection at the oldest row asks for nothing, whatever the delta said", () => {
    const collection = { total: 40, hasMore: false, count: 40 }
    expect(olderMessagesRequest({ collection, serverTotal: 260, shown: 40, pageSize: 50 })).toBeNull()
  })

  test("a chat painted from the device refetches the screen plus one page", () => {
    expect(olderMessagesRequest({ collection: unpaged, serverTotal: 260, shown: 50, pageSize: 50 })).toEqual({
      offset: 0,
      limit: 100,
    })
  })

  test("a delta that carried many rows still counts as unpaged", () => {
    const collection = { total: 0, hasMore: false, count: 60 }
    expect(olderMessagesRequest({ collection, serverTotal: 260, shown: 100, pageSize: 50 })).toEqual({
      offset: 0,
      limit: 150,
    })
  })

  test("asks for nothing when the screen already holds the whole chat", () => {
    expect(olderMessagesRequest({ collection: unpaged, serverTotal: 20, shown: 20, pageSize: 50 })).toBeNull()
  })

  test("asks for nothing before a delta or before anything is painted", () => {
    expect(olderMessagesRequest({ collection: unpaged, serverTotal: null, shown: 50, pageSize: 50 })).toBeNull()
    expect(olderMessagesRequest({ collection: unpaged, serverTotal: 260, shown: 0, pageSize: 50 })).toBeNull()
  })
})
