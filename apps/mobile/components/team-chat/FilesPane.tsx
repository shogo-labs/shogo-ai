// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Files shared in a conversation: search by name, filter by kind, open a
 * file, or jump to the message that shared it.
 */
import { useCallback, useState } from 'react'
import { FlatList, Image, Pressable, Text, TextInput, View } from 'react-native'
import { Download, MessageSquare, Paperclip, Search, X } from 'lucide-react-native'
import { cn } from '@shogo/shared-ui/primitives'
import { SegmentedFilter } from '../phone/SegmentedFilter'
import { useConversationFiles } from '../../hooks/useConversationFiles'
import { useDebouncedValue } from '../../hooks/useDebouncedValue'
import { formatFileSize } from '../../lib/composer-attachments'
import { absoluteApiUrl, type ConversationFile, type ConversationFileKind } from '../../lib/team-chat-api'
import { downloadAttachment } from '../../lib/attachment-download'
import { parseInAppFileHref, shareFileErrorText } from '../../lib/share-file-links'
import { useChatShareFileOpener } from '../chat/share-file-context'
import { fileTypeMeta } from '../../lib/file-type'
import { openExternalLink } from '../../lib/open-external-link';
import { PhoneScreenHeader, usePhoneScreenHeaderInset } from '../layout/PhoneScreenHeader';
import { Spinner } from '@/components/ui/spinner'

type KindFilter = 'all' | ConversationFileKind

const KINDS = [
  { value: 'all', label: 'All' },
  { value: 'image', label: 'Images' },
  { value: 'document', label: 'Documents' },
  { value: 'other', label: 'Other' },
] as const

export interface FilesPaneProps {
  workspaceId: string
  conversationId: string
  title: string
  onClose: () => void
  onShowInChat: (file: ConversationFile) => void
  /** Phone: the pane is full-screen under the DM's floating glass header. */
  floating?: boolean
}

export function FilesPane({ workspaceId, conversationId, title, onClose, onShowInChat, floating }: FilesPaneProps) {
  const header = usePhoneScreenHeaderInset()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const q = useDebouncedValue(query)
  const { files, loading, loadingMore, error, hasMore, loadMore } = useConversationFiles(workspaceId, conversationId, {
    q,
    kind: kind === 'all' ? undefined : kind,
  })
  const filtered = !!q.trim() || kind !== 'all'
  // What is loaded so far, with a `+` while more pages exist — there is no
  // server-side total, so the header says what it actually has.
  const count = files.length ? ` · ${files.length}${hasMore ? '+' : ''}` : ''

  return (
    <View className="flex-1 bg-background" testID="files-pane">
      {floating ? (
        <PhoneScreenHeader
          title={`Files in ${title}${count}`}
          closeLabel="Close files"
          closeTestID="files-close"
          onClose={onClose}
          onLayout={header.onLayout}
        />
      ) : (
        <View className="flex-row items-center gap-2 border-b border-border px-3 py-2">
          <Paperclip size={16} className="text-muted-foreground" />
          <Text className="min-w-0 flex-1 text-sm font-semibold text-foreground" numberOfLines={1} testID="files-pane-title">
            Files in {title}{count}
          </Text>
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close files" className="rounded-md p-1 active:bg-muted">
            <X size={16} className="text-muted-foreground" />
          </Pressable>
        </View>
      )}
      <View className="gap-2 border-b border-border px-3 py-2" style={floating ? { paddingTop: header.height + 8 } : undefined}>
        <View className="flex-row items-center gap-2 rounded-md border border-border bg-card px-2">
          <Search size={14} className="text-muted-foreground" />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search files by name"
            placeholderTextColor="#9ca3af"
            className="min-w-0 flex-1 py-1.5 text-sm text-foreground"
            accessibilityLabel="Search files"
            testID="files-search"
          />
        </View>
        <SegmentedFilter options={KINDS} value={kind} onChange={setKind} equalWidth testID="files-kind" />
      </View>
      {error ? <Text className="px-3 py-2 text-xs text-destructive">{error}</Text> : null}
      <FlatList
        data={files}
        keyExtractor={(f) => f.id}
        renderItem={({ item }) => (
          <FileRow file={item} workspaceId={workspaceId} onShowInChat={() => onShowInChat(item)} />
        )}
        onEndReached={hasMore ? () => void loadMore() : undefined}
        onEndReachedThreshold={0.5}
        ListEmptyComponent={
          loading ? (
            <View className="items-center py-10"><Spinner /></View>
          ) : (
            <Text className="px-6 py-10 text-center text-sm text-muted-foreground">
              {filtered ? 'No files match.' : 'No files have been shared here yet.'}
            </Text>
          )
        }
        ListFooterComponent={loadingMore ? <View className="items-center py-3"><Spinner size="small" /></View> : null}
      />
    </View>
  )
}

function FileRow({
  file,
  workspaceId,
  onShowInChat,
}: {
  file: ConversationFile
  /** The channel's workspace: a `file://` row is read from its runtime (SHO-630). */
  workspaceId: string
  onShowInChat: () => void
}) {
  const url = absoluteApiUrl(file.url)
  const openShareFile = useChatShareFileOpener()
  const meta = fileTypeMeta(file.name, file.mimeType)
  const date = new Date(file.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  // A row stored at 0 bytes never really arrived: opening or downloading it
  // would only produce an empty file, so the row says so and stays inert.
  const empty = file.size === 0
  const emptyText = shareFileErrorText('empty_file')
  // The app serves this file itself, so opening it belongs in the app's own
  // viewer — `Linking.openURL` is a new browser tab on the URL (SHO-80).
  const openFile = useCallback(() => {
    if (empty) return
    const served = parseInAppFileHref(url)
    if (served && openShareFile) openShareFile({ ...served, name: file.name, workspaceId })
    else void openExternalLink(url)
  }, [empty, file.name, openShareFile, url, workspaceId])
  return (
    <View className="flex-row items-center gap-3 border-b border-border/60 px-3 py-2" testID={`file-row-${file.id}`}>
      <Pressable
        onPress={openFile}
        disabled={empty}
        accessibilityRole={empty ? undefined : 'link'}
        accessibilityLabel={empty ? `${file.name} — upload failed, 0 bytes` : `Open ${file.name}`}
        accessibilityHint={empty ? emptyText : undefined}
        className="min-w-0 flex-1 flex-row items-center gap-3"
      >
        {file.kind === 'image' ? (
          <Image source={{ uri: url }} className="rounded border border-border" style={{ width: 36, height: 36 }} resizeMode="cover" />
        ) : (
          <View className="items-center justify-center rounded" style={{ width: 36, height: 36, backgroundColor: meta.color }}>
            <Text className="text-[10px] font-bold text-white" numberOfLines={1}>{meta.glyph}</Text>
          </View>
        )}
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-medium text-foreground" numberOfLines={1}>{file.name}</Text>
          <Text className={cn('text-[11px]', empty ? 'text-destructive' : 'text-muted-foreground')} numberOfLines={1}>
            {empty
              ? `Upload failed · 0 bytes · ${file.uploadedBy.name} · ${date}`
              : `${file.uploadedBy.name} · ${date} · ${formatFileSize(file.size)}`}
          </Text>
        </View>
      </Pressable>
      <Pressable
        onPress={() => void downloadAttachment(url, file.name)}
        disabled={empty}
        accessibilityRole="button"
        accessibilityLabel={empty ? `Download ${file.name} unavailable` : `Download ${file.name}`}
        accessibilityHint={empty ? emptyText : undefined}
        accessibilityState={{ disabled: empty }}
        className={cn('rounded-md p-1.5 active:bg-muted', empty && 'opacity-40')}
      >
        <Download size={15} className="text-muted-foreground" />
      </Pressable>
      <Pressable onPress={onShowInChat} accessibilityRole="button" accessibilityLabel={`Show ${file.name} in chat`} className="rounded-md p-1.5 active:bg-muted">
        <MessageSquare size={15} className="text-muted-foreground" />
      </Pressable>
    </View>
  )
}
