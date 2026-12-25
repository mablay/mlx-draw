<!--
  MaskViewLayer.vue — z2 inside the Konva Stage per @doc docs/ux-layout.md#layering-model.

  Mask view ("see the alpha mask as rubylith"): while the brush tool is
  active, the paint mode is a mask mode (reveal or hide) and the session toggle (`m`) is
  on, the hovered target's mask renders as a full-canvas rubylith tint —
  tinted where the mask reveals, clear where it hides, so accumulated
  reveal/erase work reads directly off the canvas. The target resolves
  exactly like the brush cursor ring's (tools/brush-hover.ts), so the tint
  always shows the mask of the sprite a stroke would land on.

  Two nodes compose the tint inside one Konva layer: the mask surface
  drawn at the target's transform, then a viewport-covering rect with
  globalCompositeOperation 'source-in' — the rect's rubylith color
  survives only where the mask put opaque pixels, scaled by the mask's
  per-pixel alpha. No pixel readback or rework: the tint costs one
  canvas blit per layer draw, and the mask surface is swapped for a
  fresh instance on every mask commit, so each reveal/erase stroke
  re-renders through the ordinary reactive attr update.

  The layer sits above z1 (selection handles) and below the magic-mask
  overlay (z3) and the cursor ring (z4), so the ring stays readable on top
  of the tint. It is
  listening: false at layer level — stage.getIntersection skips
  listening:false layers, and a hit-testable full-canvas overlay here
  would swallow every hit test (painting, selection, the ring's own
  target resolution).

  Clearing rule (@doc docs/ux-layout.md#user-needs): the view clears when toggled off, when
  the tool leaves brush, or when the mode leaves the mask modes — the
  watcher below resets the session flag on the latter two; the
  visibility gate handles rendering.
-->
<template>
  <v-layer ref="layerRef" :config="{ name: 'mask-view-layer', listening: false }">
    <template v-if="tint">
      <v-image :config="tint.image" />
      <v-rect :config="tint.rect" />
    </template>
  </v-layer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type Konva from 'konva'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useViewport } from '@/composables/useViewport'
import { useStagePointerHover } from '@/composables/useStagePointerHover'
import { brushSpriteAt } from '@/tools/brush-hover'
import { RUBYLITH_FILL } from '@/tools/mode-colors'
import { isMaskMode } from '@/types/brush'

const session = useSessionState()
const doc = useDocumentReader()
const prefs = useUiPrefs()
const { viewport } = useViewport()

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

const { pointerOverCanvas, pointerScreen } = useStagePointerHover(
  () => layerRef.value?.getNode()?.getStage() ?? null,
)

// Clearing rule: a tool/mode change that breaks the brush+mask-mode gate
// resets the toggle, so returning to alpha later starts with the view
// off instead of resurrecting a stale overlay.
watch(
  () => [session.activeTool.value, prefs.lastBrushMode.value] as const,
  ([tool, mode]) => {
    if (tool !== 'brush' || !isMaskMode(mode)) session.maskViewVisible.value = false
  },
)

// Re-evaluation keys on the reactive inputs — pointer position, tool,
// mode, toggle, sprite list (mask identity swaps per stroke commit,
// transforms per move/resize) and the pan/zoom the covering rect is
// derived from. Konva-side changes under a stationary pointer (a stroke
// committing, a sprite moving) refresh through the same reactive reads;
// hover changes refresh on the next pointermove.
const tint = computed(() => {
  if (!session.maskViewVisible.value) return null
  if (session.activeTool.value !== 'brush') return null
  if (!isMaskMode(prefs.lastBrushMode.value)) return null
  const screen = pointerScreen.value
  if (!pointerOverCanvas.value || !screen) return null
  const stage = layerRef.value?.getNode()?.getStage() ?? null
  if (!stage) return null

  const sprite = brushSpriteAt(
    stage,
    screen,
    doc.sprites.value,
    session.selectedSpriteIds.value,
  )?.sprite
  if (!sprite) return null
  const mask = sprite.mask

  const { panX, panY, zoom } = doc.canvasSettings.value
  const screenScale = zoom > 0 ? 1 / zoom : 1
  return {
    image: {
      image: mask.canvas,
      width: mask.width,
      height: mask.height,
      x: sprite.transform.x,
      y: sprite.transform.y,
      scaleX: sprite.transform.scaleX,
      scaleY: sprite.transform.scaleY,
      rotation: sprite.transform.rotation,
      listening: false,
    },
    rect: {
      x: -panX * screenScale,
      y: -panY * screenScale,
      width: viewport.width * screenScale,
      height: viewport.height * screenScale,
      fill: RUBYLITH_FILL,
      globalCompositeOperation: 'source-in' as GlobalCompositeOperation,
      listening: false,
    },
  }
})
</script>
