<!--
  DestructiveConfirmModal.vue — transient component per @doc docs/ux-layout.md#layering-model (the
  z6 transient/modal tier). Generic yes/no modal driven by useConfirmStore.
  Captures all input while open (full-screen click-blocking overlay).
-->
<template>
  <div v-if="state.open" class="confirm-overlay" role="dialog" aria-modal="true">
    <div class="confirm-card">
      <h3>{{ state.title }}</h3>
      <p>{{ state.message }}</p>
      <div class="actions">
        <button class="cancel" @click="cancel">{{ state.cancelLabel }}</button>
        <button class="confirm" @click="confirm">{{ state.confirmLabel }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useConfirmStore } from '@/composables/useConfirmStore'

const { state, confirm, cancel } = useConfirmStore()
</script>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 30;
}
.confirm-card {
  min-width: 320px;
  max-width: 480px;
  padding: 16px 18px;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
}
.confirm-card h3 {
  margin: 0 0 8px 0;
  font-size: 14px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.confirm-card p {
  margin: 0 0 16px 0;
  font-size: 13px;
  line-height: 1.5;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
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
.actions .confirm {
  border-color: #ff5c5c;
  background: #5c1f1f;
  color: #ffd0d0;
}
</style>
