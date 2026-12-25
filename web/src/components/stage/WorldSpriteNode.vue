<!--
  WorldSpriteNode.vue — one CanvasSprite rendered as a Konva Group + Image.

  The v-group's transform props are
  reactively bound to `sprite.transform`, but Konva mutates the node directly
  during a drag without going through Vue. Because the only writer to
  `sprite.transform` is the store's `applyTransforms` (called from a
  command's exec/undo, never mid-drag), the watcher only fires on
  commit and brings Vue + Konva back in sync.

  While a 3D Turn or Liquify session is live on this sprite, or the brush
  live preview shows it, the session's transient view (an offscreen canvas
  in the sprite's local raster space) replaces the composite picture at the
  same z-position; the group, its transform and its opacity are untouched,
  so a turned, rotated or scaled sprite needs no extra placement math and
  sprites above it still cover it.

  The sprite's effects draw through a scene function that sets the canvas
  filter around Konva's own image drawing — the same filter every offscreen
  bake applies (canvas/effects.ts), with the blur radius scaled by the
  current matrix so it stays sprite-local at any zoom. The hit region stays
  the plain image rect (@doc docs/frontend/sprite-effects.md#rendering).

  Exposes the underlying Konva.Group so the OverlayLayer's Transformer can
  bind to it and read attrs at transformstart/transformend.
-->
<template>
  <v-group
    ref="groupRef"
    :config="{
      name: `sprite-${sprite.id}`,
      x: sprite.transform.x,
      y: sprite.transform.y,
      scaleX: sprite.transform.scaleX,
      scaleY: sprite.transform.scaleY,
      rotation: sprite.transform.rotation,
      visible: effectivelyVisible,
      opacity: sprite.opacity,
    }"
  >
    <v-image
      :config="{
        image: sprite.composite.canvas,
        width: sprite.composite.width,
        height: sprite.composite.height,
        visible: !transientView,
        listening: true,
        ...effectsConfig,
      }"
    />
    <v-image
      v-if="transientView"
      :config="{
        name: 'transient-view',
        image: transientView.canvas,
        x: transientView.rect.x,
        y: transientView.rect.y,
        width: transientView.rect.width,
        height: transientView.rect.height,
        listening: true,
        ...effectsConfig,
      }"
    />
    <PendingSpriteGhost
      v-if="sprite.status.kind === 'pending'"
      :sprite="sprite"
      :label="hiddenByScreening ? 'generating… · Hidden by SFW mode' : 'generating…'"
    />
  </v-group>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type Konva from 'konva'
import type { CanvasSprite } from '@/types/canvas'
import { isEffectivelyVisible } from '@/canvas/document'
import { effectsSceneFunc } from '@/canvas/effects'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useTurn3d } from '@/composables/useTurn3d'
import { useLiquify } from '@/composables/useLiquify'
import { useBrushPreview } from '@/composables/useBrushPreview'
import { useJobsStore } from '@/composables/useJobsStore'
import PendingSpriteGhost from './PendingSpriteGhost.vue'

const store = useDocumentReader()

const props = defineProps<{ sprite: CanvasSprite }>()

// SFW screening blurred this pending sprite's latest preview.
const hiddenByScreening = computed(
  () => useJobsStore().hiddenPreviewSpriteId.value === props.sprite.id,
)

// The same visibility rule every flatten / export / extract pass applies:
// the sprite's own flag and its group's (canvas/document.ts). Tracks both
// the sprite and the group records.
const effectivelyVisible = computed(() => isEffectivelyVisible(store.document.value, props.sprite))

// A new scene function per effects change makes vue-konva redraw the node.
const effectsConfig = computed(() => ({ sceneFunc: effectsSceneFunc(props.sprite.effects) }))

const groupRef = ref<{ getNode: () => Konva.Group } | null>(null)

const turn = useTurn3d()
const liquify = useLiquify()
const brushPreview = useBrushPreview()
// The one session view this sprite shows instead of its composite, if any.
const transientView = computed(() => {
  if (turn.spriteId.value === props.sprite.id) return turn.view.value
  if (liquify.targetId.value === props.sprite.id) return liquify.view.value
  if (brushPreview.targetId.value === props.sprite.id) return brushPreview.view.value
  return null
})

// The view's canvas element is reused across renders, so its pixels change
// without any prop changing: redraw the layer for every new render.
watch(
  () => transientView.value?.version,
  () => groupRef.value?.getNode()?.getLayer()?.batchDraw(),
  { flush: 'post' },
)

defineExpose({
  getNode(): Konva.Group | null {
    return groupRef.value?.getNode() ?? null
  },
})
</script>
