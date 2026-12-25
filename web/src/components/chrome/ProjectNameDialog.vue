<!--
  ProjectNameDialog.vue — the Project name dialog
  (@doc docs/frontend/projects-folder.md#saving), driven by
  useProjectNameDialog. Shown on the first save of a project into the
  projects folder: the name becomes the document name and the file name.
  A name already taken in the folder is an inline error. Enter saves, Esc
  cancels; the hotkey dispatcher is silent while it is open.
-->
<template>
  <div v-if="state.open" class="name-overlay" role="dialog" aria-modal="true">
    <form class="name-card" @submit.prevent="confirm">
      <h3>Name this project</h3>
      <p>It is saved as a .webp file under this name in the projects folder.</p>
      <input
        ref="inputEl"
        v-model="state.name"
        class="name-input"
        type="text"
        aria-label="Project name"
        spellcheck="false"
        @input="state.error = null"
        @keydown.escape.prevent.stop="cancel"
      />
      <p v-if="state.error" class="error">{{ state.error }}</p>
      <div class="actions">
        <button type="button" class="cancel" @click="cancel">Cancel</button>
        <button type="submit" class="confirm" :disabled="state.checking">Save</button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useProjectNameDialog } from '@/composables/useProjectNameDialog'

const { state, confirm, cancel } = useProjectNameDialog()
const inputEl = ref<HTMLInputElement | null>(null)

watch(
  () => state.open,
  async (isOpen) => {
    if (!isOpen) return
    await nextTick()
    inputEl.value?.focus()
    inputEl.value?.select()
  },
)
</script>

<style scoped>
.name-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 30;
}
.name-card {
  width: min(400px, 92vw);
  padding: 16px 18px;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
}
.name-card h3 {
  margin: 0 0 8px 0;
  font-size: 14px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.name-card p {
  margin: 0 0 12px 0;
  font-size: 13px;
  line-height: 1.5;
}
.name-input {
  box-sizing: border-box;
  width: 100%;
  padding: 6px 8px;
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  font: inherit;
  font-size: 13px;
}
.name-input:focus {
  outline: none;
  border-color: #4a4a4a;
}
.name-card .error {
  margin: 6px 0 0 0;
  color: #ef6f6f;
  font-size: 12px;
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
.actions .confirm {
  border-color: #2f5cff;
  background: #1f2c5c;
  color: #d6e0ff;
}
.actions .confirm:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
