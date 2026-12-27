<!--
  SpriteFrameHandles.vue — hosted inside OverlayLayer (z1).

  The frame of Expand and Crop on the canvas: a solid outline around the
  sprite's rect with a signed extension per side, and eight handles (four
  edges, four corners), all placed through the sprite's transform, so a
  rotated or scaled sprite gets a rotated, scaled frame. The host owns the
  extension and decides when the frame shows; the overlay layer hides the
  select Transformer meanwhile. (@doc docs/frontend/expand.md#handles)

  Outline width, handle size and the label are screen-constant (divided by
  the stage zoom). Each handle's hit area reaches a few pixels beyond its
  square. The stage's own pointer dispatch ignores presses on a handle (as
  on the Transformer's anchors), so the active tool never sees them.

  Dragging a handle moves the sides it names: the pointer comes back
  through the inverse sprite transform, the sides follow its travel to the
  sprite pixel, settle on the sprite's own edge when close to it on screen
  and stop while some of the picture is left in the frame; the result is
  emitted. The drag is tracked on the window, so it continues when the
  pointer leaves the canvas. While dragging, the host's label shows beside
  the handle.
-->
<template>
  <v-group ref="groupRef" :config="{ name: 'frame-handles' }">
    <template v-if="view">
      <v-line :config="view.outline" />
      <v-rect v-for="h in view.handles" :key="h.handle" :config="h.config" />
      <v-label v-if="view.label" :config="view.label.group">
        <v-tag :config="view.label.tag" />
        <v-text :config="view.label.text" />
      </v-label>
    </template>
  </v-group>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type Konva from 'konva'
import type { KonvaEventObject } from 'konva/lib/Node'
import {
  FRAME_HANDLE_NAME,
  FRAME_HANDLES,
  dragExtension,
  frameCorners,
  frameHandleCursor,
  frameHandlePoints,
  worldToSpriteLocal,
  type FrameHandle,
} from '@/canvas/frameHandles'
import { snapTolerance } from '@/canvas/snapping'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { screenToWorld } from '@/tools/brush-coords'
import type { CanvasSprite, SpriteId, SpriteMargins, Vector2 } from '@/types/canvas'

/** Handle square side, in screen px. */
const HANDLE_SIZE = 9
/** How far the hit area reaches beyond the square's outline, per side, in screen px. */
const HANDLE_HIT_REACH = 5
/** The label's distance from the dragged handle, in screen px. */
const LABEL_OFFSET = 14
const FRAME_STROKE = '#4f8cff'

const props = defineProps<{
  /** The sprite the frame lies on; null shows nothing. */
  sprite: CanvasSprite | null
  /** The frame's signed extension past each side of the sprite's rect. */
  extension: SpriteMargins
  /** The label's lines, shown beside a handle while it is dragged. */
  label: readonly string[]
}>()

const emit = defineEmits<{ change: [spriteId: SpriteId, extension: SpriteMargins] }>()

const doc = useDocumentReader()

interface DragState {
  handle: FrameHandle
  spriteId: SpriteId
  start: SpriteMargins
  startLocal: Vector2
  stage: Konva.Stage
}

const drag = shallowRef<DragState | null>(null)

const screenScale = computed(() => {
  const zoom = doc.canvasSettings.value.zoom
  return zoom > 0 ? 1 / zoom : 1
})

const view = computed(() => {
  const { sprite, extension } = props
  if (!sprite) return null
  const s = screenScale.value
  const corners = frameCorners(sprite, extension)
  const points = frameHandlePoints(sprite, extension)
  const { rotation } = sprite.transform
  return {
    outline: {
      points: corners.flatMap((p) => [p.x, p.y]),
      closed: true,
      stroke: FRAME_STROKE,
      strokeWidth: s,
      listening: false,
    },
    handles: points.map(({ handle, point }) => ({
      handle,
      config: {
        name: FRAME_HANDLE_NAME,
        frameHandle: handle,
        x: point.x,
        y: point.y,
        width: HANDLE_SIZE,
        height: HANDLE_SIZE,
        offsetX: HANDLE_SIZE / 2,
        offsetY: HANDLE_SIZE / 2,
        scaleX: s,
        scaleY: s,
        rotation,
        fill: '#ffffff',
        stroke: FRAME_STROKE,
        strokeWidth: 1,
        hitStrokeWidth: 1 + 2 * HANDLE_HIT_REACH,
      },
    })),
    label: labelView(points.find((p) => p.handle === drag.value?.handle)?.point ?? null, s),
  }
})

/** The label beside the dragged handle; null while no handle is dragged. */
function labelView(anchor: Vector2 | null, s: number) {
  if (!drag.value || !anchor || props.label.length === 0) return null
  return {
    group: {
      x: anchor.x + LABEL_OFFSET * s,
      y: anchor.y + LABEL_OFFSET * s,
      scaleX: s,
      scaleY: s,
      listening: false,
    },
    tag: { fill: 'rgba(20, 20, 20, 0.85)', cornerRadius: 4 },
    text: {
      text: props.label.join('\n'),
      fontSize: 12,
      lineHeight: 1.3,
      fontFamily: 'system-ui, sans-serif',
      fill: '#ffffff',
      padding: 6,
    },
  }
}

function pointerWorld(stage: Konva.Stage, event: PointerEvent): Vector2 {
  const rect = stage.container().getBoundingClientRect()
  return screenToWorld(stage, { x: event.clientX - rect.left, y: event.clientY - rect.top })
}

function setCursor(cursor: string): void {
  const stage = drag.value?.stage ?? hoverStage
  if (stage) stage.container().style.cursor = cursor
}

let hoverStage: Konva.Stage | null = null

function onHandleEnter(handle: FrameHandle): void {
  const { sprite } = props
  if (!sprite || drag.value) return
  setCursor(frameHandleCursor(handle, sprite.transform))
}

function onHandleLeave(): void {
  if (!drag.value) setCursor('')
}

function onHandleDown(handle: FrameHandle, event: KonvaEventObject<PointerEvent>): void {
  const { sprite } = props
  const stage = event.target.getStage()
  if (!sprite || !stage || event.evt.button !== 0) return
  event.cancelBubble = true
  hoverStage = stage
  drag.value = {
    handle,
    spriteId: sprite.id,
    start: { ...props.extension },
    startLocal: worldToSpriteLocal(sprite, pointerWorld(stage, event.evt)),
    stage,
  }
  setCursor(frameHandleCursor(handle, sprite.transform))
  window.addEventListener('pointermove', onWindowMove)
  window.addEventListener('pointerup', onWindowUp)
  window.addEventListener('pointercancel', onWindowUp)
}

function onWindowMove(event: PointerEvent): void {
  const d = drag.value
  const { sprite } = props
  if (!d || !sprite || sprite.id !== d.spriteId) {
    endDrag()
    return
  }
  const local = worldToSpriteLocal(sprite, pointerWorld(d.stage, event))
  const { zoom } = doc.canvasSettings.value
  const { scaleX, scaleY } = sprite.transform
  emit(
    'change',
    d.spriteId,
    dragExtension(d.handle, d.start, d.startLocal, local, sprite.content, {
      x: snapTolerance(zoom, scaleX),
      y: snapTolerance(zoom, scaleY),
    }),
  )
}

function onWindowUp(): void {
  endDrag()
}

function endDrag(): void {
  window.removeEventListener('pointermove', onWindowMove)
  window.removeEventListener('pointerup', onWindowUp)
  window.removeEventListener('pointercancel', onWindowUp)
  if (drag.value) setCursor('')
  drag.value = null
}

/** The handle a Konva event landed on, from the attribute every handle node carries. */
function handleOf(event: KonvaEventObject<PointerEvent>): FrameHandle | null {
  const target: Konva.Node = event.target
  if (target.name() !== FRAME_HANDLE_NAME) return null
  const handle: unknown = target.attrs.frameHandle
  return typeof handle === 'string' && FRAME_HANDLES.includes(handle as FrameHandle)
    ? (handle as FrameHandle)
    : null
}

// A frame that closes under the pointer gets no pointerout.
watch(
  () => props.sprite === null,
  (hidden) => {
    if (!hidden) return
    endDrag()
    setCursor('')
  },
)

// vue-konva's typings take no event bindings on shapes, so the handles'
// events are bound once on the hosting group and told apart by attribute.
const groupRef = ref<{ getNode: () => Konva.Group } | null>(null)

onMounted(() => {
  const group = groupRef.value?.getNode()
  if (!group) return
  group.on('pointerdown', (event: KonvaEventObject<PointerEvent>) => {
    const handle = handleOf(event)
    if (handle) onHandleDown(handle, event)
  })
  group.on('pointerover', (event: KonvaEventObject<PointerEvent>) => {
    const handle = handleOf(event)
    if (handle) {
      hoverStage = event.target.getStage()
      onHandleEnter(handle)
    }
  })
  group.on('pointerout', (event: KonvaEventObject<PointerEvent>) => {
    if (handleOf(event)) onHandleLeave()
  })
})

onUnmounted(() => {
  groupRef.value?.getNode()?.off('pointerdown pointerover pointerout')
  endDrag()
})
</script>
