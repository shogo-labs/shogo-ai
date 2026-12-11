// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-704: a team-chat thread pinned to the viewer's own sidebar. The Pinned
 * section leads the Channels panel, and the thread pane's header toggles the
 * same pin.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

let chat: any
let pins: any[] = []
let pinnedToggle = false
const pinCalls: any[] = []
const opened: any[] = []
const here = fileURLToPath(new URL('.', import.meta.url))

mock.module('react-native', () =>
  createReactNativeMock({
    Platform: { OS: 'web', select: (s: any) => s.web ?? s.default },
    Pressable: ({ accessibilityLabel, children, onPress, 'aria-expanded': expanded }: any) =>
      createElement('button', { 'aria-label': accessibilityLabel, 'aria-expanded': expanded, onClick: onPress }, children),
  } as any),
)
mock.module('expo-router', () => ({
  useRouter: () => ({ push: () => {}, setParams: () => {} }),
  useGlobalSearchParams: () => ({}),
}))
mock.module('@shogo/shared-ui/primitives', () => ({ cn: (...args: unknown[]) => args.filter(Boolean).join(' ') }))
mock.module('lucide-react-native', () => {
  const Icon = () => createElement('span')
  return {
    Bell: Icon, ChevronDown: Icon, ChevronRight: Icon, Hash: Icon, Keyboard: Icon, Lock: Icon, Mail: Icon,
    MessageSquare: Icon, MessagesSquare: Icon, Pencil: Icon, Pin: Icon, PinOff: Icon, Plus: Icon, Radio: Icon, Search: Icon,
    UserPlus: Icon, Users: Icon, Bot: Icon,
  }
})
mock.module(resolve(here, '../TeamChatSidebarProvider'), () => ({ useTeamChatNav: () => chat }))
mock.module(resolve(here, '../PresenceDot'), () => ({ PresenceDot: () => null }))
mock.module(resolve(here, '../InlineMarkdown'), () => ({ InlineMarkdown: ({ children }: any) => children }))
mock.module(resolve(here, '../../../hooks/usePermissions'), () => ({
  usePermissions: () => ({ can: () => false, canInvite: false, loading: false }),
}))
mock.module(resolve(here, '../../workspace/invite-dialog-context'), () => ({
  useInviteDialog: () => ({ openInviteDialog: () => {}, closeInviteDialog: () => {} }),
  useInviteDialogOptional: () => null,
}))
mock.module(resolve(here, '../../../hooks/useChatItems'), () => ({
  useHasDraft: () => false,
  useThreadPins: () => pins,
  useIsThreadPinned: () => pinnedToggle,
  setThreadPinned: async (...args: any[]) => {
    pinCalls.push(args)
  },
}))
mock.module(resolve(here, '../../../lib/team-chat-api'), () => ({
  absoluteApiUrl: (url: string) => url,
  conversationTitle: (c: any) => c.name ?? 'DM',
  isSelfDm: () => false,
}))
mock.module(resolve(here, '../../../lib/team-chat-nav'), () => ({
  openConversationTarget: (_router: any, target: any) => opened.push(target),
}))

const { ChannelsPanel } = await import('../panels/ChannelsPanel')
const { ThreadPinButton } = await import('../ThreadPinButton')

const channel = (id: string, over: Record<string, unknown> = {}) => ({
  id, workspaceId: 'w1', kind: 'public', name: id, slug: id, topic: null, lastSeq: 1, lastMessageAt: null,
  archivedAt: null, createdAt: '2026-09-01T00:00:00Z', joined: true, starred: false, muted: false,
  notifyLevel: 'all', lastReadSeq: 1, unreadCount: 0, mentionCount: 0, ...over,
})

const pin = (over: Record<string, unknown> = {}) => ({
  conversationId: 'c1',
  conversation: { id: 'c1', kind: 'public', name: 'shogo-dev', slug: 'shogo-dev' },
  threadRootId: 'root-1',
  title: 'SHO-704 Pin a team-chat thread to my sidebar',
  replyCount: 3,
  lastReplyAt: '2026-12-11T12:00:00Z',
  unread: false,
  pinnedAt: '2026-12-11T11:00:00Z',
  ...over,
})

function setChat(list: any[], activeId: string | null = null) {
  chat = {
    enabled: true, workspaceId: 'w1', list, activeId,
    openConversation: mock((_c: any) => {}), startCreate: () => {}, openShortcuts: () => {},
  }
}

beforeEach(() => {
  pins = []
  pinnedToggle = false
  pinCalls.length = 0
  opened.length = 0
  setChat([channel('shogo-dev')])
})

afterEach(() => cleanup())

describe('the Pinned section', () => {
  test('leads the panel with the thread title and its channel', () => {
    pins = [pin()]
    render(<ChannelsPanel />)
    const row = screen.getByLabelText('SHO-704 Pin a team-chat thread to my sidebar, pinned thread in #shogo-dev')
    expect(row.textContent).toContain('#shogo-dev')
    const labels = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent ?? '')
    expect(labels.findIndex((l) => l.startsWith('SHO-704'))).toBeLessThan(labels.indexOf('shogo-dev'))
  })

  test('opens that exact thread and unpins without opening it', () => {
    pins = [pin()]
    render(<ChannelsPanel />)
    fireEvent.click(screen.getByLabelText('SHO-704 Pin a team-chat thread to my sidebar, pinned thread in #shogo-dev'))
    expect(opened).toEqual([{ conversationId: 'c1', thread: 'root-1' }])

    fireEvent.click(screen.getByLabelText('Unpin SHO-704 Pin a team-chat thread to my sidebar from sidebar'))
    expect(pinCalls).toEqual([['root-1', 'root-1', 'w1', false]])
    expect(opened).toHaveLength(1)
  })

  test('is absent when nothing is pinned, and marks an unread thread', () => {
    render(<ChannelsPanel />)
    expect(screen.queryByText('Pinned')).toBeNull()
    cleanup()

    pins = [pin({ unread: true })]
    render(<ChannelsPanel />)
    expect(screen.getByText('Pinned')).toBeTruthy()
    expect(
      screen.getByLabelText('SHO-704 Pin a team-chat thread to my sidebar, pinned thread in #shogo-dev, unread'),
    ).toBeTruthy()
  })
})

describe('the thread pane header pin', () => {
  test('pins when unpinned and unpins when pinned', () => {
    const { rerender } = render(<ThreadPinButton workspaceId="w1" threadRootId="root-1" />)
    fireEvent.click(screen.getByLabelText('Pin to sidebar'))
    expect(pinCalls[0]).toEqual(['root-1', 'root-1', 'w1', true])

    pinnedToggle = true
    rerender(<ThreadPinButton workspaceId="w1" threadRootId="root-1" />)
    fireEvent.click(screen.getByLabelText('Unpin from sidebar'))
    expect(pinCalls[1]).toEqual(['root-1', 'root-1', 'w1', false])
  })
})
