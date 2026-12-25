<!--
  MagicMaskPanel.vue — Magic Mask session action bar, anchored bottom-center
  in the generation panel's slot (screen-space chrome; it hides while the
  session runs). Visible only while a session state is live (framing /
  aiming / refining / removing) and gone the moment the session ends — no
  toggle, no pinning, no disclosure.

  One band: the state's pointer-grammar hint on the left, the session's
  actions on the right. Every button carries its keycap so the bar teaches
  the keyboard instead of replacing it. Copy applies straight from
  refining; Remove (Enter — the default action — or `r`, so its button
  wears the accent) and Isolate (`i`) open the grow step: the hint gives way
  to Grow and Fade sliders while the overlay tints the change mask live,
  Apply runs the fill and Back returns to refining. While the fill runs the
  hint reads "Removing…" and the buttons disable; a band cut off at the
  frame says so. Remove and Isolate disable with a reason until the LaMa
  model is downloaded. Keycaps show the user's configured combos. The
  sliders answer the grow-step bindings themselves, because hotkeys skip a
  focused input. The refining buttons disable while a prediction is in
  flight because they would apply a mask about to change, with the hint
  line reporting the work. Cancel mirrors Esc — the one escape hatch with
  no on-canvas affordance.
-->
<template>
  <aside
    v-if="visible"
    class="magic-mask-panel"
    :class="{
      'session-panel-waiting': mm.state.value === 'framing' || mm.state.value === 'aiming',
    }"
  >
    <div v-if="removing" class="grow-step">
      <div class="sliders">
        <label
          class="band"
          title="Full-strength strip replaced around the object, in percent of its longer side"
        >
          Grow
          <input
            type="range"
            min="0"
            :max="MAGIC_MASK_REMOVAL_MAX_PERCENT"
            step="1"
            :value="mm.removalGrow.value"
            :disabled="mm.removalBusy.value"
            @input="mm.setRemovalGrow(Number(($event.target as HTMLInputElement).value))"
            @keydown="onSliderKeydown"
          />
          <b>{{ mm.removalGrow.value }} %</b>
        </label>
        <label
          class="band"
          title="How far the fill fades into the picture past the grow, in percent of the object's longer side"
        >
          Fade
          <input
            type="range"
            min="0"
            :max="MAGIC_MASK_REMOVAL_MAX_PERCENT"
            step="1"
            :value="mm.removalFade.value"
            :disabled="mm.removalBusy.value"
            @input="mm.setRemovalFade(Number(($event.target as HTMLInputElement).value))"
            @keydown="onSliderKeydown"
          />
          <b>{{ mm.removalFade.value }} %</b>
        </label>
      </div>
      <span v-if="hint" class="hint">{{ hint }}</span>
    </div>
    <span v-else class="hint">{{ hint }}</span>
    <div v-if="mm.state.value !== 'framing'" class="actions">
      <button
        v-if="refining"
        type="button"
        class="accent"
        :disabled="removeDisabled"
        :title="removeTitle"
        @click="mm.beginRemoval('remove')"
      >
        Remove <HotkeyHint :id="['magic-mask-remove', 'magic-mask-apply-default']" />
      </button>
      <button
        v-if="refining"
        type="button"
        :disabled="removeDisabled"
        :title="isolateTitle"
        @click="mm.beginRemoval('isolate')"
      >
        Isolate <HotkeyHint id="magic-mask-isolate" />
      </button>
      <button
        v-if="removing"
        type="button"
        class="accent"
        :disabled="mm.removalBusy.value"
        :title="applyTitle"
        @click="mm.applyRemoval()"
      >
        Apply <HotkeyHint id="magic-mask-apply-default" />
      </button>
      <button
        v-if="removing"
        type="button"
        class="ghost"
        title="Back to refining the selection"
        @click="mm.backToRefining()"
      >
        Back <HotkeyHint id="magic-mask-removing-back" />
      </button>
      <button
        v-if="refining"
        type="button"
        :disabled="applyDisabled"
        :title="copyTitle"
        @click="mm.applyCopy()"
      >
        Copy <HotkeyHint id="magic-mask-copy" />
      </button>
      <button
        v-if="!removing"
        type="button"
        class="ghost"
        title="Cancel the session (nothing was touched)"
        @click="mm.cancel()"
      >
        Cancel <HotkeyHint id="magic-mask-cancel" />
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { MAGIC_MASK_REMOVAL_MAX_PERCENT, useMagicMask } from '@/composables/useMagicMask'
import { matchesHotkey } from '@/hotkeys/config'
import { hotkeyLabel } from '@/hotkeys/format'
import type { HotkeyId } from '@/types/hotkey'
import HotkeyHint from './HotkeyHint.vue'

const mm = useMagicMask()

// A focused slider is an editable target the dispatcher skips, so it
// answers the grow-step bindings itself — with the user's combos.
function onSliderKeydown(event: KeyboardEvent): void {
  if (matchesHotkey(event, 'magic-mask-apply-default')) {
    event.preventDefault()
    void mm.applyRemoval()
  } else if (matchesHotkey(event, 'magic-mask-remove')) {
    event.preventDefault()
    void mm.removalKey('remove')
  } else if (matchesHotkey(event, 'magic-mask-isolate')) {
    event.preventDefault()
    void mm.removalKey('isolate')
  } else if (matchesHotkey(event, 'magic-mask-removing-back')) {
    event.preventDefault()
    mm.backToRefining()
  }
}

const visible = computed(() => mm.state.value !== 'idle')
const refining = computed(() => mm.state.value === 'refining')
const removing = computed(() => mm.state.value === 'removing')
const applyDisabled = computed(() => mm.requestInFlight.value || mm.points.value.length < 1)
const lamaReady = computed(() => mm.lamaStatus.value === 'ready')
const removeDisabled = computed(() => applyDisabled.value || !lamaReady.value)

/** Why Remove and Isolate are unavailable, or null when they are. */
const lamaReason = computed(() => {
  if (lamaReady.value) return null
  if (mm.lamaStatus.value === 'downloading') return 'LaMa model is downloading'
  return 'LaMa model is not available (see Models)'
})

const removeTitle = computed(
  () =>
    lamaReason.value ??
    "Remove the object: fill the selection with the picture's own continuation, in a patch sprite",
)
const isolateTitle = computed(
  () =>
    lamaReason.value ??
    'Isolate the object: lift it onto its own sprite and fill the picture behind it',
)
const applyTitle = computed(() =>
  mm.removalAction.value === 'isolate'
    ? 'Lift the object onto its own sprite and fill the picture behind it'
    : "Fill the selection with the picture's own continuation",
)

const copyTitle = computed(() =>
  mm.adoptedSpriteId.value
    ? 'Copy the masked picture into one new sprite above the framed sprite'
    : 'Copy the masked picture into one new sprite on top',
)

// The state's pointer grammar, one line: framing teaches the drag, aiming
// the click/alt-click polarity, refining the one undiscoverable key
// (⌫), plus ⇥ for the selection size when one point offers
// several candidates — the live mask on the canvas explains the rest. An in-flight
// prediction replaces the hint because its answer supersedes it. The grow
// step reports a running fill, or a band cut off at the frame.
/** "<combo> " for an inline hint, or '' when the binding is unbound. */
function keyPrefix(id: HotkeyId): string {
  const label = hotkeyLabel(id)
  return label ? `${label} ` : ''
}

const hint = computed(() => {
  switch (mm.state.value) {
    case 'framing':
      return 'Click a sprite to work inside it, or drag a rect to frame an entity'
    case 'aiming':
      return 'Click an object to select it · alt-click excludes'
    case 'refining': {
      if (mm.requestInFlight.value) return 'Selecting…'
      const remove = keyPrefix('magic-mask-remove-point')
      const removeHint = remove ? `${remove}removes the last point` : ''
      const cycle = keyPrefix('magic-mask-cycle-candidate')
      if (cycle && mm.points.value.length === 1 && mm.candidateCount.value > 1) {
        const size = `${cycle}selection size ${mm.candidateIndex.value + 1} / ${mm.candidateCount.value}`
        return removeHint ? `${size} · ${removeHint}` : size
      }
      return removeHint
    }
    case 'removing':
      if (mm.removalBusy.value) return 'Removing…'
      if (mm.removalPreview.value?.clipped) {
        return 'Band reaches the frame edge: drag a larger frame for more room'
      }
      return ''
    default:
      return ''
  }
})
</script>

<style scoped>
/* Same chrome tokens as the generation band (bottom-center, dark, one
   radius/border set, #2f5cff accent) — the two panels swap in the same
   slot, so the band height and language must not jump. */
.magic-mask-panel {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  width: min(560px, calc(100vw - 24px));
  display: flex;
  align-items: center;
  justify-content: space-between;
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
.hint {
  color: #999;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grow-step {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}
.sliders {
  display: flex;
  gap: 12px;
  min-width: 0;
}
.band {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  color: #bbb;
}
.band input[type='range'] {
  flex: 1;
  min-width: 60px;
  accent-color: #2f5cff;
}
.band b {
  font-weight: 600;
  color: #ddd;
  min-width: 3.2em;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.actions button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: #ddd;
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}
.actions button:focus-visible {
  outline: none;
  border-color: #2f5cff;
  box-shadow: 0 0 0 1px #2f5cff;
}
.actions button.accent {
  border-color: #2f5cff;
  background: #2f5cff;
  color: white;
}
.actions button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.actions button.accent:disabled {
  cursor: progress;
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
</style>
