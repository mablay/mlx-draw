<!--
  ModifierGestureHud.vue — transient component per @doc docs/ux-layout.md#layering-model. Shows a small label + live delta while a brush-tool modifier gesture is
  in progress. Tracks the start pointer so the label sits next to the
  pointer as it moves. No actual brush property is mutated yet — this is a
  state stub only.
-->
<template>
  <div v-if="visible" class="gesture-hud" :style="{ left: `${styleLeft}px`, top: `${styleTop}px` }">
    <span class="prop">{{ activeProperty }}</span>
    <span class="delta">{{ formattedDelta }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { usePointerSession } from '@/composables/usePointerSession'
import { useSessionDrivenPanel } from '@/composables/usePanelVisibility'
import { useSessionState } from '@/composables/useSessionState'

const ps = usePointerSession()
const session = useSessionState()

const { visible } = useSessionDrivenPanel(session.pointerSession)

const activeProperty = computed(() => ps.activeProperty.value ?? '?')

const formattedDelta = computed(() => {
  const d = ps.delta.value
  if (!ps.activeProperty.value) return ''
  const axis = ps.activeProperty.value === 'hardness' ? d.y : d.x
  return `${axis > 0 ? '+' : ''}${axis.toFixed(0)}px`
})

const styleLeft = computed(() => (ps.liveGesture.value?.currentPointer.x ?? 0) + 16)
const styleTop = computed(() => (ps.liveGesture.value?.currentPointer.y ?? 0) + 16)
</script>

<style scoped>
.gesture-hud {
  position: fixed;
  display: inline-flex;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 4px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #ffcc66;
  color: #ffcc66;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  z-index: 20;
  pointer-events: none;
}
.prop {
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-weight: 600;
}
</style>
