<!--
  LiquifyOverlay.vue — hosted inside MagicMaskLayer's Konva layer (the stage
  keeps to five layers; the sessions never overlap).

  The Liquify session's canvas overlay (@doc docs/liquify.md): the rect being
  pulled out while framing, the dimming outside the scope while editing, and
  the brush ring — the brush's true footprint in the target's local raster,
  mapped through the target's transform, so scale and rotation land where a
  stamp would. The warped picture itself is drawn by the target's own node
  (WorldSpriteNode). Screen-constant strokes divide by the stage zoom. The
  overlay never listens, so it cannot swallow the session's hit tests; the
  ring replaces the native cursor while it is shown.
-->
<template>
  <v-group ref="groupRef" :config="{ name: 'liquify-overlay', listening: false }">
    <v-shape v-if="dim" :config="dim" />
    <v-rect v-if="dragRect" :config="dragRect" />
    <v-ellipse v-if="ring" :config="ring" />
  </v-group>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type Konva from 'konva'
import { spriteWorldTransform } from '@/canvas/geometry'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useLiquify } from '@/composables/useLiquify'
import { useStagePointerHover } from '@/composables/useStagePointerHover'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { screenToWorld } from '@/tools/brush-coords'
import { CONTENT_STROKE } from '@/tools/mode-colors'

const liquify = useLiquify()
const doc = useDocumentReader()
const prefs = useUiPrefs()

const groupRef = ref<{ getNode: () => Konva.Group } | null>(null)
const stage = (): Konva.Stage | null => groupRef.value?.getNode()?.getStage() ?? null
const { pointerOverCanvas, pointerScreen, container: stageContainer } = useStagePointerHover(stage)

/** Far enough out to cover any viewport. */
const OUTSIDE = 1e7

const unit = computed(() => {
  const { zoom } = doc.canvasSettings.value
  return zoom > 0 ? 1 / zoom : 1
})

/** The target raster's corners in world space, clockwise from its origin. */
const scopeCorners = computed(() => {
  // Re-evaluates when the session's target changes.
  if (liquify.state.value !== 'editing' || !liquify.targetId.value) return null
  const target = liquify.targetSprite()
  if (!target) return null
  const t = spriteWorldTransform(target)
  const { width: w, height: h } = target.content
  return [
    t.point({ x: 0, y: 0 }),
    t.point({ x: w, y: 0 }),
    t.point({ x: w, y: h }),
    t.point({ x: 0, y: h }),
  ]
})

const dim = computed(() => {
  const corners = scopeCorners.value
  if (!corners) return null
  return {
    fill: 'rgba(0, 0, 0, 0.45)',
    sceneFunc(ctx: Konva.Context, shape: Konva.Shape) {
      ctx.beginPath()
      ctx.rect(-OUTSIDE, -OUTSIDE, 2 * OUTSIDE, 2 * OUTSIDE)
      // The scope, wound the other way, punches the hole (non-zero fill).
      const [a, b, c, d] = corners as [
        { x: number; y: number },
        { x: number; y: number },
        { x: number; y: number },
        { x: number; y: number },
      ]
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(d.x, d.y)
      ctx.lineTo(c.x, c.y)
      ctx.lineTo(b.x, b.y)
      ctx.closePath()
      ctx.fillStrokeShape(shape)
    },
  }
})

const dragRect = computed(() => {
  const drag = liquify.frameDragRect.value
  if (!drag || liquify.state.value !== 'framing') return null
  return {
    x: Math.min(drag.start.x, drag.current.x),
    y: Math.min(drag.start.y, drag.current.y),
    width: Math.abs(drag.current.x - drag.start.x),
    height: Math.abs(drag.current.y - drag.start.y),
    stroke: CONTENT_STROKE,
    strokeWidth: unit.value,
    dash: [6 * unit.value, 4 * unit.value],
  }
})

const ring = computed(() => {
  if (liquify.state.value !== 'editing') return null
  const screen = pointerScreen.value
  const s = stage()
  if (!pointerOverCanvas.value || !screen || !s) return null
  // Tracked so the ring follows pan, zoom and brush size changes.
  void doc.canvasSettings.value
  void prefs.liquifySizeRatio.value
  void liquify.targetId.value
  const target = liquify.targetSprite()
  if (!target) return null
  const toWorld = spriteWorldTransform(target)
  const local = toWorld.copy().invert().point(screenToWorld(s, screen))
  const radius = liquify.brushRadiusLocal()
  const origin = toWorld.point(local)
  const axisX = toWorld.point({ x: local.x + radius, y: local.y })
  const axisY = toWorld.point({ x: local.x, y: local.y + radius })
  return {
    x: origin.x,
    y: origin.y,
    radiusX: Math.hypot(axisX.x - origin.x, axisX.y - origin.y),
    radiusY: Math.hypot(axisY.x - origin.x, axisY.y - origin.y),
    rotation: (Math.atan2(axisX.y - origin.y, axisX.x - origin.x) * 180) / Math.PI,
    stroke: CONTENT_STROKE,
    strokeWidth: unit.value,
    shadowColor: '#000000',
    shadowBlur: 2,
    shadowOpacity: 0.7,
  }
})

watch(
  () => [ring.value !== null, stageContainer.value] as const,
  ([visible, container]) => {
    if (container) container.style.cursor = visible ? 'none' : ''
  },
)

onUnmounted(() => {
  const container = stageContainer.value
  if (container) container.style.cursor = ''
})
</script>
