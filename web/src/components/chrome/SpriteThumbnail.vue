<!--
  SpriteThumbnail.vue — 40×40 composite preview for a SpritesPanel row.

  Renders the sprite's `composite` surface (content filtered through its
  alpha mask) aspect-fit into a fixed 40×40 box with a tiny vue-konva
  stage, so a sprite row can be told apart from its neighbors at a glance.
  Konva re-reads the live canvas pixels on every draw, so a refresh is just
  `layer.batchDraw()` — no pixel copying, no dataURL snapshots.

  Canvas pixel mutations are invisible to Vue (@doc docs/konva-stage.md#reactivity), but the
  document store's write funnel swaps `content`/`mask` by identity, so
  watching those identities (plus `opacity` and the effects) and redrawing debounced
  (~250ms) keeps the thumbnail in sync with stroke commits, undo/redo,
  flatten commands, and streamed generation frames without a dedicated
  refresh signal. Attribute-level changes such as `opacity` and the effects
  scene function (the same filter the stage applies, with the blur radius
  scaled by the fit factor so it looks the same relative to the sprite)
  flow through the reactive `v-image` config on their own; the debounced batchDraw is a
  no-op for them.

  Composite dimensions are constant per sprite (the raster triplet is
  created once, and surface swaps are clipped to its dims), so the
  aspect-fit geometry is effectively static. Sprites that are not effectively
  visible (own flag off, or their group hidden) get a CSS-dimmed thumbnail —
  the row's and the group header's visibility toggles communicate why.

  `pointer-events: none` on the container keeps the Konva stage from
  capturing the row's click-select and drag-to-reorder interactions.
-->
<template>
  <div class="thumb" :class="{ dimmed: !effectivelyVisible }">
    <v-stage :config="{ width: THUMB_SIZE, height: THUMB_SIZE, listening: false }">
      <v-layer ref="layerRef">
        <v-image :config="imageConfig" />
      </v-layer>
    </v-stage>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type Konva from 'konva'
import { useDebounceFn } from '@vueuse/core'
import type { CanvasSprite } from '@/types/canvas'
import { isEffectivelyVisible } from '@/canvas/document'
import { effectsSceneFunc } from '@/canvas/effects'
import { useDocumentReader } from '@/composables/useDocumentReader'

const props = defineProps<{ sprite: CanvasSprite }>()

const doc = useDocumentReader()
const effectivelyVisible = computed(() => isEffectivelyVisible(doc.document.value, props.sprite))

const THUMB_SIZE = 40

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

const imageConfig = computed(() => {
  const composite = props.sprite.composite
  const fit = Math.min(THUMB_SIZE / composite.width, THUMB_SIZE / composite.height)
  const width = composite.width * fit
  const height = composite.height * fit
  return {
    image: composite.canvas,
    width,
    height,
    x: (THUMB_SIZE - width) / 2,
    y: (THUMB_SIZE - height) / 2,
    opacity: props.sprite.opacity,
    sceneFunc: effectsSceneFunc(props.sprite.effects, fit),
    listening: false,
  }
})

// The debounced redraw reads post-recomposite pixels: the funnel's
// recomposite() runs synchronously inside the same call that swaps the
// surface, so by the time this fires the composite is already up to date.
const redraw = useDebounceFn(() => {
  layerRef.value?.getNode()?.batchDraw()
}, 250)

watch(() => [props.sprite.content, props.sprite.mask, props.sprite.opacity], redraw)
</script>

<style scoped>
.thumb {
  flex: none;
  width: 40px;
  height: 40px;
  pointer-events: none;
  background: #111;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  overflow: hidden;
}
.thumb.dimmed {
  opacity: 0.35;
}
</style>
