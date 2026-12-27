<!--
  CropOverlay.vue — hosted inside OverlayLayer (z1).

  The Crop tool on the canvas (@doc docs/frontend/crop.md#the-frame): the
  part of the sprite that will be cut away, dimmed, and the frame with its
  handles (SpriteFrameHandles). The label beside a dragged handle shows the
  size that is kept. The dimming never listens to the pointer, and stays
  mounted: a node added later would be drawn over the handles.
-->
<template>
  <v-shape :config="dim" />
  <SpriteFrameHandles
    :sprite="crop.sprite.value"
    :extension="crop.extension.value"
    :label="label"
    @change="crop.setExtension"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type Konva from 'konva'
import { extendedSize, NO_MARGINS } from '@/canvas/changeMask'
import { frameCorners } from '@/canvas/frameHandles'
import { useCrop } from '@/composables/useCrop'
import SpriteFrameHandles from './SpriteFrameHandles.vue'
import type { Vector2 } from '@/types/canvas'

const crop = useCrop()

const label = computed(() => {
  if (!crop.sprite.value) return []
  const { width, height } = extendedSize(crop.sprite.value, crop.extension.value)
  return [`${width} × ${height}`]
})

function trace(ctx: Konva.Context, corners: readonly Vector2[]): void {
  corners.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)))
  ctx.closePath()
}

const dim = computed(() => {
  const sprite = crop.sprite.value
  if (!sprite || !crop.plan.value) return { visible: false, listening: false }
  const outer = frameCorners(sprite, NO_MARGINS)
  // Wound the other way, the kept rect punches a hole (non-zero fill).
  const inner = [...frameCorners(sprite, crop.extension.value)].reverse()
  return {
    fill: 'rgba(0, 0, 0, 0.6)',
    listening: false,
    visible: true,
    sceneFunc(ctx: Konva.Context, shape: Konva.Shape) {
      ctx.beginPath()
      trace(ctx, outer)
      trace(ctx, inner)
      ctx.fillStrokeShape(shape)
    },
  }
})
</script>
