<!--
  PendingSpriteGhost.vue — per-sprite pending indicator.

  Renders a subtle dashed ring + label over a busy CanvasSprite so the
  user can see at a glance which one is generating (pending). No real
  spinner, per @doc docs/ux-layout.md#layout-principles "the canvas itself communicates state".
-->
<template>
  <v-group :config="{ listening: false }">
    <v-rect
      :config="{
        x: 0,
        y: 0,
        width: sprite.composite.width,
        height: sprite.composite.height,
        stroke: '#ffcc66',
        strokeWidth: 2,
        dash: [8, 6],
        listening: false,
      }"
    />
    <v-text
      :config="{
        x: 8,
        y: 8,
        text: label,
        fontSize: 14,
        fill: '#ffcc66',
        listening: false,
      }"
    />
  </v-group>
</template>

<script setup lang="ts">
import type { CanvasSprite } from '@/types/canvas'

withDefaults(defineProps<{ sprite: CanvasSprite; label?: string }>(), {
  label: 'generating…',
})
</script>
