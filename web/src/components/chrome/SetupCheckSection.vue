<!--
  SetupCheckSection.vue — body of the burger menu's Backend section. Lists
  every generation requirement against the MLX backend (backend reachable,
  selected checkpoint installed, support-asset cache with per-asset
  bootstrapper statuses, size-contract drift) as ok / missing / warn /
  checking with an action: open the Models dialog (the single install
  surface) or retry. Carries the first-run per-origin IndexedDB notice.
-->
<template>
  <div class="setup-section">
    <div v-if="!prefs.setupCheckSeen.value" class="first-run">
      Projects autosave in this browser for this exact address (host + port). If you later open the
      app at a different address, the saved project will not follow — use
      <strong>Save project</strong> in this menu to keep a copy.
    </div>

    <div v-for="row in check.rows.value" :key="row.id" class="row" :class="`status-${row.status}`">
      <div class="row-head">
        <span class="glyph"
          ><AppIcon :name="iconFor(row.status)" :size="14" :spin="row.status === 'checking'"
        /></span>
        <span class="label">{{ row.label }}</span>
        <button
          v-if="row.action === 'retry'"
          class="action"
          :disabled="check.checking.value"
          @click="check.recheck()"
        >
          Retry
        </button>
        <button
          v-else-if="row.action === 'open-models'"
          class="action"
          @click="modelsDialog.openModels()"
        >
          Open Models
        </button>
      </div>
      <div v-if="row.status !== 'ok'" class="detail">{{ row.detail }}</div>
    </div>

    <button class="recheck" :disabled="check.checking.value" @click="check.recheck()">
      Re-check everything
    </button>
  </div>
</template>

<script setup lang="ts">
import AppIcon from '@/components/icons/AppIcon.vue'
import type { IconName } from '@/components/icons/iconRegistry'
import { useSetupCheck, type CheckStatus } from '@/composables/useSetupCheck'
import { useModelsDialog } from '@/composables/useModelsDialog'
import { useUiPrefs } from '@/composables/useUiPrefs'

const check = useSetupCheck()
const modelsDialog = useModelsDialog()
const prefs = useUiPrefs()

function iconFor(status: CheckStatus): IconName {
  switch (status) {
    case 'ok':
      return 'state.ok'
    case 'missing':
      return 'state.error'
    case 'warn':
      return 'state.warning'
    case 'checking':
      return 'state.busy'
    case 'unknown':
      return 'state.unknown'
  }
}
</script>

<style scoped>
.setup-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 6px 6px;
  color: #ddd;
  font-size: 12px;
}
.first-run {
  background: #2a2416;
  border: 1px solid #6b5a24;
  border-radius: 6px;
  padding: 8px;
  color: #e8d9a8;
  line-height: 1.5;
}
.row {
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.row.status-ok {
  border-color: #274a27;
}
.row.status-missing {
  border-color: #5a2a2a;
}
.row.status-warn {
  border-color: #5a4a2a;
}
.row-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.glyph {
  display: flex;
  width: 14px;
  justify-content: center;
}
.status-ok .glyph {
  color: #6fce6f;
}
.status-missing .glyph {
  color: #ef6f6f;
}
.status-warn .glyph {
  color: #ffb44f;
}
.status-checking .glyph {
  color: #ffb44f;
}
.label {
  flex: 1;
}
.action {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 2px 8px;
  font: inherit;
  cursor: pointer;
}
.action:disabled {
  opacity: 0.5;
  cursor: progress;
}
.detail {
  color: #999;
  font-size: 11px;
  line-height: 1.4;
  white-space: pre-line;
}
.recheck {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: #ddd;
  padding: 6px 0;
  font: inherit;
  cursor: pointer;
}
.recheck:disabled {
  opacity: 0.5;
  cursor: progress;
}
</style>
