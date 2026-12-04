// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * An in-app message link stays in the body and also renders as a quote. These
 * check which links get quote cards and that their visible source is retained.
 */

import { describe, expect, test } from 'bun:test'
import { extractMessageQuotes } from '../message-quotes'

const HOSTS = new Set(['studio.shogo.ai'])

const link = (messageId: string, conversationId = 'conv-1', extra = '') =>
  `https://studio.shogo.ai/c/${conversationId}?msg=${messageId}${extra}`

describe('extracting message quotes', () => {
  test('a link on its own line stays in the body and also creates a quote', () => {
    const text = link('m-1')
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(body).toBe(text)
    expect(quotes).toHaveLength(1)
    expect(quotes[0]!.target.messageId).toBe('m-1')
    expect(quotes[0]!.target.conversationId).toBe('conv-1')
  })

  test('a link inside a sentence stays visible and gets a quote card', () => {
    const text = `see this ${link('m-2')} before you ship`
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toHaveLength(1)
    expect(body).toBe(text)
  })

  test('a markdown link keeps its label and target in the body', () => {
    const text = `[the plan](${link('m-3')}) is approved`
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toHaveLength(1)
    expect(body).toBe(text)
  })

  test('bulleted markdown links stay visible while quote cards keep their order', () => {
    const text = `- [first](${link('m-3')})\n- [second](${link('m-4')})`
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(body).toBe(text)
    expect(quotes.map((quote) => quote.target.messageId)).toEqual(['m-3', 'm-4'])
  })

  test('the thread a reply belongs to travels with the quote', () => {
    const { quotes } = extractMessageQuotes(link('m-4', 'conv-9', '&thread=root-9'), HOSTS)
    expect(quotes[0]!.target).toEqual({ conversationId: 'conv-9', messageId: 'm-4', threadRootId: 'root-9' })
  })

  test('a link to someone else’s app is left alone', () => {
    const text = 'https://example.com/c/conv-1?msg=m-1'
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toEqual([])
    expect(body).toBe(text)
  })

  test('a link in a fenced code block is documentation, not a reference', () => {
    const text = ['```', link('m-5'), '```'].join('\n')
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toEqual([])
    expect(body).toBe(text)
  })

  test('a link in inline code is left as written', () => {
    const text = `wire it as \`${link('m-6')}\``
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toEqual([])
    expect(body).toBe(text)
  })

  test('the same message linked twice is one quote and both links stay visible', () => {
    const text = `${link('m-7')}\n\nand again ${link('m-7')}`
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toHaveLength(1)
    expect(body).toBe(text)
  })

  test('a sentence-final period is not part of the URL', () => {
    const { quotes, body } = extractMessageQuotes(`read ${link('m-8')}.`, HOSTS)
    expect(quotes).toHaveLength(1)
    expect(quotes[0]!.href.endsWith('m-8')).toBe(true)
    expect(body).toBe(`read ${link('m-8')}.`)
  })

  test('two different messages are two quotes, in order', () => {
    const { quotes } = extractMessageQuotes(`${link('m-a')}\n${link('m-b')}`, HOSTS)
    expect(quotes.map((q) => q.target.messageId)).toEqual(['m-a', 'm-b'])
  })

  test('a body with no links is returned unchanged', () => {
    const text = '# Notes\n\n- one\n- two'
    const { body, quotes } = extractMessageQuotes(text, HOSTS)
    expect(quotes).toEqual([])
    expect(body).toBe(text)
  })
})
