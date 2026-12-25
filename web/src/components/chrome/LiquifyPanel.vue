<!--
  LiquifyPanel.vue — Liquify session panel (@doc docs/liquify.md), anchored
  bottom-center in the generation panel's slot (the generation panel hides
  while a session is live). Visible only while a session is live.

  While framing it only says what to do. While editing it shows the brush
  modes with their keys, the Size and Force sliders (persisted), the stroke
  count with stroke Undo / Redo, and Reset / Apply / Cancel with their
  keycaps. Apply dispatches the same `liquify` action the agent bridge does.
-->
<template>
  <aside
    v-if="visible"
    class="liquify-panel"
    :class="{ 'session-panel-waiting': liquify.state.value === 'framing' }"
  >
    <p v-if="liquify.state.value === 'framing'" class="hint-line">
      Drag a rect to liquify the picture inside it, or select one sprite first
      <HotkeyHint id="liquify-cancel" /> leaves
    </p>
    <template v-else>
      <div class="modes" role="group" aria-label="Brush mode">
        <button
          v-for="mode in MODES"
          :key="mode.id"
          type="button"
          :class="{ on: prefs.liquifyMode.value === mode.id }"
          :title="mode.title"
          :disabled="busy"
          @click="liquify.setMode(mode.id)"
        >
          {{ mode.label }} <HotkeyHint :id="mode.hotkey" />
        </button>
      </div>
      <div class="controls">
        <label title="Brush size, relative to the target's shorter side">
          Size
          <input
            type="range"
            :min="Math.log(LIQUIFY_SIZE_MIN)"
            :max="Math.log(LIQUIFY_SIZE_MAX)"
            step="0.01"
            :value="Math.log(prefs.liquifySizeRatio.value)"
            :disabled="busy"
            @input="
              prefs.liquifySizeRatio.value = Math.exp(
                Number(($event.target as HTMLInputElement).value),
              )
            "
          />
        </label>
        <label title="How strongly each stamp acts at the brush centre">
          Force
          <input
            type="range"
            min="0.05"
            max="1"
            step="0.01"
            :value="prefs.liquifyForce.value"
            :disabled="busy"
            @input="prefs.liquifyForce.value = Number(($event.target as HTMLInputElement).value)"
          />
        </label>
        <span class="count">{{ strokeLabel }}</span>
        <button
          type="button"
          :disabled="!liquify.canUndoStroke.value"
          title="Undo the last stroke"
          @click="liquify.undoStroke()"
        >
          Undo <HotkeyHint id="liquify-undo" />
        </button>
        <button
          type="button"
          :disabled="!liquify.canRedoStroke.value"
          title="Redo the next stroke"
          @click="liquify.redoStroke()"
        >
          Redo <HotkeyHint id="liquify-redo" />
        </button>
      </div>
    </template>
    <div v-if="liquify.state.value !== 'framing'" class="actions">
      <span v-if="liquify.state.value === 'editing'" class="hint">
        drag liquifies · ⌥ reverses · <HotkeyHint id="liquify-size-smaller" /><HotkeyHint
          id="liquify-size-larger"
        />
        size
      </span>
      <button
        type="button"
        :disabled="busy || liquify.cursor.value === 0"
        title="Back to the original picture (redo brings the strokes back)"
        @click="liquify.reset()"
      >
        Reset <HotkeyHint id="liquify-reset" />
      </button>
      <button
        type="button"
        class="accent"
        :disabled="busy || liquify.cursor.value === 0"
        title="Write the warp into the picture"
        @click="apply"
      >
        Apply <HotkeyHint id="liquify-apply" />
      </button>
      <button
        type="button"
        class="ghost"
        title="Cancel the session (nothing was touched)"
        @click="liquify.cancel()"
      >
        Cancel <HotkeyHint id="liquify-cancel" />
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { dispatchAction } from '@/application/actions'
import { LIQUIFY_SIZE_MAX, LIQUIFY_SIZE_MIN, useLiquify } from '@/composables/useLiquify'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { LiquifyMode } from '@/types/liquify'
import type { HotkeyId } from '@/types/hotkey'
import HotkeyHint from './HotkeyHint.vue'

const liquify = useLiquify()
const prefs = useUiPrefs()

const MODES: { id: LiquifyMode; label: string; hotkey: HotkeyId; title: string }[] = [
  { id: 'warp', label: 'Warp', hotkey: 'liquify-mode-warp', title: 'Push pixels along the drag' },
  {
    id: 'bloat',
    label: 'Bloat',
    hotkey: 'liquify-mode-bloat',
    title: 'Push away from the centre (⌥ pucker)',
  },
  {
    id: 'pucker',
    label: 'Pucker',
    hotkey: 'liquify-mode-pucker',
    title: 'Pull toward the centre (⌥ bloat)',
  },
  {
    id: 'twirl',
    label: 'Twirl',
    hotkey: 'liquify-mode-twirl',
    title: 'Rotate clockwise (⌥ counter-clockwise)',
  },
  {
    id: 'smooth',
    label: 'Smooth',
    hotkey: 'liquify-mode-smooth',
    title: 'Relax jagged distortion',
  },
  {
    id: 'restore',
    label: 'Restore',
    hotkey: 'liquify-mode-restore',
    title: 'Pull back toward the original',
  },
]

const visible = computed(() => liquify.state.value !== 'idle')
const busy = computed(() => liquify.state.value === 'applying')
const strokeLabel = computed(() => {
  const n = liquify.cursor.value
  return n === 1 ? '1 stroke' : `${n} strokes`
})

function apply(): void {
  const action = liquify.currentAction()
  if (action && action.strokes.length > 0) void dispatchAction(action)
}
</script>

<style scoped>
.liquify-panel {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  width: min(680px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 10;
  color: #ddd;
  font-size: 12px;
}
.hint-line {
  margin: 0;
  color: #bbb;
}
.modes {
  display: flex;
  flex-wrap: wrap;
}
.modes button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-left: none;
  color: #bbb;
  padding: 4px 10px;
  font: inherit;
  cursor: pointer;
}
.modes button:first-child {
  border-left: 1px solid #2c2c2c;
  border-radius: 6px 0 0 6px;
}
.modes button:last-child {
  border-radius: 0 6px 6px 0;
}
.modes button.on {
  background: #2f5cff;
  border-color: #2f5cff;
  color: white;
}
.controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
.controls label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #bbb;
}
.controls input[type='range'] {
  width: 110px;
}
.count {
  margin-left: auto;
  color: #999;
  font-variant-numeric: tabular-nums;
}
.actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.hint {
  margin-right: auto;
  color: #888;
}
.actions button,
.controls button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: #ddd;
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}
.actions button:focus-visible,
.controls button:focus-visible,
.modes button:focus-visible {
  outline: none;
  border-color: #2f5cff;
  box-shadow: 0 0 0 1px #2f5cff;
}
.actions button:disabled,
.controls button:disabled {
  opacity: 0.5;
  cursor: default;
}
.actions button.accent {
  border-color: #2f5cff;
  background: #2f5cff;
  color: white;
}
.actions button.ghost {
  background: transparent;
  color: #bbb;
}
kbd {
  margin-left: 6px;
  font: inherit;
  font-size: 10px;
  opacity: 0.75;
  border: 1px solid currentColor;
  border-radius: 4px;
  padding: 0 4px;
}
.hint kbd {
  margin-left: 2px;
}
</style>
