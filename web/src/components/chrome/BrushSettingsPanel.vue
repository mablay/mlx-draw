<!--
  BrushSettingsPanel.vue — tool-driven panel, mounted iff the active tool
  is 'brush'.

  Sliders bind directly to the persisted BrushSettings from useUiPrefs so
  changes survive reload; all paint modes share them. The mode row —
  Paint / Erase / Mask, with their configured hotkeys as hints — writes
  lastBrushMode; while in Mask a Reveal / Hide sub-choice picks the mask
  direction. The color input picks the paint color and is dimmed outside
  Paint (no other mode uses it). The mode hotkeys live in the central
  hotkey registry (src/hotkeys/registry.ts), not here.
-->
<template>
  <aside v-if="visible" class="brush-settings-panel">
    <header>
      <h2>Brush</h2>
    </header>
    <div class="row">
      <label>Size</label>
      <input
        type="range"
        min="0.02"
        max="1"
        step="0.01"
        :value="settings.sizeRatio"
        @input="onSize($event)"
      />
      <span class="value">{{ settings.sizeRatio.toFixed(2) }}</span>
    </div>
    <div class="row">
      <label>Hardness</label>
      <input
        type="range"
        min="0"
        max="1"
        step="0.01"
        :value="settings.hardness"
        @input="onHardness($event)"
      />
      <span class="value">{{ settings.hardness.toFixed(2) }}</span>
    </div>
    <div class="row">
      <label>Opacity</label>
      <input
        type="range"
        min="0"
        max="1"
        step="0.01"
        :value="settings.opacity"
        @input="onOpacity($event)"
      />
      <span class="value">{{ settings.opacity.toFixed(2) }}</span>
    </div>
    <div class="row" :class="{ dimmed: mode !== 'paint' }">
      <label>Color</label>
      <input type="color" :value="color" @input="onColor($event)" />
      <span class="value">{{ color }}</span>
    </div>
    <div class="mode-group">
      <span class="meta-label">Mode</span>
      <div class="segmented" role="radiogroup" aria-label="Brush mode">
        <button
          v-for="option in MODE_OPTIONS"
          :key="option.id"
          type="button"
          role="radio"
          :aria-checked="activeOption === option.id"
          :class="{ active: activeOption === option.id }"
          :title="option.title"
          @click="onMode(option.id)"
        >
          {{ option.label }} <HotkeyHint :id="option.hotkey" />
        </button>
      </div>
      <div v-if="maskMode" class="segmented sub" role="radiogroup" aria-label="Mask direction">
        <button
          type="button"
          role="radio"
          :aria-checked="mode === 'mask-reveal'"
          :class="{ active: mode === 'mask-reveal' }"
          title="Reveal the sprite content through the mask"
          @click="mode = 'mask-reveal'"
        >
          Reveal
        </button>
        <button
          type="button"
          role="radio"
          :aria-checked="mode === 'mask-hide'"
          :class="{ active: mode === 'mask-hide' }"
          title="Hide the sprite content through the mask (content stays stored)"
          @click="mode = 'mask-hide'"
        >
          Hide
        </button>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useToolDrivenPanel } from '@/composables/usePanelVisibility'
import { isMaskMode } from '@/types/brush'
import type { HotkeyId } from '@/types/hotkey'
import HotkeyHint from './HotkeyHint.vue'

type ModeOption = 'paint' | 'erase' | 'mask'
const MODE_OPTIONS: readonly {
  id: ModeOption
  label: string
  hotkey: HotkeyId
  title: string
}[] = [
  { id: 'paint', label: 'Paint', hotkey: 'brush-paint', title: 'Paint the sprite content' },
  {
    id: 'erase',
    label: 'Erase',
    hotkey: 'brush-erase',
    title: 'Erase the sprite content (removes pixels; the mask is untouched)',
  },
  {
    id: 'mask',
    label: 'Mask',
    hotkey: 'brush-mask',
    title: 'Paint the alpha mask (reveal or hide)',
  },
]

const session = useSessionState()
const prefs = useUiPrefs()

const { visible } = useToolDrivenPanel(session.activeTool, ['brush'])
const settings = prefs.lastBrushSettings
const mode = prefs.lastBrushMode
const color = prefs.lastBrushColor

function onSize(event: Event): void {
  settings.value = {
    ...settings.value,
    sizeRatio: Number((event.target as HTMLInputElement).value),
  }
}
function onHardness(event: Event): void {
  settings.value = {
    ...settings.value,
    hardness: Number((event.target as HTMLInputElement).value),
  }
}
function onOpacity(event: Event): void {
  settings.value = { ...settings.value, opacity: Number((event.target as HTMLInputElement).value) }
}
function onColor(event: Event): void {
  color.value = (event.target as HTMLInputElement).value
}
const maskMode = computed(() => isMaskMode(mode.value))
const activeOption = computed<ModeOption>(() =>
  maskMode.value ? 'mask' : (mode.value as ModeOption),
)

function onMode(next: ModeOption): void {
  if (next !== 'mask') mode.value = next
  else if (!maskMode.value) mode.value = 'mask-reveal'
}
</script>

<style scoped>
.brush-settings-panel {
  position: fixed;
  top: 76px;
  left: 82px;
  width: 240px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 10;
  color: #ddd;
  font-size: 12px;
}
header h2 {
  margin: 0 0 4px 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.row {
  display: grid;
  grid-template-columns: 60px 1fr 36px;
  align-items: center;
  gap: 8px;
}
.row label {
  color: #bbb;
}
.row input[type='range'] {
  width: 100%;
}
.row input[type='color'] {
  width: 100%;
  height: 24px;
  padding: 0;
  background: transparent;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
}
.value {
  font-variant-numeric: tabular-nums;
  color: #ccc;
  text-align: right;
}
.mode-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px solid #2c2c2c;
}
.mode-group > .meta-label {
  margin-bottom: 2px;
}
.row.dimmed {
  opacity: 0.4;
}
.segmented {
  display: flex;
  gap: 2px;
  padding: 2px;
  background: #151515;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
}
.segmented button {
  flex: 1;
  padding: 4px 6px;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: #bbb;
  font-size: 12px;
  cursor: pointer;
}
.segmented button:hover {
  color: #eee;
}
.segmented button.active {
  background: #3a3a3a;
  color: #fff;
}
.segmented kbd {
  margin-left: 2px;
  font-family: inherit;
  font-size: 10px;
  color: #888;
}
</style>
