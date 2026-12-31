<!--
  ResolutionMapOverlay.vue — the resolution map, shown while its key or button is held
  (@doc docs/frontend/resolution-map.md).

  Ordinary DOM between the stage and the panels; never takes the pointer, so
  panning and zooming keep working under it. The map is built once per press
  and redrawn as the viewport moves.
-->
<template>
  <template v-if="map">
    <div class="resolution-map-backdrop"></div>
    <canvas
      ref="canvasRef"
      class="resolution-map"
      :width="viewport.width"
      :height="viewport.height"
    ></canvas>
    <div v-if="map.shapes.length > 0" class="resolution-map-legend">
      <template v-if="uniform">Same resolution everywhere</template>
      <template v-else>
        <span>1×</span>
        <span class="ramp" :style="{ background: RESOLUTION_RAMP_CSS }"></span>
        <span>{{ finest }}×</span>
      </template>
    </div>
  </template>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch, watchEffect } from 'vue'
import {
  buildResolutionMap,
  RESOLUTION_MIN_RANGE,
  RESOLUTION_RAMP_CSS,
  drawResolutionMap,
  type ResolutionMap,
} from '@/canvas/resolutionMap'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useViewport } from '@/composables/useViewport'

const doc = useDocumentReader()
const { resolutionMapVisible } = useSessionState()
const { viewport } = useViewport()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const map = shallowRef<ResolutionMap | null>(null)

/** The ramp's upper end, with one decimal below 10. */
const finest = computed(() => {
  const range = Math.max(RESOLUTION_MIN_RANGE, map.value?.maxResolution ?? 1)
  return range < 10 ? Number(range.toFixed(1)) : Math.round(range)
})
const uniform = computed(() => (map.value?.maxResolution ?? 1) < 1.05)

watch(resolutionMapVisible, (visible) => {
  map.value = visible ? buildResolutionMap(doc.document.value) : null
})

watchEffect(
  () => {
    const ctx = canvasRef.value?.getContext('2d')
    const { panX, panY, zoom } = doc.canvasSettings.value
    // Resizing the element clears it, so a new viewport size redraws too.
    if (ctx && map.value && viewport.width > 0 && viewport.height > 0) {
      drawResolutionMap(ctx, map.value, { panX, panY, zoom })
    }
  },
  { flush: 'post' },
)
</script>

<style scoped>
/* The picture turns grey under the map, so its own colours do not shift the map's. */
.resolution-map-backdrop {
  position: absolute;
  inset: 0;
  backdrop-filter: grayscale(1);
}
.resolution-map {
  position: absolute;
  inset: 0;
  opacity: 0.6;
}
.resolution-map-legend {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  color: #ddd;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.ramp {
  width: 140px;
  height: 8px;
  border-radius: 4px;
}
</style>
