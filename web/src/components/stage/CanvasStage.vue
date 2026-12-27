<!--
  CanvasStage.vue — single Konva Stage per @doc docs/ux-layout.md#layering-model.

  Hosts exactly five internal Konva layers (z0 WorldLayer, z1 OverlayLayer,
  z2 MaskViewLayer, z3 MagicMaskLayer, z4 BrushCursorLayer).
  Pan/zoom is implemented as a stage transform — wheel zoom around the
  pointer. Pointer events are captured from the v-stage's underlying
  Konva.Stage as KonvaPointerEvent objects, which gives us access to
  `target` (the shape under the pointer at the moment of the event)
  without re-walking the Konva tree from a screen point. The events are
  forwarded to useToolDispatch, which routes them into the active tool's
  binding handler. A pan-on-empty-canvas fallback lives here for tools
  whose canvas-drag binding is unbound (or returns no
  ActivePointerSession).

  HTML5 image drag-and-drop also lands on the container div: files dropped
  here are imported as new sprites centered on the drop point (see
  useImageDrop). The native drag events never reach the tool dispatcher —
  they are DOM-level, not Konva pointer events.
-->
<template>
  <div
    ref="containerRef"
    class="canvas-stage"
    :class="{
      'entity-mask-mode': session.activeTool.value === 'entity-mask',
      'turn-3d-mode': session.activeTool.value === 'turn-3d',
      'crop-mode': crop.picking.value,
      'liquify-mode': session.activeTool.value === 'liquify',
    }"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <v-stage ref="stageRef" :config="stageConfig">
      <WorldLayer :sprites="sprites" />
      <OverlayLayer />
      <MaskViewLayer />
      <MagicMaskLayer />
      <BrushCursorLayer />
    </v-stage>
    <div v-if="isDragOver" class="drop-hint">Drop image to place it here</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type Konva from 'konva'
import type { KonvaEventObject } from 'konva/lib/Node'
import type { Vector2 } from '@/types/canvas'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useStageBridge } from '@/composables/useStageBridge'
import { useSessionState } from '@/composables/useSessionState'
import { useToolDispatch } from '@/composables/useToolDispatch'
import { useCrop } from '@/composables/useCrop'
import { useViewport } from '@/composables/useViewport'
import { importImageFile } from '@/composables/useImageDrop'
import { dispatchAction } from '@/application/actions'
import { screenToWorld } from '@/tools/brush-coords'
import { FRAME_HANDLE_NAME } from '@/canvas/frameHandles'
import WorldLayer from './WorldLayer.vue'
import OverlayLayer from './OverlayLayer.vue'
import MaskViewLayer from './MaskViewLayer.vue'
import MagicMaskLayer from './MagicMaskLayer.vue'
import BrushCursorLayer from './BrushCursorLayer.vue'

const MAX_ZOOM = 1000
const MIN_ZOOM = 0.01
const ZOOM_SPEED = 0.05
const PINCH_SPEED = 0.01
const PINCH_DELTA_CLAMP = 10

const doc = useDocumentReader()
const stageBridge = useStageBridge()
const session = useSessionState()
const dispatch = useToolDispatch()
const crop = useCrop()
// Viewport size is module-singleton session state (useViewport) so the
// zoom-to-fit / zoom-fit-selection hotkeys outside this component can use it.
const { viewport, setSize } = useViewport()

const containerRef = ref<HTMLDivElement | null>(null)
const stageRef = ref<{ getStage: () => Konva.Stage } | null>(null)

const sprites = computed(() => doc.sprites.value)

const stageConfig = computed(() => {
  const { panX, panY, zoom } = doc.canvasSettings.value
  return {
    width: viewport.width,
    height: viewport.height,
    x: panX,
    y: panY,
    scaleX: zoom,
    scaleY: zoom,
  }
})

function syncViewport(): void {
  if (!containerRef.value) return
  setSize(containerRef.value.clientWidth, containerRef.value.clientHeight)
}

const resizeObserver = new ResizeObserver(syncViewport)

onMounted(() => {
  syncViewport()
  if (containerRef.value) resizeObserver.observe(containerRef.value)
  bindStageEvents()
  stageBridge.setActiveStage(stageRef.value?.getStage() ?? null)
})

onUnmounted(() => {
  resizeObserver.disconnect()
  unbindStageEvents()
  stageBridge.setActiveStage(null)
})

let boundStage: Konva.Stage | null = null

function bindStageEvents(): void {
  const stage = stageRef.value?.getStage()
  if (!stage) return
  boundStage = stage
  stage.on('pointerdown', onPointerDown)
  stage.on('pointermove', onPointerMove)
  stage.on('pointerup', onPointerUp)
  stage.on('wheel', onWheel)
}

function unbindStageEvents(): void {
  if (!boundStage) return
  boundStage.off('pointerdown', onPointerDown)
  boundStage.off('pointermove', onPointerMove)
  boundStage.off('pointerup', onPointerUp)
  boundStage.off('wheel', onWheel)
  boundStage = null
}

function stageOrigin(): { x: number; y: number } | null {
  const stage = stageRef.value?.getStage()
  if (!stage) return null
  const container = stage.container()
  const rect = container.getBoundingClientRect()
  return { x: rect.left, y: rect.top }
}

// Screen (client) point -> world point. The pan/zoom inversion itself lives
// in tools/brush-coords.screenToWorld so every consumer
// shares one implementation; only the container page offset is handled here.
function clientToWorld(clientX: number, clientY: number): Vector2 | null {
  const stage = stageRef.value?.getStage()
  if (!stage) return null
  const origin = stageOrigin()
  if (!origin) return null
  return screenToWorld(stage, { x: clientX - origin.x, y: clientY - origin.y })
}

// Image drop import:
//   - dragover must preventDefault for `drop` to fire at all, but only for
//     file drags — otherwise the canvas would also accept text/URL drags.
//   - dragleave fires when moving between child elements (the Konva
//     canvases), so the hint only hides once the pointer actually leaves
//     the container (relatedTarget no longer contained).
//   - Files are only readable at drop time; until then `types` is all we
//     can inspect, so image-ness is re-checked on drop.
const isDragOver = ref(false)

function dragCarriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

function onDragEnter(event: DragEvent): void {
  if (dragCarriesFiles(event)) isDragOver.value = true
}

function onDragOver(event: DragEvent): void {
  if (!dragCarriesFiles(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  isDragOver.value = true
}

function onDragLeave(event: DragEvent): void {
  const container = containerRef.value
  const next = event.relatedTarget as Node | null
  if (container && next && container.contains(next)) return
  isDragOver.value = false
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  isDragOver.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  const images = files.filter((file) => file.type.startsWith('image/'))
  if (images.length === 0) return
  const center = clientToWorld(event.clientX, event.clientY)
  if (!center) return
  // Half the viewport in world units: a world-space sprite fit inside this
  // box renders as half the visible canvas at the current zoom.
  const { zoom } = doc.canvasSettings.value
  const fitWithin =
    zoom > 0 ? { x: viewport.width / (2 * zoom), y: viewport.height / (2 * zoom) } : undefined
  for (const file of images) {
    void importImageFile(file, center, fitWithin)
  }
}

// Wheel handling:
//   - plain two-finger trackpad scroll: pan (deltaX and deltaY both apply,
//     so the canvas moves in 2D rather than only vertically). Drag-to-pan
//     is reserved for tools that don't bind a canvas-drag gesture, so the
//     trackpad path stays separate from the pointerdown handler.
//   - shift + scroll: zoom around the pointer (trackpad).
//   - ⌘/ctrl + scroll: zoom around the pointer. Mouse wheels use this like
//     most canvas apps; a trackpad pinch arrives as ctrl + wheel with small
//     deltas, so it zooms proportionally.
//   - alt + scroll: horizontal pan, for mice without a horizontal wheel.
//     Browsers may report the delta on either axis when a modifier is held.
function onWheel(event: KonvaEventObject<WheelEvent>): void {
  const native = event.evt
  native.preventDefault()
  const stage = stageRef.value?.getStage()
  if (!stage) return
  const origin = stageOrigin()
  if (!origin) return

  const pointer = {
    x: native.clientX - origin.x,
    y: native.clientY - origin.y,
  }

  // Wheel pan/zoom is a deliberate non-command viewport transition: the
  // intent carries the plain numbers and the handler writes canvas
  // settings directly (no history entry, per the action registry).
  if (native.shiftKey || native.ctrlKey || native.metaKey) {
    const { zoom, panX, panY } = doc.canvasSettings.value
    const delta = native.deltaY !== 0 ? native.deltaY : native.deltaX
    if (delta === 0) return
    // Pinch (ctrl + small deltas) scales smoothly; discrete wheel notches
    // and shift-scroll use a fixed step per event.
    const factor =
      native.ctrlKey && !native.shiftKey
        ? Math.exp(-Math.max(-PINCH_DELTA_CLAMP, Math.min(PINCH_DELTA_CLAMP, delta)) * PINCH_SPEED)
        : 1 + (delta > 0 ? -1 : 1) * ZOOM_SPEED
    const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * factor))

    const worldX = (pointer.x - panX) / zoom
    const worldY = (pointer.y - panY) / zoom
    const nextPanX = pointer.x - worldX * nextZoom
    const nextPanY = pointer.y - worldY * nextZoom

    void dispatchAction({
      type: 'viewport-pan-zoom',
      panX: nextPanX,
      panY: nextPanY,
      zoom: nextZoom,
    })
    return
  }

  const { panX, panY, zoom } = doc.canvasSettings.value
  const horizontalOnly = native.altKey
  const dx = horizontalOnly ? native.deltaX || native.deltaY : native.deltaX
  const dy = horizontalOnly ? 0 : native.deltaY
  void dispatchAction({
    type: 'viewport-pan-zoom',
    panX: panX - dx,
    panY: panY - dy,
    zoom,
  })
}

// Pointer-drag panning as a stage-level fallback when no tool binding
// starts an in-flight session. The select tool's marquee-select and the
// brush tool's paint-stroke both start an ActivePointerSession, so this
// fallback only fires when the active tool didn't bind the event.
const panState = ref<{
  startPointer: { x: number; y: number }
  startPan: { x: number; y: number }
} | null>(null)

function onPointerDown(event: KonvaEventObject<PointerEvent>): void {
  const stage = stageRef.value?.getStage()
  if (!stage) return
  // Presses on the Transformer's anchors and on Expand's or Crop's frame handles belong
  // to those controls, not to the active tool.
  if (event.target.getParent()?.className === 'Transformer') return
  if (event.target.name() === FRAME_HANDLE_NAME) return
  dispatch.dispatch(null, event.evt, stage)
}

function onPointerMove(event: KonvaEventObject<PointerEvent>): void {
  const stage = stageRef.value?.getStage()
  if (!stage) return
  dispatch.update(event.evt, stage)
}

function onPointerUp(): void {
  dispatch.end()
  panState.value = null
}
</script>

<style scoped>
.canvas-stage {
  position: absolute;
  inset: 0;
  background: #1a1a1a;
  touch-action: none;
  user-select: none;
}

/* Magic Mask tool: the cursor signals mask mode over the whole canvas — a
   press is a frame drag or a prompt point wherever it lands. */
.canvas-stage.entity-mask-mode {
  cursor: crosshair;
}

.canvas-stage.crop-mode {
  cursor: pointer;
}

.canvas-stage.turn-3d-mode {
  cursor: grab;
}

/* Liquify: a crosshair while framing; the overlay's brush ring replaces it while editing. */
.canvas-stage.liquify-mode {
  cursor: crosshair;
}

.drop-hint {
  position: absolute;
  inset: 12px;
  border: 2px dashed #4f8cff;
  border-radius: 8px;
  background: rgba(79, 140, 255, 0.08);
  display: flex;
  align-items: center;
  justify-content: center;
  color: #4f8cff;
  font:
    500 14px system-ui,
    sans-serif;
  pointer-events: none;
}
</style>
