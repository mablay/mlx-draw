<!--
  ToastStack.vue — transient component per ux-layout "Toast
  / Status Line". Renders ephemeral messages from useToastStore; auto-dismiss
  is owned by the store. Mounted in the z6 transient tier in App.vue so it
  draws on top of chrome but stays dismissable by the user. Above the
  messages it shows the running "Save project" with a progress bar
  (@doc docs/frontend/projects-folder.md#save-progress).
-->
<template>
  <div class="toast-stack" role="status" aria-live="polite">
    <div v-if="save.active.value" class="toast toast-progress" aria-busy="true">
      <div class="progress-label">{{ saveLabel }}</div>
      <div
        class="progress-track"
        role="progressbar"
        aria-label="Saving project"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="Math.round(save.fraction.value * 100)"
      >
        <div class="progress-fill" :style="{ width: `${save.fraction.value * 100}%` }" />
      </div>
    </div>
    <div
      v-for="t in messages"
      :key="t.id"
      :class="['toast', `toast-${t.kind}`]"
      @click="dismiss(t.id)"
    >
      {{ t.message }}
      <button v-if="t.kind === 'warning'" aria-label="Dismiss" title="Dismiss">
        <AppIcon name="action.close" :size="16" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import { useSaveProgress } from '@/composables/useSaveProgress'
import { useToastStore } from '@/composables/useToastStore'

const { messages, dismiss } = useToastStore()
const save = useSaveProgress()

const saveLabel = computed(() => {
  const { phase, done, total } = save.state
  if (phase === 'writing') return 'Saving project… writing file'
  if (total === 0) return 'Saving project…'
  return `Saving project… ${done} of ${total} ${total === 1 ? 'sprite' : 'sprites'}`
})
</script>

<style scoped>
.toast-stack {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 20;
  pointer-events: none;
}
.toast {
  pointer-events: auto;
  padding: 8px 14px;
  border-radius: 6px;
  background: rgba(20, 20, 20, 0.95);
  border: 1px solid #2c2c2c;
  color: #ddd;
  font-size: 13px;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  min-width: 220px;
  text-align: center;
}
.toast-progress {
  cursor: default;
  border-color: #2f5cff;
  min-width: 260px;
  /* Quick saves finish before it shows; opacity animates off the main thread. */
  animation: progress-appear 120ms ease-out 250ms both;
}
.progress-label {
  margin-bottom: 6px;
  font-variant-numeric: tabular-nums;
}
.progress-track {
  height: 4px;
  border-radius: 2px;
  background: #2c2c2c;
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  background: #2f5cff;
  transition: width 120ms linear;
}
@keyframes progress-appear {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.toast-info {
  border-color: #2f5cff;
}
.toast-warning {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: min(480px, calc(100vw - 32px));
  box-sizing: border-box;
  border-color: #d9a13b;
  color: #ffe0a3;
  line-height: 1.45;
  text-align: left;
}
.toast-warning button {
  display: flex;
  padding: 2px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.toast-error {
  border-color: #ff5c5c;
  color: #ffb3b3;
}
</style>
