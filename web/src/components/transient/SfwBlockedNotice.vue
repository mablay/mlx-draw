<!--
  SfwBlockedNotice.vue — the prominent notice shown when SFW mode stopped a
  generation (@doc docs/frontend/panels.md#safe-mode). A banner at the top of
  the canvas that stays until dismissed; deliberately not a toast, and with
  no bypass action — switching SFW mode off is a deliberate step in the menu.
-->
<template>
  <div v-if="notice.message.value" class="sfw-notice" role="alert">
    <AppIcon class="shield" name="state.safe-mode" :size="20" />
    <p>{{ notice.message.value }}</p>
    <button aria-label="Dismiss" title="Dismiss" @click="notice.dismiss()">
      <AppIcon name="action.close" :size="16" />
    </button>
  </div>
</template>

<script setup lang="ts">
import AppIcon from '@/components/icons/AppIcon.vue'
import { useSfwNotice } from '@/composables/useSfwNotice'

const notice = useSfwNotice()
</script>

<style scoped>
.sfw-notice {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  max-width: min(560px, calc(100vw - 32px));
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  background: #3a1d1d;
  border: 1px solid #b04a4a;
  border-radius: 8px;
  color: #ffd9d9;
  font-size: 13px;
  line-height: 1.45;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
}
.shield {
  margin-top: 1px;
}
p {
  margin: 0;
  flex: 1;
}
button {
  background: transparent;
  border: none;
  color: #ffd9d9;
  cursor: pointer;
  font: inherit;
  display: flex;
  padding: 2px;
}
</style>
