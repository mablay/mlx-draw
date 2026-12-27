<!--
  PendingSpriteGhost.vue — per-sprite pending indicator.

  Renders a subtle dashed ring over a busy CanvasSprite so the user can see
  at a glance which one is generating (pending). What runs and how far it is
  stands next to it at a readable size (GenerationProgress.vue).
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
  </v-group>
</template>

<script setup lang="ts">
import type { CanvasSprite } from '@/types/canvas'

defineProps<{ sprite: CanvasSprite }>()
</script>
