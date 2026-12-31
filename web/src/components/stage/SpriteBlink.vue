<!--
  SpriteBlink.vue — one short blink of a sprite's border, raised by entering
  its row in the Sprites Panel (@doc docs/frontend/groups.md#sprites-panel).

  It is the thin blue border of the transform controls, without the handles,
  fading in and out. Lives in the overlay layer, so only the overlay is
  redrawn meanwhile, never the sprites.
-->
<template>
  <v-rect v-if="config" ref="rectRef" :config="config" />
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import Konva from 'konva'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSpriteBlink } from '@/composables/useSpriteBlink'

const BLINK_SECONDS = 0.5

const doc = useDocumentReader()
const { request, clear } = useSpriteBlink()

const config = computed(() => {
  const id = request.value?.spriteId
  const sprite = id === undefined ? undefined : doc.sprites.value.find((s) => s.id === id)
  if (!sprite) return null
  return {
    ...sprite.transform,
    name: 'sprite-outline-blink',
    width: sprite.composite.width,
    height: sprite.composite.height,
    stroke: '#4f8cff',
    strokeWidth: 1,
    strokeScaleEnabled: false,
    listening: false,
  }
})

/** Up to the full change and back to the start, rising faster than it falls. */
function upAndBack(time: number, start: number, change: number, duration: number): number {
  return start + change * Math.sin(Math.PI * (time / duration) ** 0.6)
}

const rectRef = ref<{ getNode: () => Konva.Rect } | null>(null)
let tween: Konva.Tween | null = null

function stop(): void {
  tween?.destroy()
  tween = null
}

watch(
  request,
  () => {
    stop()
    const node = rectRef.value?.getNode()
    if (!node) return
    node.opacity(0)
    tween = new Konva.Tween({
      node,
      opacity: 1,
      duration: BLINK_SECONDS,
      easing: upAndBack,
      onFinish: clear,
    })
    tween.play()
  },
  { flush: 'post' },
)

onUnmounted(stop)
</script>
