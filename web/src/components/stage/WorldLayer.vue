<!--
  WorldLayer.vue — z0 inside the Konva Stage per @doc docs/ux-layout.md#layering-model.

  Iterates document.sprites, rendering each CanvasSprite via WorldSpriteNode.
  The per-sprite transform binding lives in WorldSpriteNode so the OverlayLayer
  can reach the Konva node ref directly for the Transformer.

  The layer carries `name: 'world-layer'` so the brush engine can locate it
  via `stage.findOne('.world-layer')` without going through Vue refs (the
  engine runs outside a Vue component context, called from a tool binding).
  `defineExpose({ getNode() })` is exposed for future Vue-side callers.
-->
<template>
  <v-layer ref="layerRef" :config="layerConfig">
    <WorldSpriteNode v-for="sprite in sprites" :key="sprite.id" :sprite="sprite" />
    <LivePreviewImage />
  </v-layer>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type Konva from 'konva'
import type { CanvasSprite } from '@/types/canvas'
import LivePreviewImage from './LivePreviewImage.vue'
import WorldSpriteNode from './WorldSpriteNode.vue'

const props = defineProps<{ sprites: CanvasSprite[] }>()

const sprites = computed(() => props.sprites)

const layerConfig = { name: 'world-layer', listening: true }

const layerRef = ref<{ getNode: () => Konva.Layer } | null>(null)

defineExpose({
  getNode(): Konva.Layer | null {
    return layerRef.value?.getNode() ?? null
  },
})

void props
</script>
