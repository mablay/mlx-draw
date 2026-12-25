<!--
  HotkeysDialog.vue — near-fullscreen Keyboard Shortcuts dialog
  (@doc docs/frontend/hotkeys.md#the-shortcuts-dialog), opened from the
  burger menu. Lists every binding of the hotkey table by group with its
  effective combo, and lets the user change, unbind or reset each one, or
  reset all. Change starts capture: the next key combination (Esc and Enter
  included) is taken for the row; Cancel or a click elsewhere ends capture.
  A combo another binding in the same scope already uses asks inline before
  it is reassigned (the other binding is left unbound). While the dialog is
  open the hotkey dispatcher is silent; the dialog owns Esc (close).
-->
<template>
  <div v-if="dialog.open.value" class="hotkeys-overlay" role="dialog" aria-modal="true">
    <div class="hotkeys-card">
      <header class="hotkeys-head">
        <h2>Keyboard shortcuts</h2>
        <input
          ref="searchEl"
          v-model="search"
          class="search"
          type="search"
          placeholder="Filter…"
          aria-label="Filter shortcuts"
        />
        <span class="summary">{{ summary }}</span>
        <button class="action" :disabled="modifiedCount === 0" @click="onResetAll">
          Reset all
        </button>
        <button
          class="close"
          title="Close (esc)"
          aria-label="Close"
          @click="dialog.closeShortcuts()"
        >
          <AppIcon name="action.close" :size="16" />
        </button>
      </header>

      <div class="hotkeys-body">
        <p v-if="sections.length === 0" class="empty">No shortcut matches “{{ search }}”.</p>
        <section v-for="section in sections" :key="section.group">
          <h3>{{ section.group }}</h3>
          <div
            v-for="row in section.rows"
            :key="row.binding.id"
            class="row"
            :class="{ capturing: capturingId === row.binding.id }"
          >
            <div class="what">
              <span class="description">{{ row.binding.description }}</span>
              <span v-if="row.binding.scope !== 'global'" class="scope">
                Only in {{ HOTKEY_SCOPE_LABELS[row.binding.scope] }}
              </span>
              <span v-for="note in row.notes" :key="note" class="note">{{ note }}</span>
              <span v-if="refusal && capturingId === row.binding.id" class="error">
                {{ refusal }}
              </span>
              <span v-if="pending && pending.id === row.binding.id" class="conflict">
                {{ formatCombo(pending.combo) }} is already used by
                {{ pending.conflicts.map((c) => `“${c.description}”`).join(', ') }}. Reassign it
                here and leave the other unbound?
                <button class="action warn" @click="confirmPending">Reassign</button>
                <button class="action" @click="pending = null">Cancel</button>
              </span>
            </div>
            <span class="combo">
              <span v-if="row.modified" class="dot" title="Changed from the default" />
              <kbd v-if="capturingId === row.binding.id" class="waiting">
                Press a key combination…
              </kbd>
              <kbd v-else-if="row.label">{{ row.label }}</kbd>
              <span v-else class="unbound">—</span>
            </span>
            <span class="row-actions">
              <button v-if="capturingId === row.binding.id" class="action" @click="stopCapture">
                Cancel
              </button>
              <button v-else class="action" @click="startCapture(row.binding.id)">Change</button>
              <button
                v-if="row.label"
                class="action"
                title="Leave this action without a key"
                @click="unbind(row.binding.id)"
              >
                Unbind
              </button>
              <button
                v-if="row.modified"
                class="action"
                :title="`Back to the default (${row.defaultLabel})`"
                @click="resetHotkey(row.binding.id)"
              >
                Reset
              </button>
            </span>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import {
  HOTKEY_GROUP_ORDER,
  HOTKEY_SCOPE_LABELS,
  type HotkeyBinding,
  type HotkeyCombo,
  type HotkeyGroup,
  type HotkeyId,
} from '@/types/hotkey'
import { hotkeyBindings } from '@/hotkeys/registry'
import {
  comboFor,
  comboFromEvent,
  conflictsFor,
  isModified,
  overriddenBy,
  refusalReason,
  resetAllHotkeys,
  resetHotkey,
  sameCombo,
  setCombo,
  unbind,
} from '@/hotkeys/config'
import { formatCombo, hotkeyLabel } from '@/hotkeys/format'
import { useHotkeysDialog } from '@/composables/useHotkeysDialog'
import { useConfirmStore } from '@/composables/useConfirmStore'

interface Row {
  binding: HotkeyBinding
  label: string
  defaultLabel: string
  modified: boolean
  notes: string[]
}

interface PendingAssignment {
  id: HotkeyId
  combo: HotkeyCombo
  conflicts: HotkeyBinding[]
}

const dialog = useHotkeysDialog()
const confirm = useConfirmStore()
const searchEl = ref<HTMLInputElement | null>(null)
const search = ref('')
const capturingId = ref<HotkeyId | null>(null)
const refusal = ref<string | null>(null)
const pending = ref<PendingAssignment | null>(null)

function rowOf(binding: HotkeyBinding): Row {
  return {
    binding,
    label: hotkeyLabel(binding.id),
    defaultLabel: formatCombo(binding.defaultCombo),
    modified: isModified(binding.id),
    notes: overriddenBy(binding.id).map(
      (other) => `Overrides “${other.description}” there (same key)`,
    ),
  }
}

const rows = computed(() => hotkeyBindings.map(rowOf))
const modifiedCount = computed(() => rows.value.filter((row) => row.modified).length)
const summary = computed(() =>
  modifiedCount.value === 0
    ? `${rows.value.length} shortcuts, all defaults`
    : `${rows.value.length} shortcuts, ${modifiedCount.value} changed`,
)

const sections = computed(() => {
  const needle = search.value.trim().toLowerCase()
  const matches = (row: Row): boolean =>
    needle === '' ||
    row.binding.description.toLowerCase().includes(needle) ||
    row.binding.group.toLowerCase().includes(needle) ||
    row.label.toLowerCase() === needle
  const byGroup = new Map<HotkeyGroup, Row[]>()
  for (const row of rows.value) {
    if (!matches(row)) continue
    const list = byGroup.get(row.binding.group) ?? []
    list.push(row)
    byGroup.set(row.binding.group, list)
  }
  return HOTKEY_GROUP_ORDER.filter((group) => byGroup.has(group)).map((group) => ({
    group,
    rows: byGroup.get(group)!,
  }))
})

function startCapture(id: HotkeyId): void {
  pending.value = null
  refusal.value = null
  capturingId.value = id
}

function stopCapture(): void {
  capturingId.value = null
  refusal.value = null
}

function onCapturedKey(id: HotkeyId, combo: HotkeyCombo): void {
  const reason = refusalReason(combo)
  if (reason) {
    refusal.value = reason
    return
  }
  stopCapture()
  const current = comboFor(id)
  if (current && sameCombo(current, combo)) return
  const conflicts = conflictsFor(id, combo)
  if (conflicts.length > 0) {
    pending.value = { id, combo, conflicts }
    return
  }
  setCombo(id, combo)
}

function confirmPending(): void {
  const assignment = pending.value
  if (!assignment) return
  for (const other of assignment.conflicts) unbind(other.id)
  setCombo(assignment.id, assignment.combo)
  pending.value = null
}

async function onResetAll(): Promise<void> {
  const ok = await confirm.ask({
    title: 'Reset all shortcuts?',
    message: `${modifiedCount.value} changed shortcut(s) go back to their defaults.`,
    confirmLabel: 'Reset all',
    cancelLabel: 'Keep mine',
  })
  if (!ok) return
  stopCapture()
  pending.value = null
  resetAllHotkeys()
}

// Window capture phase: the dialog sees keys before any other listener and
// stops the ones it handles, so a captured Esc or Enter does nothing else.
function onKeyDown(event: KeyboardEvent): void {
  if (confirm.state.open) return
  const id = capturingId.value
  if (id) {
    event.preventDefault()
    event.stopPropagation()
    const combo = comboFromEvent(event)
    if (combo) onCapturedKey(id, combo)
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (pending.value) pending.value = null
    else dialog.closeShortcuts()
  }
}

// A click anywhere but the capturing row ends capture.
function onPointerDown(event: PointerEvent): void {
  if (!capturingId.value) return
  const target = event.target
  if (!(target instanceof Element) || !target.closest('.row.capturing')) stopCapture()
}

function attach(): void {
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('pointerdown', onPointerDown, true)
}

function detach(): void {
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('pointerdown', onPointerDown, true)
}

watch(
  () => dialog.open.value,
  async (isOpen) => {
    if (isOpen) {
      attach()
      await nextTick()
      searchEl.value?.focus()
    } else {
      detach()
      stopCapture()
      pending.value = null
      search.value = ''
    }
  },
  { immediate: true },
)

onBeforeUnmount(detach)
</script>

<style scoped>
.hotkeys-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 29;
}
.hotkeys-card {
  width: min(900px, 94vw);
  height: min(88vh, 820px);
  display: flex;
  flex-direction: column;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
  font-size: 12px;
  overflow: hidden;
}
.hotkeys-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid #2c2c2c;
}
.hotkeys-head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.search {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 2px 8px;
  font: inherit;
  width: 200px;
}
.search:focus {
  outline: none;
  border-color: #4a4a4a;
}
.summary {
  flex: 1;
  color: #888;
  font-size: 11px;
}
.close {
  background: transparent;
  border: none;
  color: #ddd;
  cursor: pointer;
  display: flex;
  padding: 2px;
}
.hotkeys-body {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 12px 14px;
}
section h3 {
  margin: 0 0 6px 0;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #888;
}
.row {
  display: grid;
  grid-template-columns: 1fr 160px 210px;
  align-items: center;
  gap: 8px;
  padding: 5px 4px;
  border-bottom: 1px solid #232323;
}
.row.capturing {
  background: #202833;
}
.what {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.scope,
.note {
  color: #888;
  font-size: 10px;
}
.error {
  color: #ef6f6f;
  font-size: 11px;
}
.conflict {
  color: #e8c07a;
  font-size: 11px;
}
.conflict .action {
  margin-left: 6px;
}
.combo {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
kbd {
  font: inherit;
  font-size: 11px;
  border: 1px solid #555;
  border-radius: 4px;
  padding: 1px 6px;
  min-width: 18px;
  text-align: center;
}
kbd.waiting {
  border-color: #5b8bd6;
  color: #9cc0ff;
}
.unbound {
  color: #666;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #5b8bd6;
}
.row-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
.action {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 2px 8px;
  font: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.action:disabled {
  opacity: 0.5;
  cursor: default;
}
.action.warn {
  border-color: #6a5426;
  color: #e8c07a;
}
.empty {
  color: #888;
}
</style>
