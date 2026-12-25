<!--
  FeatureProgress.vue — a feature's download progress: a bar and the percent.
  Shared by the Models dialog and the feature dialog.
-->
<template>
  <div class="progress">
    <progress max="100" :value="percent" aria-label="Download progress"></progress>
    <span>{{ percent }} %</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { FeatureInfo } from '@/backend/base'
import { featureProgress } from '@/composables/useFeatures'

const props = defineProps<{ info: FeatureInfo }>()
const percent = computed(() => featureProgress(props.info))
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
