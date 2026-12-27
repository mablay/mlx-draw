<!--
  Turn3dPanel.vue — 3D Turn session panel, anchored bottom-center in the
  generation panel's slot (screen-space chrome; the generation panel hides
  while a session is live). Visible only while a session state is live
  (inferring / turning / applying) and gone the moment the session ends.

  While the geometry is being estimated the panel shows the progress and the
  Esc hint. Once the mesh turns it shows the yaw / pitch / roll readout, the
  perspective slider (the camera's focal length — the object is dollied so
  the pivot keeps its size, only the strength of the perspective changes),
  the depth slider, the stretch / holes switch (persisted), the highlight
  toggle for the stretched cells, and Reset / Apply / Cancel with their
  keycaps. Apply dispatches the same `turn-sprite-3d` action the agent
  bridge does.
-->
<template>
  <aside
    v-if="visible"
    class="turn-panel"
    :class="{ 'session-panel-waiting': turn.state.value === 'awaiting' }"
  >
    <p v-if="turn.state.value === 'awaiting'" class="hint-line">
      Click a visible sprite to turn it in 3D <HotkeyHint id="turn-3d-cancel" /> leaves
    </p>
    <p v-else-if="turn.state.value === 'inferring'" class="progress">
      <span class="spinner" aria-hidden="true" />
      Estimating depth… the first run loads the model <HotkeyHint id="turn-3d-cancel" /> cancels
    </p>
    <template v-else>
      <div class="readout" title="Rotation about the pivot, degrees">
        <span
          >yaw <b>{{ format(turn.angles.value.yaw) }}°</b></span
        >
        <span
          >pitch <b>{{ format(turn.angles.value.pitch) }}°</b></span
        >
        <span
          >roll <b>{{ format(turn.angles.value.roll) }}°</b></span
        >
      </div>
      <div class="controls">
        <label title="Focal length: lower is stronger perspective, higher is flatter">
          Perspective
          <input
            type="range"
            :min="Math.log(FOCAL_SCALE_MIN)"
            :max="Math.log(FOCAL_SCALE_MAX)"
            step="0.01"
            :value="Math.log(turn.pose.value?.focalScale ?? 1)"
            :disabled="busy"
            @input="turn.setFocalScale(Math.exp(Number(($event.target as HTMLInputElement).value)))"
          />
        </label>
        <label title="Move the object toward or away from the camera">
          Depth
          <input
            type="range"
            :min="DEPTH_OFFSET_MIN"
            :max="DEPTH_OFFSET_MAX"
            step="0.01"
            :value="turn.pose.value?.dz ?? 0"
            :disabled="busy"
            @input="turn.setDepthOffset(Number(($event.target as HTMLInputElement).value))"
          />
        </label>
        <div class="switch" role="group" aria-label="Depth jumps">
          <button
            type="button"
            :class="{ on: prefs.turnCutMode.value === 'stretch' }"
            title="Bridge depth jumps with a stretched sheet"
            @click="setMode('stretch')"
          >
            Stretch
          </button>
          <button
            type="button"
            :class="{ on: prefs.turnCutMode.value === 'holes' }"
            title="Leave depth jumps open as holes"
            @click="setMode('holes')"
          >
            Holes
          </button>
        </div>
        <label class="check" title="Tint the stretched cells: the areas that will need repair">
          <input v-model="turn.highlight.value" type="checkbox" @change="turn.requestRender()" />
          Tint stretch
        </label>
      </div>
    </template>
    <div v-if="turn.state.value !== 'awaiting'" class="actions">
      <span v-if="turn.state.value === 'turning'" class="hint">
        drag orbits · click sets pivot · ⇧ rolls · ⌥ moves
      </span>
      <button
        v-if="turn.state.value !== 'inferring'"
        type="button"
        :disabled="busy"
        title="Back to the identity pose"
        @click="turn.reset()"
      >
        Reset <HotkeyHint id="turn-3d-reset" />
      </button>
      <button
        v-if="turn.state.value !== 'inferring'"
        type="button"
        class="accent"
        :disabled="busy"
        title="Render the turned object into a new sprite"
        @click="apply"
      >
        Apply <HotkeyHint id="turn-3d-apply" />
      </button>
      <button
        type="button"
        class="ghost"
        title="Cancel the session (nothing was touched)"
        @click="turn.cancel()"
      >
        Cancel <HotkeyHint id="turn-3d-cancel" />
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { dispatchAction } from '@/application/actions'
import HotkeyHint from './HotkeyHint.vue'
import {
  DEPTH_OFFSET_MAX,
  DEPTH_OFFSET_MIN,
  FOCAL_SCALE_MAX,
  FOCAL_SCALE_MIN,
  useTurn3d,
} from '@/composables/useTurn3d'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { TurnCutMode } from '@/canvas/turn-mesh'

const turn = useTurn3d()
const prefs = useUiPrefs()

const visible = computed(() => turn.state.value !== 'idle')
const busy = computed(() => turn.state.value === 'applying')

function format(degrees: number): string {
  return degrees.toFixed(1)
}

function setMode(mode: TurnCutMode): void {
  prefs.turnCutMode.value = mode
  turn.requestRender()
}

function apply(): void {
  const action = turn.currentAction()
  if (action) void dispatchAction(action)
}
</script>

<style scoped>
.turn-panel {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  width: min(640px, calc(100vw - 24px));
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
.progress {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  color: #bbb;
}
.spinner {
  width: 12px;
  height: 12px;
  border: 2px solid #444;
  border-top-color: #2f5cff;
  border-radius: 50%;
  animation: turn-spin 0.8s linear infinite;
}
@keyframes turn-spin {
  to {
    transform: rotate(360deg);
  }
}
.readout {
  display: flex;
  gap: 14px;
  color: #999;
  font-variant-numeric: tabular-nums;
}
.readout b {
  color: #ddd;
  font-weight: 500;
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
.switch {
  display: flex;
}
.switch button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  color: #bbb;
  padding: 4px 10px;
  font: inherit;
  cursor: pointer;
}
.switch button:first-child {
  border-radius: 6px 0 0 6px;
}
.switch button:last-child {
  border-radius: 0 6px 6px 0;
  border-left: none;
}
.switch button.on {
  background: #2f5cff;
  border-color: #2f5cff;
  color: white;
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
.actions button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: #ddd;
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}
.actions button:focus-visible,
.switch button:focus-visible {
  outline: none;
  border-color: #2f5cff;
  box-shadow: 0 0 0 1px #2f5cff;
}
.actions button:disabled {
  opacity: 0.6;
  cursor: progress;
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
</style>
