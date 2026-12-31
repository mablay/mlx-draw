<!--
  SpriteBlink.vue — one short blink of a sprite's outline, raised by entering
  its row in the Sprites Panel (@doc docs/frontend/groups.md#sprites-panel).

  Lives in the overlay layer, so only the overlay is redrawn while it fades,
  never the sprites. A dark line under the light one keeps it readable on any
  picture; both keep their screen width at every zoom.
-->
<template>
  <v-group
    v-if="sprite"
    ref="groupRef"
    :config="{ name: 'sprite-outline-blink', listening: false, ...sprite.transform }"
  >
    <v-rect v-for="line in LINES" :key="line.stroke" :config="{ ...line, ...size }" />
  </v-group>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import Konva from 'konva'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSpriteBlink } from '@/composables/useSpriteBlink'

const FADE_SECONDS = 0.5
const LINES = [
  { stroke: 'rgba(0, 0, 0, 0.5)', strokeWidth: 4, strokeScaleEnabled: false },
  { stroke: '#ffffff', strokeWidth: 2, strokeScaleEnabled: false },
]

const doc = useDocumentReader()
const { request, clear } = useSpriteBlink()

const sprite = computed(() => {
  const id = request.value?.spriteId
  return id === undefined ? undefined : doc.sprites.value.find((s) => s.id === id)
})
const size = computed(() => ({
  width: sprite.value?.composite.width ?? 0,
  height: sprite.value?.composite.height ?? 0,
}))

const groupRef = ref<{ getNode: () => Konva.Group } | null>(null)
let tween: Konva.Tween | null = null

function stop(): void {
  tween?.destroy()
  tween = null
}

watch(
  request,
  () => {
    stop()
    const node = groupRef.value?.getNode()
    if (!node) return
    node.opacity(1)
    tween = new Konva.Tween({
      node,
      opacity: 0,
      duration: FADE_SECONDS,
      easing: Konva.Easings.EaseIn,
      onFinish: clear,
    })
    tween.play()
  },
  { flush: 'post' },
)

onUnmounted(stop)
</script>
