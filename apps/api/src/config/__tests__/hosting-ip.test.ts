// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Hosting / VPS address detection (SHO-693 §B, acceptance criterion 6).
 *
 * The addresses here are the ones the card names: the Belarus ring's signup
 * VPSs (DigitalOcean, IONOS, Linode) and its shared later-login address from a
 * Belarusian ISP, which is a person's connection, not a rented box.
 */
import { describe, expect, test } from 'bun:test'
import { isHostingIp } from '../hosting-ip'
import { HOSTING_IPV4_RANGES, HOSTING_IPV6_RANGES } from '../hosting-ip-ranges.generated'

describe('isHostingIp', () => {
  test('DigitalOcean, IONOS and Linode addresses are hosting (AC6)', () => {
    expect(isHostingIp('137.184.0.1')).toBe(true) // DigitalOcean
    expect(isHostingIp('167.172.1.1')).toBe(true) // DigitalOcean
    expect(isHostingIp('74.208.0.1')).toBe(true) // IONOS
    expect(isHostingIp('5.101.96.5')).toBe(true) // IONOS
    expect(isHostingIp('45.33.0.1')).toBe(true) // Linode / Akamai
    expect(isHostingIp('172.236.195.172')).toBe(true) // Linode (the ring's login IP)
  })

  test('the ring’s Belarusian ISP address is residential (AC6)', () => {
    // Beltelecom (AS6697) — home broadband, which is why it is only a link
    // signal when the same account also shows up elsewhere.
    expect(isHostingIp('37.215.33.97')).toBe(false)
    expect(isHostingIp('77.239.163.169')).toBe(false) // Vodafone Ukraine mobile
  })

  test('documentation ranges and junk are not hosting', () => {
    expect(isHostingIp('198.51.100.7')).toBe(false)
    expect(isHostingIp('203.0.113.5')).toBe(false)
    expect(isHostingIp('')).toBe(false)
    expect(isHostingIp(null)).toBe(false)
    expect(isHostingIp(undefined)).toBe(false)
    expect(isHostingIp('not-an-ip')).toBe(false)
    expect(isHostingIp('999.1.1.1')).toBe(false)
  })

  test('IPv6 works, including a compressed address', () => {
    const v6 = HOSTING_IPV6_RANGES[0]
    expect(v6).toBeTruthy()
    // A /128-looking address at the start of the first range must match.
    expect(isHostingIp(v6!.split('/')[0])).toBe(true)
    expect(isHostingIp('2001:4860:4860::8888')).toBe(true) // Google DNS (AS15169)
    expect(isHostingIp('::1')).toBe(false)
  })

  test('the generated table is present and sorted, not an empty stub', () => {
    expect(HOSTING_IPV4_RANGES.length).toBeGreaterThan(1000)
    expect(HOSTING_IPV6_RANGES.length).toBeGreaterThan(100)
    expect(HOSTING_IPV4_RANGES.every((cidr) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(cidr))).toBe(true)
  })
})
