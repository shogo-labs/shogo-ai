// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Settings → Backup & export.
 *
 * A thin frame around {@link WorkspaceExportSection}: this view owns the page
 * padding and the heading, the section owns the two cards (export + import) so
 * the same section can be dropped into a channel doc or a project panel later.
 *
 * It also owns the `?move=` deep link: the project menu's "Move to a cloud
 * workspace…" opens `?tab=data&move=desktop_to_cloud&…` and this view hands the
 * parsed preselection to {@link WorkspaceMoveSection} and scrolls it into view
 * (SHO-678). Nothing moves until the person clicks Review → Start.
 */

import { useCallback, useMemo, useRef } from 'react'
import { ScrollView, View, type LayoutChangeEvent } from 'react-native'
import { useLocalSearchParams } from 'expo-router'
import { parseWorkspaceMoveParams } from '../../lib/workspace-move-deeplink'
import { Text } from './account-sheet-chrome'
import { WorkspaceExportSection } from './WorkspaceExportSection'
import { WorkspaceMoveSection } from './WorkspaceMoveSection'

export function WorkspaceExportView() {
  const params = useLocalSearchParams<{
    move?: string
    destination?: string
    project?: string
  }>()
  const initial = useMemo(
    () => parseWorkspaceMoveParams(params as Record<string, string | string[] | undefined>),
    [params],
  )

  const scrollRef = useRef<ScrollView>(null)
  const moveOffset = useRef<number | null>(null)
  const revealed = useRef(false)

  const revealMove = useCallback(() => {
    if (!initial || revealed.current || moveOffset.current == null) return
    revealed.current = true
    scrollRef.current?.scrollTo({ y: Math.max(moveOffset.current - 12, 0), animated: true })
  }, [initial])

  const onMoveLayout = useCallback(
    (event: LayoutChangeEvent) => {
      moveOffset.current = event.nativeEvent.layout.y
      revealMove()
    },
    [revealMove],
  )

  return (
    <ScrollView
      ref={scrollRef}
      className="flex-1"
      contentContainerStyle={{ paddingBottom: 48 }}
      showsVerticalScrollIndicator={false}
    >
      <View className="gap-4 px-4 pt-4 sm:px-6">
        <View className="gap-1">
          <Text className="text-xl font-semibold">Backup &amp; export</Text>
          <Text className="text-sm text-muted-foreground">
            Download everything that belongs to this workspace as one archive, restore one, or
            move the workspace to the other side without an archive at all.
          </Text>
        </View>
        <WorkspaceExportSection />
        <View onLayout={onMoveLayout}>
          <WorkspaceMoveSection initial={initial} />
        </View>
      </View>
    </ScrollView>
  )
}
