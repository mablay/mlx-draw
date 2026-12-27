<!--
  ReplaceAreaOverlay.vue — hosted inside MagicMaskLayer's Konva layer (the
  stage keeps to five layers; the sessions there never overlap).

  The Replace area on the canvas
  (@doc docs/frontend/replace-area.md#what-the-canvas-shows): the edited
  sprite's area in the accent blue, following a running stroke, and the
  object a click would add (blue) or take out (red). Each is one image
  already in its colour, so this component needs no 'source-in' node, which
  would erase what lies beneath it in the layer. While the pointer is over
  the panel, RedrawMaskTint shows what a run covers instead.

  It also feeds the pointer to the object picks, with the alt key read from
  the keyboard too, so pressing it turns the preview without a movement.
-->
<template>
  <v-group ref="groupRef" :config="{ name: 'replace-area-overlay', listening: false }">
    <v-image v-if="area" :config="area" />
    <v-image v-if="object" :config="object" />
  </v-group>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type Konva from 'konva'
import { createRasterSurface } from '@/canvas/raster'
import { maskSelection } from '@/canvas/replaceMask'
import { useAreaBrush } from '@/composables/useAreaBrush'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useObjectPick } from '@/composables/useObjectPick'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useReplacePreview } from '@/composables/useReplacePreview'
import { useStagePointerHover } from '@/composables/useStagePointerHover'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { resolveAreaHover } from '@/tools/replace-area-tool'
import { AREA_ERASE_TINT, CHANGE_MASK_TINT } from '@/tools/mode-colors'
import type { CanvasSprite, RasterSurface } from '@/types/canvas'

const { editing, ownArea } = useReplaceArea()
const { live } = useAreaBrush()
const picks = useObjectPick()
const preview = useReplacePreview()
const prefs = useUiPrefs()
const doc = useDocumentReader()

const groupRef = ref<{ getNode: () => Konva.Group } | null>(null)
const stage = (): Konva.Stage | null => groupRef.value?.getNode()?.getStage() ?? null
const { pointerOverCanvas, pointerScreen } = useStagePointerHover(stage)

/** `draw`'s alpha in one flat colour. */
function tinted(
  target: RasterSurface,
  fill: string,
  draw: (ctx: CanvasRenderingContext2D) => void,
): HTMLCanvasElement {
  const { ctx, width, height } = target
  ctx.globalCompositeOperation = 'source-over'
  ctx.clearRect(0, 0, width, height)
  draw(ctx)
  ctx.globalCompositeOperation = 'source-in'
  ctx.fillStyle = fill
  ctx.fillRect(0, 0, width, height)
  return target.canvas
}

function placed(sprite: CanvasSprite, image: HTMLCanvasElement) {
  const { x, y, scaleX, scaleY, rotation } = sprite.transform
  return { image, x, y, scaleX, scaleY, rotation, listening: false }
}

// A running stroke redraws one buffer; the frame count in the node's config
// makes Konva draw the changed buffer again.
let buffer: RasterSurface | null = null
let frame = 0

const area = computed(() => {
  const sprite = editing.value
  if (!sprite || preview.tint.value) return null
  const { width, height } = sprite.content
  const stroke = live.value
  if (stroke?.spriteId === sprite.id) {
    if (buffer?.width !== width || buffer.height !== height) {
      buffer = createRasterSurface(width, height)
    }
    const { base, erasing, rasterizer } = stroke
    const image = tinted(buffer, CHANGE_MASK_TINT, (ctx) => {
      ctx.drawImage(base.canvas, 0, 0)
      ctx.globalCompositeOperation = erasing ? 'destination-out' : 'source-over'
      ctx.drawImage(rasterizer.scratch.canvas, 0, 0)
      const tip = rasterizer.closingTip
      if (tip) ctx.drawImage(tip.image, tip.x, tip.y)
    })
    return { ...placed(sprite, image), frame: ++frame }
  }
  const surface = ownArea(sprite)
  if (!surface || maskSelection(surface).box === null) return null
  return placed(sprite, tintedArea(surface))
})

let settled: { surface: RasterSurface; image: HTMLCanvasElement } | null = null
/** The settled area's image, kept while the area stays the same. */
function tintedArea(surface: RasterSurface): HTMLCanvasElement {
  if (settled?.surface !== surface) {
    settled = {
      surface,
      image: tinted(createRasterSurface(surface.width, surface.height), CHANGE_MASK_TINT, (ctx) =>
        ctx.drawImage(surface.canvas, 0, 0),
      ),
    }
  }
  return settled.image
}

const object = computed(() => {
  const shown = picks.preview.value
  if (!shown || !editing.value || preview.tint.value) return null
  const { surface, mode } = shown
  const image = tinted(
    createRasterSurface(surface.width, surface.height),
    mode === 'add' ? CHANGE_MASK_TINT : AREA_ERASE_TINT,
    (ctx) => ctx.drawImage(surface.canvas, 0, 0),
  )
  return placed(shown.sprite, image)
})

const altDown = ref(false)
const onKey = (event: KeyboardEvent): void => {
  altDown.value = event.altKey
}
const onBlur = (): void => {
  altDown.value = false
}
window.addEventListener('keydown', onKey)
window.addEventListener('keyup', onKey)
window.addEventListener('blur', onBlur)
onUnmounted(() => {
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('keyup', onKey)
  window.removeEventListener('blur', onBlur)
  picks.notePointer(null)
})

watch(
  () => {
    if (!editing.value || prefs.replaceAreaTool.value !== 'object') return null
    // Panning or zooming under a resting pointer moves the picture beneath it.
    const { panX, panY, zoom } = doc.canvasSettings.value
    const screen = pointerOverCanvas.value ? pointerScreen.value : null
    return { screen, alt: altDown.value, view: `${panX},${panY},${zoom}` }
  },
  (at) => {
    if (!at) return
    const s = stage()
    const hover =
      s && at.screen ? resolveAreaHover(s, at.screen, prefs.lastBrushSettings.value) : null
    picks.notePointer(hover?.inside ? hover.local : null, at.alt)
  },
)
</script>
