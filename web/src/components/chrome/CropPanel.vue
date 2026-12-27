<!--
  CropPanel.vue — the Crop tool's panel (@doc docs/frontend/crop.md#the-panel),
  anchored bottom-center in the generation panel's slot and shown while the
  tool is active. It asks for a sprite while there is none to crop, else
  shows the size that is kept, the finer raster a small crop is stored in,
  and Reset / Apply / Cancel with their keycaps. Apply dispatches the same
  `sprite-crop` action the hotkey and the agent bridge do.
-->
<template>
  <aside
    v-if="crop.active.value"
    class="crop-panel"
    :class="{ 'session-panel-waiting': crop.picking.value }"
  >
    <p v-if="crop.textSelected.value" class="hint-line">
      Rasterize this text box before cropping it <HotkeyHint id="crop-cancel" /> leaves
    </p>
    <p v-else-if="crop.picking.value" class="hint-line">
      Click a visible sprite to crop it <HotkeyHint id="crop-cancel" /> leaves
    </p>
    <div v-else class="actions">
      <span class="readout">
        <b>{{ size }}</b
        ><template v-if="stored">, {{ stored }}</template>
        <template v-else-if="!crop.plan.value"> — drag an edge or corner inward</template>
      </span>
      <button
        type="button"
        :disabled="!crop.plan.value"
        title="Back to the whole sprite"
        @click="crop.reset()"
      >
        Reset <HotkeyHint id="crop-reset" />
      </button>
      <button
        type="button"
        class="accent"
        :disabled="!crop.plan.value"
        title="Cut away everything outside the frame"
        @click="apply"
      >
        Apply <HotkeyHint id="crop-apply" />
      </button>
      <button
        type="button"
        class="ghost"
        title="Leave without cropping (nothing was touched)"
        @click="crop.cancel()"
      >
        Cancel <HotkeyHint id="crop-cancel" />
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { dispatchAction } from '@/application/actions'
import { extendedSize } from '@/canvas/changeMask'
import { useCrop } from '@/composables/useCrop'
import HotkeyHint from './HotkeyHint.vue'

const crop = useCrop()

const size = computed(() => {
  if (!crop.sprite.value) return ''
  const { width, height } = extendedSize(crop.sprite.value, crop.extension.value)
  return `${width} × ${height}`
})

/** The finer raster the crop is stored in; empty when its pixels stay as they are. */
const stored = computed(() => {
  const plan = crop.plan.value
  if (!plan) return ''
  const { kept, raster } = plan
  if (kept.width === raster.width && kept.height === raster.height) return ''
  return `stored at ${raster.width} × ${raster.height}`
})

function apply(): void {
  const action = crop.currentAction()
  if (action) void dispatchAction(action)
}
</script>

<style scoped>
.crop-panel {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  width: min(640px, calc(100vw - 24px));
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
.actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.readout {
  margin-right: auto;
  color: #999;
  font-variant-numeric: tabular-nums;
}
.readout b {
  color: #ddd;
  font-weight: 500;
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
.actions button:disabled {
  opacity: 0.6;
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
</style>
