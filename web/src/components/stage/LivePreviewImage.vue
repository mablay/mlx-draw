<!--
  LivePreviewImage.vue — the rough picture of a prompt that is still being
  typed, over the sprite it will be generated from
  (@doc docs/frontend/live-preview.md). Drawn after all sprites, because the
  result is placed on top of the stack. It never listens, so the sprite below
  stays clickable.
-->
<template>
  <v-image
    v-if="preview.shown.value"
    :config="{ name: 'live-preview', listening: false, ...preview.shown.value }"
  />
</template>

<script setup lang="ts">
import { useLivePreview } from '@/composables/useLivePreview'

const preview = useLivePreview()
</script>
