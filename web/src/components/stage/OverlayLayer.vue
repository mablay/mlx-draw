<!--
  OverlayLayer.vue — z1 inside the Konva Stage per @doc docs/ux-layout.md#layering-model.

  Renders the marquee select rect and the empty-sprite tool's bbox preview
  during a drag, and the frames of Expand (ExpandFrameHandles) and Crop
  (CropOverlay) with their handles; while one shows, the Transformer is detached from its nodes, so
  its handles are the only ones on the sprite. SpriteBlink outlines a sprite
  for a moment when the pointer enters its panel row. While a Replace area
  is edited, the Transformer keeps its thin border, so the selection stays
  readable, and loses its handles: a press there draws on the area. Stacked below the mask view (z2), magic-mask overlay (z3),
  and brush cursor (z4) layers. The Konva.Transformer is
  created imperatively in onMounted (rather than via <v-transformer>) so
  we can fully control when its `nodes(...)` is set and when its event
  listeners attach — bypassing vue-konva's ref-population timing.

  Scale/rotate commands: the Transformer mutates nodes directly during the
  gesture, so the command is committed once at `transformend` (never
  mid-transformation) via the `sprite-transform` action — the same
  plain-data intent the select tool's move drag dispatches.
-->
<template>
  <v-layer ref="layerRef" :config="{ name: 'overlay-layer', listening: true }">
    <v-rect
      v-if="marqueeRect"
      :config="{
        x: marqueeX,
        y: marqueeY,
        width: marqueeWidth,
        height: marqueeHeight,
        stroke: '#4f8cff',
        strokeWidth: screenScale,
        dash: [4 * screenScale, 4 * screenScale],
        listening: false,
      }"
    />
    <v-rect
      v-if="emptySpriteBboxRect"
      :config="{
        x: emptySpriteBboxX,
        y: emptySpriteBboxY,
        width: emptySpriteBboxWidth,
        height: emptySpriteBboxHeight,
        stroke: '#4f8cff',
        strokeWidth: screenScale,
        dash: [4 * screenScale, 4 * screenScale],
        listening: false,
      }"
    />
    <ExpandFrameHandles />
    <CropOverlay />
    <SpriteBlink />
  </v-layer>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import Konva from 'konva'
import { useSessionState } from '@/composables/useSessionState'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useMarquee } from '@/composables/useMarquee'
import { useEmptySpriteBbox } from '@/composables/useEmptySpriteBbox'
import { snapshotTransform, type TransformSnapshot } from '@/canvas/geometry'
import { withTopEdgeRotation } from '@/canvas/orientation'
import { dispatchAction } from '@/application/actions'
import { useExpandPreview } from '@/composables/useExpandPreview'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useCrop } from '@/composables/useCrop'
import CropOverlay from './CropOverlay.vue'
import ExpandFrameHandles from './ExpandFrameHandles.vue'
import SpriteBlink from './SpriteBlink.vue'
import type { SpriteId, Transform } from '@/types/canvas'

const session = useSessionState()
const doc = useDocumentReader()
const marquee = useMarquee()
const emptySpriteBbox = useEmptySpriteBbox()
const expandPreview = useExpandPreview()
const replaceArea = useReplaceArea()
const crop = useCrop()

/** Whether Expand or Crop shows a frame with handles of its own. */
const frameShown = computed(() => expandPreview.frameShown.value || crop.sprite.value !== null)

// The overlay draws in world coordinates, so the stage zoom multiplies any
// stroke width on screen. Dividing by the zoom keeps the dashed previews at
// a constant screen-space width/dash size at any zoom level.
const screenScale = computed(() => {
  const zoom = doc.canvasSettings.value.zoom
  return zoom > 0 ? 1 / zoom : 1
})

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

const ANCHORS = [
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
  'middle-left',
  'middle-right',
  'top-center',
  'bottom-center',
]

let transformer: Konva.Transformer | null = null

const marqueeRect = computed(() => marquee.rect.value)
const marqueeX = computed(() => {
  const r = marquee.rect.value
  return r ? Math.min(r.start.x, r.current.x) : 0
})
const marqueeY = computed(() => {
  const r = marquee.rect.value
  return r ? Math.min(r.start.y, r.current.y) : 0
})
const marqueeWidth = computed(() => {
  const r = marquee.rect.value
  return r ? Math.abs(r.current.x - r.start.x) : 0
})
const marqueeHeight = computed(() => {
  const r = marquee.rect.value
  return r ? Math.abs(r.current.y - r.start.y) : 0
})

const emptySpriteBboxRect = computed(() => emptySpriteBbox.rect.value)
const emptySpriteBboxX = computed(() => {
  const r = emptySpriteBbox.rect.value
  return r ? Math.min(r.start.x, r.current.x) : 0
})
const emptySpriteBboxY = computed(() => {
  const r = emptySpriteBbox.rect.value
  return r ? Math.min(r.start.y, r.current.y) : 0
})
const emptySpriteBboxWidth = computed(() => {
  const r = emptySpriteBbox.rect.value
  return r ? Math.abs(r.current.x - r.start.x) : 0
})
const emptySpriteBboxHeight = computed(() => {
  const r = emptySpriteBbox.rect.value
  return r ? Math.abs(r.current.y - r.start.y) : 0
})

/** One tracked node's placement at gesture start/end (local, pre-command). */
interface NodeSnapshot {
  spriteId: SpriteId
  transform: Transform
}

function spriteSnapshots(tr: Konva.Transformer): NodeSnapshot[] {
  const snapshots: NodeSnapshot[] = []
  for (const node of tr.nodes()) {
    const name = node.name()
    if (!name || !name.startsWith('sprite-')) continue
    snapshots.push({
      spriteId: name.slice('sprite-'.length) as SpriteId,
      transform: snapshotTransform(node),
    })
  }
  return snapshots
}

function refreshTransformer(): void {
  if (!transformer) return
  const stage = transformer.getStage()
  if (!stage) {
    transformer.nodes([])
    transformer.forceUpdate()
    return
  }
  const ids = frameShown.value ? [] : Array.from(session.selectedSpriteIds.value)
  const nodes: Konva.Node[] = []
  for (const id of ids) {
    // Konva selectors only support '#id', '.name' and 'Type' — attribute
    // selectors like '[name=...]' are invalid and match nothing, so query
    // the group's name with the class-style selector.
    const node = stage.findOne<Konva.Group>(`.sprite-${id}`)
    if (node) nodes.push(node)
  }
  const handles = replaceArea.editing.value === null
  transformer.enabledAnchors(handles ? ANCHORS : [])
  transformer.rotateEnabled(handles)
  transformer.listening(handles)
  transformer.nodes(nodes)
  // The frame's rotation puts the rotate handle on the sprite's own top edge.
  const [only] = nodes
  if (only && nodes.length === 1) {
    transformer.rotation(withTopEdgeRotation(snapshotTransform(only)).rotation)
  }
  transformer.forceUpdate()
  transformer.getLayer()?.batchDraw()
}

function attachTransformerListeners(tr: Konva.Transformer): void {
  let before: NodeSnapshot[] = []

  tr.on('transformstart', () => {
    before = spriteSnapshots(tr)
  })
  tr.on('transformend', () => {
    const after = spriteSnapshots(tr)
    const afterById = new Map(after.map((s) => [s.spriteId, s.transform]))
    const updates: TransformSnapshot[] = before
      .filter((s) => afterById.has(s.spriteId))
      .map((s) => ({
        spriteId: s.spriteId,
        before: s.transform,
        after: afterById.get(s.spriteId)!,
      }))
    void dispatchAction({ type: 'sprite-transform', updates })
    before = []
    // The commit may have turned the sprite's rasters: refit once Vue has
    // updated the nodes.
    void nextTick(refreshTransformer)
  })
}

onMounted(() => {
  const layer = layerRef.value?.getNode()
  if (!layer) return
  transformer = new Konva.Transformer({
    rotateEnabled: true,
    // Konva reads a left-right mirror as an upside-down one turned by 180° and
    // would move the rotate handle to the bottom; refreshTransformer sets the
    // rotation instead.
    useSingleNodeRotation: false,
    enabledAnchors: ANCHORS,
    borderStroke: '#4f8cff',
    anchorStroke: '#4f8cff',
    anchorFill: '#ffffff',
  })
  layer.add(transformer)
  attachTransformerListeners(transformer)
  refreshTransformer()
})

onUnmounted(() => {
  transformer?.destroy()
  transformer = null
})

// Undo and redo change the rotation and, by turning the rasters, the size of
// a selected sprite; the Transformer follows neither by itself.
const selectedFrames = computed(() =>
  doc.sprites.value
    .filter((sprite) => session.selectedSpriteIds.value.has(sprite.id))
    .map(
      ({ composite, transform }) =>
        `${composite.width}x${composite.height}@${transform.rotation}/${Math.sign(transform.scaleY)}`,
    )
    .join(','),
)

watch(
  () =>
    Array.from(session.selectedSpriteIds.value).join(',') +
    `|${frameShown.value}|${replaceArea.editing.value !== null}|${selectedFrames.value}`,
  async () => {
    await nextTick()
    refreshTransformer()
  },
)
</script>
