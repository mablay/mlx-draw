<!--
  EyedropperMagnifier.vue — transient overlay at z6 per @doc docs/ux-layout.md#layering-model.

  Hold-`w` eyedropper (brush tool): the cursor becomes a magnifier — a
  circular zoomed preview of the composited artwork under the pointer,
  rendered like the user sees it (canvas background behind transparent
  pixels) with a hairline crosshair marking the exact sample pixel. A
  click while held samples that pixel into the brush color pref; the
  gesture composable owns the key handling and the brush tool's paint
  binding owns the sampling, so this component is presentation only.

  Rendering is DOM, not Konva: the preview is a small fixed-positioned
  canvas element that blits a ~20px neighborhood straight out of the world
  layer's scene canvas each animation frame (cheap drawImage, nearest-
  neighbor so single pixels stay readable), while the world canvas keeps
  repainting underneath (streaming previews, trackpad pans, zooms) — the
  magnifier stays live without anyone re-rendering it.
-->
<template>
  <div
    v-if="visible"
    class="eyedropper-magnifier"
    :style="{
      left: `${styleLeft}px`,
      top: `${styleTop}px`,
      width: `${SIZE}px`,
      height: `${SIZE}px`,
    }"
  >
    <canvas ref="canvasRef" :width="SIZE" :height="SIZE" />
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useStageBridge } from '@/composables/useStageBridge'
import { useSessionState } from '@/composables/useSessionState'
import { useStagePointerHover } from '@/composables/useStagePointerHover'
import { worldSceneCanvas } from '@/tools/eyedropper'

// Magnifier diameter in CSS pixels; the source neighborhood is this
// diameter divided by the zoom factor.
const SIZE = 132
const ZOOM = 6

const CANVAS_BACKGROUND = '#1a1a1a'

const session = useSessionState()

const canvasRef = ref<HTMLCanvasElement | null>(null)

const { pointerOverCanvas, pointerScreen } = useStagePointerHover(() =>
  useStageBridge().activeStage(),
)

const visible = computed(() => session.eyedropperActive.value && pointerOverCanvas.value)
// Centered on the pointer: the sampled pixel is read straight from the
// scene canvas, so the magnifier never needs to keep the sample point
// itself visible — the crosshair in its center marks exactly where the
// cursor is.
const styleLeft = computed(() => (pointerScreen.value?.x ?? 0) - SIZE / 2)
const styleTop = computed(() => (pointerScreen.value?.y ?? 0) - SIZE / 2)

// One redraw per animation frame while visible. This deliberately
// deviates from the hover-overlay staleness rule (@doc docs/konva-stage.md#reactivity): a
// hover-keyed overlay would go stale exactly when it matters here —
// trackpad pan/zoom repaints the world without any pointermove while the
// key is held. The gesture is transient and the cost is one small
// drawImage blit per frame, so liveness wins for this one overlay.
let rafHandle: number | null = null

function draw(): void {
  const canvas = canvasRef.value
  const pointer = pointerScreen.value
  const stage = useStageBridge().activeStage()
  if (!canvas || !pointer || !stage) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const scene = worldSceneCanvas(stage)
  ctx.imageSmoothingEnabled = false
  ctx.fillStyle = CANVAS_BACKGROUND
  ctx.fillRect(0, 0, SIZE, SIZE)
  if (!scene || scene.pixelRatio <= 0) return

  // The source neighborhood in backing pixels: the magnifier's diameter
  // divided by the zoom, scaled by the canvas's pixel ratio.
  const sourceRadius = (SIZE / (2 * ZOOM)) * scene.pixelRatio
  const centerX = pointer.x * scene.pixelRatio
  const centerY = pointer.y * scene.pixelRatio
  ctx.drawImage(
    scene.canvas,
    centerX - sourceRadius,
    centerY - sourceRadius,
    sourceRadius * 2,
    sourceRadius * 2,
    0,
    0,
    SIZE,
    SIZE,
  )

  // Hairline crosshair over the exact sample pixel (the center).
  const mid = SIZE / 2
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(mid - 6, mid)
  ctx.lineTo(mid + 6, mid)
  ctx.moveTo(mid, mid - 6)
  ctx.lineTo(mid, mid + 6)
  ctx.stroke()
}

function tick(): void {
  rafHandle = null
  if (!visible.value) return
  draw()
  rafHandle = requestAnimationFrame(tick)
}

// flush: 'post' — the v-if mounts the canvas element first, so the first
// tick finds it (a pre-flush watcher would run before the DOM update).
watch(
  visible,
  (isVisible) => {
    if (isVisible) {
      tick()
    } else if (rafHandle !== null) {
      cancelAnimationFrame(rafHandle)
      rafHandle = null
    }
  },
  { flush: 'post' },
)

onUnmounted(() => {
  if (rafHandle !== null) cancelAnimationFrame(rafHandle)
  rafHandle = null
})
</script>

<style scoped>
.eyedropper-magnifier {
  position: fixed;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.35);
  overflow: hidden;
  z-index: 20;
  pointer-events: none;
}
.eyedropper-magnifier canvas {
  display: block;
}
</style>
