<!--
  RedrawMaskTint.vue — hosted inside MagicMaskLayer's Konva layer (the stage
  keeps to five layers; a redraw preview and a Magic Mask session never
  overlap, since each belongs to its own tool).

  Tints the change mask a single-sprite redraw would submit, at the
  sprite's world placement (rotation aware):

  - Refine (@doc docs/frontend/redraw-change-mask.md#seeing-the-mask): while
    the user adjusts a redraw control or points at the redraw controls.
  - Replace and Blend (@doc docs/backend/replace.md#shapes-that-work):
    while the pointer is over the panel, with a dashed outline of the crop the backend renders
    (@doc docs/backend/replace.md#the-extract), at a constant width and dash
    on screen; over the Patch button, what a patch would fill, without it.
  - Expand: while the frame shows, the hole a submission would send, cut to
    the frame; no crop outline, since the frame's own outline (drawn by
    ExpandFrameHandles) is the outline.

  The tint is the two-node recipe: the mask surface, then a 'source-in' rect
  over the visible world. Because 'source-in' erases everything beneath it
  in the layer, this component draws first in the layer, and the crop
  outline draws after the tint pair. It never listens.
-->
<template>
  <template v-if="nodes">
    <v-image :config="nodes.image" />
    <v-rect :config="nodes.rect" />
    <v-line v-if="nodes.outline" :config="nodes.outline" />
  </template>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useChangeMaskPreview } from '@/composables/useChangeMaskPreview'
import { useReplacePreview } from '@/composables/useReplacePreview'
import { useExpandPreview } from '@/composables/useExpandPreview'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useViewport } from '@/composables/useViewport'
import { CHANGE_MASK_TINT, REPLACE_CROP_STROKE } from '@/tools/mode-colors'

const preview = useChangeMaskPreview()
const replacePreview = useReplacePreview()
const expandPreview = useExpandPreview()
const doc = useDocumentReader()
const { viewport } = useViewport()

const nodes = computed(() => {
  const refine = preview.tint.value
  const replace = refine ? null : replacePreview.tint.value
  const expand = refine || replace ? null : expandPreview.tint.value
  const tint = refine ?? replace ?? expand
  if (!tint) return null
  const { panX, panY, zoom } = doc.canvasSettings.value
  const s = zoom > 0 ? 1 / zoom : 1
  return {
    image: {
      image: tint.surface.canvas,
      ...(expand
        ? { crop: expand.crop, width: expand.crop.width, height: expand.crop.height }
        : {}),
      ...tint.transform,
      listening: false,
    },
    rect: {
      x: -panX * s,
      y: -panY * s,
      width: viewport.width * s,
      height: viewport.height * s,
      fill: CHANGE_MASK_TINT,
      globalCompositeOperation: 'source-in' as GlobalCompositeOperation,
      listening: false,
    },
    outline: replace?.outline
      ? {
          points: replace.outline.flatMap((p) => [p.x, p.y]),
          closed: true,
          stroke: REPLACE_CROP_STROKE,
          strokeWidth: s,
          dash: [6 * s, 4 * s],
          listening: false,
        }
      : null,
  }
})
</script>
