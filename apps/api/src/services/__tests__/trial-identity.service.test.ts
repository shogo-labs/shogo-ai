// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The identity keys the trial link check compares (SHO-693), and the
 * guarantee that recording a sighting can never break a sign-up, sign-in or
 * checkout (acceptance criterion 10).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { emailLocalPartStem, normalizeDisplayName } from '../../lib/identity-keys'

type Row = Record<string, any>
const sightings: Row[] = []
let failNextWrite = false

const prismaDouble = {
  accountNetworkSighting: {
    findFirst: async () => null,
    create: async ({ data }: { data: Row }) => {
      if (failNextWrite) throw new Error('database is down')
      sightings.push(data)
      return data
    },
    update: async () => {
      if (failNextWrite) throw new Error('database is down')
      return null
    },
  },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaDouble }))

const identity = await import('../trial-identity.service')

beforeEach(() => {
  sightings.length = 0
  failNextWrite = false
})

describe('normalizeDisplayName', () => {
  test('collapses case, width and whitespace and needs two tokens', () => {
    expect(normalizeDisplayName('  Vadim   CHUDIN ')).toBe('vadim chudin')
    expect(normalizeDisplayName('Ｖａｄｉｍ Chudin')).toBe('vadim chudin')
    expect(normalizeDisplayName('Vadim')).toBeNull()
    expect(normalizeDisplayName('')).toBeNull()
    expect(normalizeDisplayName(null)).toBeNull()
  })
})

describe('emailLocalPartStem', () => {
  test('strips digits, dots, underscores and dashes, and needs five characters', () => {
    expect(emailLocalPartStem('vadim.chudin91@gmail.com')).toBe('vadimchudin')
    expect(emailLocalPartStem('vadimchudin2000@example.org')).toBe('vadimchudin')
    expect(emailLocalPartStem('v.chudin+tag@gmail.com')).toBe('vchudin')
    expect(emailLocalPartStem('abc@example.com')).toBeNull()
    expect(emailLocalPartStem(null)).toBeNull()
  })
})

describe('card identity normalisation', () => {
  test('a cardholder name compares case- and punctuation-insensitively', () => {
    expect(identity.normalizeCardholderName('  Vadim  CHUDIN ')).toBe('vadim chudin')
    expect(identity.normalizeCardholderName('Vadim Chudin, Ltd.')).toBe('vadim chudin ltd')
    expect(identity.normalizeCardholderName(null)).toBeNull()
  })

  test('a postal code ignores spacing and case', () => {
    expect(identity.normalizeBillingPostal('sw1a 1aa')).toBe('SW1A1AA')
  })
})

describe('recordAccountNetworkSighting (AC10)', () => {
  const request = { ip: '137.184.0.1', ipPrefix: '137.184.0.1', country: 'BY', deviceId: null, e2eAllowlisted: false }

  test('a successful write records the network and whether it is hosted', async () => {
    await identity.recordAccountNetworkSighting({ userId: 'u-1', request, source: 'session' })
    expect(sightings).toHaveLength(1)
    expect(sightings[0]).toMatchObject({
      userId: 'u-1',
      ipPrefix: '137.184.0.1',
      hosting: true,
      source: 'session',
    })
  })

  test('a failed write never throws, so a sign-in is not blocked', async () => {
    failNextWrite = true
    await expect(
      identity.recordAccountNetworkSighting({ userId: 'u-1', request, source: 'session' }),
    ).resolves.toBeUndefined()
    expect(sightings).toHaveLength(0)
  })

  test('a request with no network writes nothing', async () => {
    await identity.recordAccountNetworkSighting({
      userId: 'u-1',
      request: { ip: null, ipPrefix: null, country: null, deviceId: null, e2eAllowlisted: false },
      source: 'signup',
    })
    expect(sightings).toHaveLength(0)
  })
})
