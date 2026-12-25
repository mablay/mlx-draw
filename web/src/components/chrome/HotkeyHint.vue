<!--
  HotkeyHint.vue — the keycap for one hotkey, showing the user's effective
  combo (@doc docs/frontend/hotkeys.md#displaying-shortcuts). Renders
  nothing when the binding is unbound. Several ids render one keycap joined
  by " · " (Magic Mask's Remove answers to two bindings).
-->
<template>
  <kbd v-if="label">{{ label }}</kbd>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { HotkeyId } from '@/types/hotkey'
import { hotkeyLabel } from '@/hotkeys/format'

const props = defineProps<{ id: HotkeyId | readonly HotkeyId[] }>()

const label = computed(() => {
  const ids: readonly HotkeyId[] = typeof props.id === 'string' ? [props.id] : props.id
  return ids
    .map(hotkeyLabel)
    .filter((text) => text !== '')
    .join(' · ')
})
</script>
