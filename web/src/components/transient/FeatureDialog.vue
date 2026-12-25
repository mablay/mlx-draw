<!--
  FeatureDialog.vue — shown when a feature is used that is not enabled yet
  (@doc docs/frontend/models-dialog.md#features). Says what the feature does and
  how large its download is; the user enables it or goes on without it.
  While the download runs it shows the progress and can be closed: the
  download continues in the background.
-->
<template>
  <div
    v-if="feature"
    class="feature-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="feature-dialog-title"
    @click.self="close"
  >
    <div class="feature-card">
      <h3 id="feature-dialog-title">{{ feature.label }}</h3>
      <p>{{ feature.summary }}</p>

      <template v-if="feature.status === 'downloading'">
        <p>Downloading {{ gbLabel(feature.download_bytes) }}. You can keep working.</p>
        <DownloadProgress :info="feature" />
      </template>
      <p v-else-if="feature.status === 'ready'">Ready to use.</p>
      <template v-else>
        <p v-if="feature.status === 'failed'" class="failed">
          The download failed: {{ feature.error }}
        </p>
        <p>
          This feature is not enabled. It needs a one-time download of
          {{ gbLabel(feature.download_bytes) }}. You can also enable it later under Models.
        </p>
      </template>

      <div class="actions">
        <template v-if="feature.status === 'missing' || feature.status === 'failed'">
          <button @click="close">Not now</button>
          <button ref="primary" class="primary" :disabled="enabling" @click="enable([feature.key])">
            {{ feature.status === 'failed' ? 'Try again' : 'Enable and download' }}
          </button>
        </template>
        <button v-else ref="primary" class="primary" @click="close">Close</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import DownloadProgress from '@/components/chrome/DownloadProgress.vue'
import { useFeatures } from '@/composables/useFeatures'
import { gbLabel } from '@/composables/useModelsDialog'

const { asked, enabling, features, enable, close } = useFeatures()
const feature = computed(() => features.value.find((f) => f.key === asked.value))

const primary = ref<HTMLButtonElement | null>(null)
watch(asked, (key) => {
  if (key !== null) void nextTick(() => primary.value?.focus())
})

// The hotkey dispatcher stands still while the dialog is open, so Escape
// is handled here.
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || asked.value === null) return
  event.preventDefault()
  event.stopImmediatePropagation()
  close()
}
onMounted(() => window.addEventListener('keydown', onKeydown, true))
onUnmounted(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<style scoped>
.feature-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 30;
}
.feature-card {
  width: min(420px, 92vw);
  padding: 16px 18px;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
}
.feature-card h3 {
  margin: 0 0 8px 0;
  font-size: 14px;
}
.feature-card p {
  margin: 0 0 12px 0;
  font-size: 13px;
  line-height: 1.5;
}
.feature-card .failed {
  color: #ef6f6f;
  overflow-wrap: anywhere;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
.actions button {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid #2c2c2c;
  background: #222;
  color: #ddd;
  cursor: pointer;
  font: inherit;
}
.actions .primary {
  border-color: #2f5cff;
  background: #2f5cff;
  color: #fff;
}
.actions button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
