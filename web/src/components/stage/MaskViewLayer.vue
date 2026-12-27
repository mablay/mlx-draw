<!--
  MaskViewLayer.vue — z2 inside the Konva Stage per @doc docs/ux-layout.md#layering-model.

  Mask view ("see the alpha mask as rubylith"): while the brush tool is
  active, the paint mode is a mask mode (reveal or hide) and the session toggle (`m`) is
  on, the target's mask renders as a full-canvas rubylith tint —
  tinted where the mask reveals, clear where it hides, so accumulated
  reveal/erase work reads directly off the canvas. Sprite and mask both come
  from the brush live preview (composables/useBrushPreview.ts): the mask as
  a click at the pointer would leave it, or during a stroke as a release
  would. The tint therefore always agrees with the sprite's previewed
  picture, stays on the painted sprite for the whole stroke, and clears with
  the preview while the eyedropper is armed.

  The tint is placed by the sprite's live Konva node, not its stored
  transform: the transform handles move the node during a gesture and the
  document only hears of it on release, so this keeps tint and picture
  together while the sprite is being rotated or resized.

  Two nodes compose the tint inside one Konva layer: the mask picture
  drawn at that placement, then a viewport-covering rect with
  globalCompositeOperation 'source-in' — the rect's rubylith color
  survives only where the mask put opaque pixels, scaled by the mask's
  per-pixel alpha. No pixel readback or rework: the tint costs one
  canvas blit per layer draw. The mask picture's canvas is reused across
  preview renders, so the layer is redrawn for every new render while the
  tint shows.

  The layer sits above z1 (selection handles) and below the magic-mask
  overlay (z3) and the cursor ring (z4), so the ring stays readable on top
  of the tint. It is
  listening: false at layer level — stage.getIntersection skips
  listening:false layers, and a hit-testable full-canvas overlay here
  would swallow every hit test (painting, selection, the brush's own
  target resolution).

  Default rule (@doc docs/ux-layout.md#user-needs): the view turns on when the brush enters
  a mask mode and clears when the tool leaves brush or the mode leaves the
  mask modes — the watcher below sets the session flag on both. In between
  the toggle decides, and flipping reveal ↔ hide keeps its choice.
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
import { computed, ref, shallowRef, watch } from 'vue'
import type Konva from 'konva'
import { useBrushPreview } from '@/composables/useBrushPreview'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useViewport } from '@/composables/useViewport'
import { snapshotTransform } from '@/canvas/geometry'
import { RUBYLITH_FILL } from '@/tools/mode-colors'
import { spriteNode } from '@/tools/sprite-node'
import { isMaskMode } from '@/types/brush'
import type { Transform } from '@/types/canvas'

const session = useSessionState()
const doc = useDocumentReader()
const prefs = useUiPrefs()
const { viewport } = useViewport()
const preview = useBrushPreview()

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

// Default rule: the view follows the brush+mask-mode gate whenever the gate
// changes. Flipping reveal ↔ hide leaves the gate as it is, so a view the
// user toggled off stays off until the mask is entered again.
watch(
  () => session.activeTool.value === 'brush' && isMaskMode(prefs.lastBrushMode.value),
  (paintingMask) => {
    session.maskViewVisible.value = paintingMask
  },
)

// The previewed sprite's live placement. Every write to its node reports
// here: a handle being dragged as well as a committed, undone or redone
// transform.
const PLACEMENT_EVENTS = ['x', 'y', 'scaleX', 'scaleY', 'rotation']
  .map((attr) => `${attr}Change.mask-view`)
  .join(' ')
const placement = shallowRef<Transform | null>(null)
watch(preview.targetId, (id, _previous, onCleanup) => {
  const stage = layerRef.value?.getNode()?.getStage()
  const node = id && stage ? spriteNode(stage, id) : null
  placement.value = node ? snapshotTransform(node) : null
  if (!node) return
  node.on(PLACEMENT_EVENTS, () => {
    placement.value = snapshotTransform(node)
  })
  onCleanup(() => node.off(PLACEMENT_EVENTS))
})

const tint = computed(() => {
  if (!session.maskViewVisible.value) return null
  if (session.activeTool.value !== 'brush') return null
  if (!isMaskMode(prefs.lastBrushMode.value)) return null
  const view = preview.view.value
  if (!view?.mask || !placement.value) return null

  const { panX, panY, zoom } = doc.canvasSettings.value
  const screenScale = zoom > 0 ? 1 / zoom : 1
  return {
    image: {
      image: view.mask,
      width: view.rect.width,
      height: view.rect.height,
      ...placement.value,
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
    version: view.version,
  }
})

// The mask picture changes without any prop changing: redraw the layer for
// every new preview render the tint shows.
watch(
  () => tint.value?.version,
  () => layerRef.value?.getNode()?.batchDraw(),
  { flush: 'post' },
)
</script>
