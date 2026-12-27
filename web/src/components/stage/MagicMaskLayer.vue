<!--
  MagicMaskLayer.vue — inside the Konva Stage between MaskViewLayer and
  BrushCursorLayer.

  Also hosts the redraw's change-mask tint (RedrawMaskTint, drawn first:
  its 'source-in' rect erases what lies beneath it in the layer, and it
  never coexists with this session's own tint), the Replace area
  (ReplaceAreaOverlay), the 3D Turn pivot marker (Turn3dMarker) and the Liquify overlay (LiquifyOverlay).

  The Magic Mask session's canvas overlay: outside-frame dimming, the live
  entity-mask tint, point markers, the frame outline, and the cursor
  polarity ring — one picture of the session state the
  state machine (useMagicMask) holds. Everything renders from the
  session's reactive state and clears with it: no session, no nodes.

  Node order inside the layer is load-bearing. The tint is the MaskViewLayer
  two-node recipe (mask surface drawn at the frame's world rect, then a
  'source-in' tint rect) — and 'source-in' erases everything beneath it in
  the layer, so the tint pair draws first, while the layer beneath it is
  still empty. Dimming strips, outline, and markers draw after, on top.

  Screen-constant sizing (markers, rings, outline stroke) divides by the
  stage zoom, the same compensation the cursor ring uses.

  This layer also owns the session's pointer feed: a container pointermove
  listener (bound to the same resolved container useStagePointerHover
  exposes — it must not grab the stage container in onMounted directly,
  see that composable's header) drives notePointer for the aim assist and
  tracks the alt modifier for the polarity ring (the composable's screen
  point carries no modifiers).
-->
<template>
  <v-layer ref="layerRef" :config="{ name: 'magic-mask-layer', listening: false }">
    <RedrawMaskTint />
    <ReplaceAreaOverlay />
    <template v-if="tint">
      <v-image :config="tint.image" />
      <v-rect :config="tint.rect" />
    </template>
    <v-rect v-for="(strip, i) in dimStrips" :key="`dim-${i}`" :config="strip" />
    <v-rect v-if="frameOutline" :config="frameOutline" />
    <template v-if="pointMarkers.length > 0">
      <v-circle v-for="(marker, i) in pointMarkers" :key="`point-${i}`" :config="marker" />
      <v-circle v-if="removalHighlight" :config="removalHighlight" />
    </template>
    <v-circle v-if="polarityRing" :config="polarityRing" />
    <Turn3dMarker />
    <LiquifyOverlay />
  </v-layer>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type Konva from 'konva'
import { useDocumentReader } from '@/composables/useDocumentReader'
import Turn3dMarker from './Turn3dMarker.vue'
import RedrawMaskTint from './RedrawMaskTint.vue'
import ReplaceAreaOverlay from './ReplaceAreaOverlay.vue'
import LiquifyOverlay from './LiquifyOverlay.vue'
import { MAGIC_MASK_POINT_HIT_RADIUS_PX, useMagicMask } from '@/composables/useMagicMask'
import { useStagePointerHover } from '@/composables/useStagePointerHover'
import { useViewport } from '@/composables/useViewport'
import { screenToWorld } from '@/tools/brush-coords'
import { createRasterSurface } from '@/canvas/raster'
import { type WorldBounds } from '@/types/canvas'
import { maskFromLuminance } from '@/canvas/mask'
import { ENTITY_MASK_STROKE, ENTITY_MASK_TINT, ERASE_STROKE } from '@/tools/mode-colors'

const mm = useMagicMask()
const doc = useDocumentReader()
const { viewport } = useViewport()

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

const {
  pointerOverCanvas,
  pointerScreen,
  container: stageContainer,
} = useStagePointerHover(() => layerRef.value?.getNode()?.getStage() ?? null)

const screenScale = computed(() => {
  const { zoom } = doc.canvasSettings.value
  return zoom > 0 ? 1 / zoom : 1
})

// Container-relative screen point → world point. canvasSettings is read so
// a pan/zoom under a stationary pointer re-resolves through the fresh
// stage transform on the next reactive pass.
const pointerWorld = computed(() => {
  if (!pointerOverCanvas.value) return null
  const screen = pointerScreen.value
  if (!screen) return null
  const stage = layerRef.value?.getNode()?.getStage() ?? null
  if (!stage) return null
  const { zoom } = doc.canvasSettings.value
  if (!(zoom > 0)) return null
  return screenToWorld(stage, screen)
})

// Alt polarity from the move event itself (the shared hover composable
// carries no modifiers); dropped when the pointer leaves the canvas.
const altDown = ref(false)

function onContainerPointerMove(event: PointerEvent): void {
  altDown.value = event.altKey
  const stage = layerRef.value?.getNode()?.getStage() ?? null
  const bound = stageContainer.value
  if (!stage || !bound) return
  const rect = bound.getBoundingClientRect()
  mm.notePointer(
    screenToWorld(stage, { x: event.clientX - rect.left, y: event.clientY - rect.top }),
  )
}

watch(
  stageContainer,
  (el, prev) => {
    if (prev && prev !== el) prev.removeEventListener('pointermove', onContainerPointerMove)
    if (el) el.addEventListener('pointermove', onContainerPointerMove)
  },
  { immediate: true },
)

watch(pointerOverCanvas, (over) => {
  if (!over) altDown.value = false
})

onUnmounted(() => {
  stageContainer.value?.removeEventListener('pointermove', onContainerPointerMove)
})

// The frame rect: the in-progress drag rect while framing, the scope rect
// once the frame is placed. Null while framing with no drag — nothing is
// outlined or dimmed until the user pulls the box.
const frameRect = computed<WorldBounds | null>(() => {
  switch (mm.state.value) {
    case 'framing': {
      const drag = mm.frameDragRect.value
      if (!drag) return null
      return {
        x: Math.min(drag.start.x, drag.current.x),
        y: Math.min(drag.start.y, drag.current.y),
        width: Math.abs(drag.current.x - drag.start.x),
        height: Math.abs(drag.current.y - drag.start.y),
      }
    }
    case 'aiming':
    case 'refining':
    case 'removing':
      return mm.scope.value?.rect ?? null
    default:
      return null
  }
})

// Live mask tint (the two-node recipe): the mask surface drawn at the
// frame's world rect, then a 'source-in' tint rect over exactly that rect.
// The backend's mask is grayscale luminance and the recipe keys on alpha,
// so each mask swap (identity changes per refinement) is converted once.
// While removing, the tint shows the removal's change mask instead
// (already real alpha), placed with the target sprite's transform — it may
// be rotated, so the tint rect covers the whole visible world.
// (@doc docs/frontend/redraw-change-mask.md#the-band)
const tint = computed(() => {
  if (mm.state.value === 'removing') return removalTint()
  const mask = mm.liveMask.value
  const scopeValue = mm.scope.value
  if (!mask || !scopeValue) return null
  const surface = createRasterSurface(mask.width, mask.height)
  maskFromLuminance(surface, mask.surface.canvas, {
    x: 0,
    y: 0,
    width: mask.width,
    height: mask.height,
  })
  const rect = scopeValue.rect
  return {
    image: {
      image: surface.canvas,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      listening: false,
    },
    rect: {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      fill: ENTITY_MASK_TINT,
      globalCompositeOperation: 'source-in' as GlobalCompositeOperation,
      listening: false,
    },
  }
})

function removalTint() {
  const preview = mm.removalPreview.value
  if (!preview) return null
  const view = visibleWorld()
  return {
    image: {
      image: preview.mask.canvas,
      x: preview.transform.x,
      y: preview.transform.y,
      scaleX: preview.transform.scaleX,
      scaleY: preview.transform.scaleY,
      rotation: preview.transform.rotation,
      listening: false,
    },
    rect: {
      ...view,
      fill: ENTITY_MASK_TINT,
      globalCompositeOperation: 'source-in' as GlobalCompositeOperation,
      listening: false,
    },
  }
}

/** The world rect the viewport currently shows. */
function visibleWorld(): WorldBounds {
  const s = screenScale.value
  const { panX, panY } = doc.canvasSettings.value
  return { x: -panX * s, y: -panY * s, width: viewport.width * s, height: viewport.height * s }
}

const DIM_FILL = 'rgba(0, 0, 0, 0.45)'

// Four translucent strips covering the visible world outside the frame
// rect. Clamped, because the frame can extend past the visible area.
const dimStrips = computed(() => {
  const frame = frameRect.value
  if (!frame) return []
  const view = visibleWorld()
  const top = Math.max(0, frame.y - view.y)
  const bottomY = frame.y + frame.height
  const bottom = Math.max(0, view.y + view.height - bottomY)
  const left = Math.max(0, frame.x - view.x)
  const rightX = frame.x + frame.width
  const right = Math.max(0, view.x + view.width - rightX)
  const base = { fill: DIM_FILL, listening: false }
  return [
    { ...base, x: view.x, y: view.y, width: view.width, height: top },
    { ...base, x: view.x, y: bottomY, width: view.width, height: bottom },
    { ...base, x: view.x, y: frame.y, width: left, height: frame.height },
    { ...base, x: rightX, y: frame.y, width: right, height: frame.height },
  ]
})

const frameOutline = computed(() => {
  const frame = frameRect.value
  if (!frame) return null
  const s = screenScale.value
  return {
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    stroke: ENTITY_MASK_STROKE,
    strokeWidth: 1.5 * s,
    listening: false,
  }
})

// Committed prompt points as small constant-screen-size dots; polarity via
// the mode colors (green include, red exclude).
const pointMarkers = computed(() => {
  const s = screenScale.value
  return mm.points.value.map((point) => ({
    x: point.x,
    y: point.y,
    radius: 3.5 * s,
    fill: point.label === 1 ? ENTITY_MASK_STROKE : ERASE_STROKE,
    stroke: 'rgba(0, 0, 0, 0.55)',
    strokeWidth: s,
    listening: false,
  }))
})

// A click within the removal radius of a marker removes that point instead
// of adding one — highlight the marker the next press would remove (same
// hit math as commitPoint's removal branch).
const removalHighlight = computed(() => {
  const state = mm.state.value
  if (state !== 'aiming' && state !== 'refining') return null
  const world = pointerWorld.value
  if (!world) return null
  const s = screenScale.value
  const hitRadius = MAGIC_MASK_POINT_HIT_RADIUS_PX * s
  const points = mm.points.value
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i]
    if (!point) continue
    const dx = point.x - world.x
    const dy = point.y - world.y
    if (dx * dx + dy * dy <= hitRadius * hitRadius) {
      return {
        x: point.x,
        y: point.y,
        radius: 6.5 * s,
        stroke: point.label === 1 ? ENTITY_MASK_STROKE : ERASE_STROKE,
        strokeWidth: 1.5 * s,
        listening: false,
      }
    }
  }
  return null
})

// Cursor polarity ring: green where a press commits a positive point, red
// while alt arms the negative one. Aiming/refining only — framing has no
// points to polarize.
const polarityRing = computed(() => {
  const state = mm.state.value
  if (state !== 'aiming' && state !== 'refining') return null
  const world = pointerWorld.value
  if (!world) return null
  const s = screenScale.value
  return {
    x: world.x,
    y: world.y,
    radius: 5 * s,
    stroke: altDown.value ? ERASE_STROKE : ENTITY_MASK_STROKE,
    strokeWidth: 1.5 * s,
    listening: false,
  }
})
</script>
