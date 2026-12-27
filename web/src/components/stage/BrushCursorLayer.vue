<!--
  BrushCursorLayer.vue — z4 inside the Konva Stage per @doc docs/ux-layout.md#layering-model.

  Cursor feedback while the brush tool is active, per the mode-map rule
  ("modes that change what a stroke will do must be readable off the
  cursor"): an outline ring at the brush's true footprint in the hovered
  target's local raster pixels, mapped through the target's transform so
  scale and rotation land exactly where a stamp would. The ring is drawn
  in world space on its own layer — zoom/pan track for free via the stage
  transform, and ring redraws never touch the world or overlay layers.

  Color and dash encode stroke semantics (tools/mode-colors.ts): white for
  the content modes, rubylith tint for mask reveal, red for mask hide; a
  dashed ring always means a subtracting stroke (content erase, mask
  hide), a solid one an adding stroke (paint, reveal). The ring appears only where a stroke would land — over a
  paintable sprite, never over empty canvas (a stroke does nothing
  there) or chrome — and replaces the native cursor while visible.

  While a Replace area is edited with the brush, the ring shows its
  footprint in blue, dashed while it erases
  (@doc docs/frontend/replace-area.md#the-brush); with Object chosen, the
  native crosshair marks where a click picks.

  The brush tool's hover also feeds the brush live preview (composables/useBrushPreview.ts):
  the hovered sprite shows how it would look after a click at the
  pointer. This layer only reports the hover; the preview renders in the
  sprite's own node, below every sprite stacked above it.
-->
<template>
  <v-layer ref="layerRef" :config="{ name: 'cursor-layer', listening: false }">
    <v-ellipse v-if="ring" :config="ring" />
  </v-layer>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type Konva from 'konva'
import { useBrushPreview } from '@/composables/useBrushPreview'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useStagePointerHover } from '@/composables/useStagePointerHover'
import { brushTargetFor, isMaskMode } from '@/types/brush'
import { localCircleToWorldEllipse } from '@/tools/brush-coords'
import { resolveBrushHover } from '@/tools/brush-hover'
import { resolveAreaHover } from '@/tools/replace-area-tool'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { AREA_STROKE, CONTENT_STROKE, ERASE_STROKE, RUBYLITH_STROKE } from '@/tools/mode-colors'

const session = useSessionState()
const doc = useDocumentReader()
const prefs = useUiPrefs()
const preview = useBrushPreview()
const replaceArea = useReplaceArea()

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

// Pointer state comes from DOM events on the stage container via
// useStagePointerHover — the shared "over the canvas, not over chrome"
// signal plus the container-relative screen point the hit tests consume.
const {
  pointerOverCanvas,
  pointerScreen,
  container: stageContainer,
} = useStagePointerHover(() => layerRef.value?.getNode()?.getStage() ?? null)

// The hovered target resolves through the same function the brush tool
// resolves a stroke's target with (tools/brush-hover.ts), so the ring and
// the live preview always show the sprite a pointerdown would paint on.
// Re-evaluation keys on the reactive inputs — pointer position, tool,
// brush prefs, sprite list, selection — while Konva-side movement under a stationary pointer refreshes on
// the next pointermove.
const hover = computed(() => {
  if (session.activeTool.value !== 'brush') return null
  // Hold-`w` eyedropper: the magnifier replaces the ring as the cursor
  // affordance while the gesture is armed (the magnifier component renders
  // it; the watch below keeps the native cursor hidden for it too), and
  // the preview clears so the eyedropper samples the real picture.
  if (session.eyedropperActive.value) return null
  const screen = pointerScreen.value
  if (!pointerOverCanvas.value || !screen) return null
  const stage = layerRef.value?.getNode()?.getStage() ?? null
  if (!stage) return null
  return resolveBrushHover(
    stage,
    screen,
    doc.sprites.value,
    session.selectedSpriteIds.value,
    prefs.lastBrushMode.value,
    prefs.lastBrushSettings.value,
  )
})

// The edited Replace area's sprite under the pointer.
const areaHover = computed(() => {
  if (!replaceArea.editing.value) return null
  const screen = pointerScreen.value
  const stage = layerRef.value?.getNode()?.getStage() ?? null
  if (!pointerOverCanvas.value || !screen || !stage) return null
  void doc.canvasSettings.value
  return resolveAreaHover(stage, screen, prefs.lastBrushSettings.value)
})
const picksObject = computed(
  () => areaHover.value?.inside === true && prefs.replaceAreaTool.value === 'object',
)

// The stamp is a circle in the target's local raster space (radius from
// the same helper the engine stamps with); the ring is that circle mapped
// to world space through the target's transform.
const ring = computed(() => {
  const area = areaHover.value
  const paintsArea = area?.paints === true && prefs.replaceAreaTool.value === 'brush'
  const h = paintsArea ? area : hover.value
  if (!h) return null
  const zoom = doc.canvasSettings.value.zoom
  const screenScale = zoom > 0 ? 1 / zoom : 1
  const ellipse = localCircleToWorldEllipse(h.node, h.local, h.radius)
  const mode = prefs.lastBrushMode.value
  const alphaMode = isMaskMode(mode)
  const subtracting = paintsArea
    ? replaceArea.erasing.value
    : mode === 'erase' || mode === 'mask-hide'
  const modeStroke = alphaMode ? (subtracting ? ERASE_STROKE : RUBYLITH_STROKE) : CONTENT_STROKE
  return {
    x: ellipse.x,
    y: ellipse.y,
    radiusX: ellipse.radiusX,
    radiusY: ellipse.radiusY,
    rotation: ellipse.rotationDegrees,
    stroke: paintsArea ? AREA_STROKE : modeStroke,
    strokeWidth: screenScale,
    ...(subtracting ? { dash: [4 * screenScale, 3 * screenScale] } : {}),
  }
})

// Report the hover to the live preview: a click's target, settings and
// color at the pointer — or nothing, which restores the sprite's picture.
watch(
  () => [hover.value, prefs.lastBrushColor.value] as const,
  ([h, color]) => {
    preview.showHover(
      h
        ? {
            target: brushTargetFor(prefs.lastBrushMode.value, h.sprite.id),
            settings: prefs.lastBrushSettings.value,
            color,
            local: h.local,
          }
        : null,
    )
  },
)

// The ring (or the eyedropper magnifier while the hold-`w` gesture is
// armed) replaces the native cursor while it is shown — an arrow riding
// alongside would duplicate the pointer affordance these overlays exist
// to make readable. This layer owns the stage container's cursor style
// for the brush tool; the Liquify overlay owns it for its own ring (the two
// tools are never active together).
watch(
  () =>
    [
      ring.value !== null || (session.eyedropperActive.value && pointerOverCanvas.value),
      picksObject.value,
      stageContainer.value,
    ] as const,
  ([visible, picks, container]) => {
    if (container) container.style.cursor = visible ? 'none' : picks ? 'crosshair' : ''
  },
)

onUnmounted(() => {
  preview.showHover(null)
  const container = stageContainer.value
  if (container) container.style.cursor = ''
})
</script>
