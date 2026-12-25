<!--
  DownloadProgress.vue — a model download's progress: a bar and the percent.
  Shared by the Models, feature and first-start dialogs. Without a known size
  the bar only shows that something is happening. After the last byte the
  backend checks the file, which takes a while for a large one.
-->
<template>
  <div class="progress">
    <progress max="100" :value="percent ?? undefined" aria-label="Download progress"></progress>
    <span>{{ label }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { downloadPercent, gbLabel, type DownloadBytes } from '@/composables/useModelsDialog'

const props = defineProps<{ info: DownloadBytes }>()
const percent = computed(() => downloadPercent(props.info))
const label = computed(() => {
  if (percent.value === null) return gbLabel(props.info.downloaded_bytes)
  return percent.value === 100 ? 'Checking the file…' : `${percent.value} %`
})
</script>

<style scoped>
.progress {
  display: flex;
  align-items: center;
  gap: 8px;
  color: #888;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
progress {
  flex: 1;
  height: 6px;
  /* The browser's own track is light and looks like a full bar here. */
  appearance: none;
  border: none;
  border-radius: 3px;
  overflow: hidden;
  background: #333;
}
progress::-webkit-progress-bar {
  background: #333;
}
progress::-webkit-progress-value {
  background: #2f5cff;
}
</style>
