<!--
  ExpandFrameHandles.vue — hosted inside OverlayLayer (z1).

  Expand's target frame on the canvas: the session frame drawn and dragged
  through the shared handles (SpriteFrameHandles). Shown while the Generate
  tool is active in Expand mode with exactly one idle sprite selected. The
  label beside a dragged handle shows the frame size, the length added or
  cropped per side and the new area's detail, or why the frame cannot
  render. (@doc docs/frontend/expand.md#handles)
-->
<template>
  <SpriteFrameHandles
    :sprite="sprite"
    :extension="extension"
    :label="label"
    @change="frame.setExtension"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { expandReadoutLines } from '@/canvas/expandHandles'
import { expandRefusalMessage } from '@/canvas/expandPlan'
import { NO_MARGINS } from '@/canvas/changeMask'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useExpandPreview } from '@/composables/useExpandPreview'
import SpriteFrameHandles from './SpriteFrameHandles.vue'

const frame = useExpandFrame()
const preview = useExpandPreview()

const sprite = computed(() => (preview.frameShown.value ? preview.sprite.value : null))
const extension = computed(() =>
  sprite.value ? frame.extensionFor(sprite.value.id) : { ...NO_MARGINS },
)

const label = computed(() => {
  const planned = preview.planned.value
  if (!sprite.value || !planned) return []
  if (planned.ok) return expandReadoutLines(planned.plan.readout)
  const { width, height } = sprite.value.content
  const e = extension.value
  return [
    `${width + e.left + e.right} × ${height + e.top + e.bottom}`,
    expandRefusalMessage(planned.reason),
  ]
})
</script>
