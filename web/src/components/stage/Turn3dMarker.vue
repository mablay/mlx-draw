<!--
  Turn3dMarker.vue — hosted inside MagicMaskLayer's Konva layer (the stage
  keeps to five layers; the two sessions never overlap).

  The 3D Turn session's canvas overlay: the pivot marker (a ring with a dot),
  shown while a mesh is being turned. The turned picture itself is drawn by
  the sprite's own node (WorldSpriteNode), at the sprite's z-position; this
  layer only marks the pivot the next turn acts about. Marker sizes divide by
  the stage zoom so they stay constant on screen. It never listens, so it
  cannot swallow the session's hit tests.
-->
<template>
  <v-group v-if="marker" :config="{ name: 'turn-3d-marker', listening: false }">
    <v-circle :config="marker.ring" />
    <v-circle :config="marker.dot" />
  </v-group>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useTurn3d } from '@/composables/useTurn3d'

const turn = useTurn3d()
const doc = useDocumentReader()

const RING_RADIUS_PX = 9
const DOT_RADIUS_PX = 2.5

const marker = computed(() => {
  const at = turn.pivotMarker.value
  if (!at || turn.state.value !== 'turning') return null
  const { zoom } = doc.canvasSettings.value
  const unit = zoom > 0 ? 1 / zoom : 1
  return {
    ring: {
      x: at.x,
      y: at.y,
      radius: RING_RADIUS_PX * unit,
      stroke: '#ffffff',
      strokeWidth: 1.5 * unit,
      shadowColor: '#000000',
      shadowBlur: 3,
      shadowOpacity: 0.8,
    },
    dot: { x: at.x, y: at.y, radius: DOT_RADIUS_PX * unit, fill: '#2f5cff' },
  }
})
</script>
