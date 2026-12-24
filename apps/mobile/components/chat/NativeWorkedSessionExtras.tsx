// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Live session tasks, shown inside the native "Worked" sheet instead of
 * stacked on the project composer.
 */

import { useSyncExternalStore } from "react"
import { Text, View } from "react-native"
import { useTodoStateStore } from "../../lib/todo-state-store"
import { TasksList } from "./sessionActivity"

export function NativeWorkedSessionExtras() {
  const todoStore = useTodoStateStore()
  useSyncExternalStore(todoStore.subscribe, todoStore.getVersion, todoStore.getVersion)
  const todos = todoStore.getLatest()

  if (todos.length === 0) return null

  return (
    <View className="mb-3 border-b border-border/50 pb-1">
      <View className="mb-4 gap-2">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text className="text-[15px] font-semibold text-foreground">Tasks</Text>
          <Text className="text-[13px] text-muted-foreground">
            {todos.filter((t) => t.status === "completed").length}/{todos.length} complete
          </Text>
        </View>
        <TasksList todos={todos} variant="sheet" />
      </View>
    </View>
  )
}
