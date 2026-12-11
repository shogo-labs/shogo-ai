// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import React, { useState } from "react"
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native"
import { AUTO_MODEL_ID } from "@shogo/model-catalog"
import { Check, ChevronDown } from "lucide-react-native"
import {
  useModelPickerList,
  type ReasoningEffort,
} from "../../lib/visible-models"
import {
  Popover,
  PopoverBackdrop,
  PopoverContent,
} from "@/components/ui/popover"

const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Xhigh",
  max: "Max",
}

interface ComposerReasoningEffortPickerProps {
  modelId: string
  selectedEffort?: ReasoningEffort
  onSelect: (modelId: string, effort: ReasoningEffort | null) => void
  disabled?: boolean
  triggerStyle?: StyleProp<ViewStyle>
  chevronColor?: string
  chevronStrokeWidth?: number
  hitSlop?: number
}

/** A separate composer control for the selected model's supported effort. */
export function ComposerReasoningEffortPicker({
  modelId,
  selectedEffort,
  onSelect,
  disabled = false,
  triggerStyle,
  chevronColor,
  chevronStrokeWidth,
  hitSlop,
}: ComposerReasoningEffortPickerProps) {
  const models = useModelPickerList()
  const [open, setOpen] = useState(false)

  if (!modelId || modelId === AUTO_MODEL_ID) return null
  const model = models.find((candidate) => candidate.id === modelId)
  if (!model || !model.reasoningEfforts?.length) return null
  const efforts = model.reasoningEfforts
  const activeEffort = selectedEffort && efforts.includes(selectedEffort) ? selectedEffort : undefined

  const currentLabel = activeEffort ? EFFORT_LABEL[activeEffort] : "Default"
  const options: Array<{ value: ReasoningEffort | null; label: string }> = [
    { value: null, label: "Default" },
    ...efforts.map((effort) => ({ value: effort, label: EFFORT_LABEL[effort] })),
  ]

  return (
    <Popover
      placement="top"
      size="xs"
      isOpen={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      trigger={(triggerProps) => (
        <Pressable
          {...triggerProps}
          hitSlop={hitSlop}
          testID="reasoning-effort-picker-trigger"
          accessibilityRole="button"
          accessibilityLabel={`Reasoning effort for ${model.displayName}: ${currentLabel}`}
          accessibilityState={{ expanded: open, disabled }}
          disabled={disabled}
          className="h-7 shrink-0 flex-row items-center gap-0.5 rounded-full bg-muted px-2.5"
          style={triggerStyle}
        >
          <Text className="text-[12px] text-foreground" numberOfLines={1}>
            {currentLabel}
          </Text>
          <ChevronDown
            className={chevronColor ? "flex-shrink-0" : "flex-shrink-0 text-muted-foreground/70"}
            color={chevronColor}
            strokeWidth={chevronStrokeWidth}
            size={12}
          />
        </Pressable>
      )}
    >
      <PopoverBackdrop />
      <PopoverContent className="w-[160px] p-1 rounded-lg">
        <View>
          {options.map((option) => {
            const selected = option.value === (activeEffort ?? null)
            return (
              <Pressable
                key={option.value ?? "default"}
                testID={`reasoning-effort-picker-${option.value ?? "default"}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={`${option.label} reasoning effort`}
                onPress={() => {
                  onSelect(modelId, option.value)
                  setOpen(false)
                }}
                className={`h-7 flex-row items-center justify-between rounded-md px-2.5 py-1 ${
                  selected ? "bg-muted" : "active:bg-muted/70"
                }`}
              >
                <Text className="text-sm text-foreground">{option.label}</Text>
                {selected ? <Check className="text-foreground" size={15} /> : null}
              </Pressable>
            )
          })}
        </View>
      </PopoverContent>
    </Popover>
  )
}
