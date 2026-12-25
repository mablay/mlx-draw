<!--
  EffectSlider.vue — the slider panel of one appearance button, rendered
  inside its sprite card below the buttons, across the card's full width.
  The open button is styled as this panel's tab (EffectButtons.vue), so it
  is clear which effect the slider belongs to.

  It shows the property's label, its live value, a reset button and a
  slider. The slider runs through the shared appearance draft session:
  pointer-down captures, `input` previews every target without history,
  pointer-up / `change` commits one command. Escape cancels a gesture in
  progress (restoring every target) and closes the panel; a pointer-down
  outside the panel and the row's appearance buttons closes it (a press on
  another button of the row switches the panel instead).
  (@doc docs/frontend/sprite-effects.md#sprites-panel)
-->
<template>
  <div
    ref="rootEl"
    class="effect-slider"
    role="group"
    :aria-label="control.label"
    v-bind="{ 'data-effect-slider': property }"
    @click.stop
    @dblclick.stop
  >
    <div class="head">
      <span class="label">{{ control.label }}</span>
      <span class="value">{{ control.format(value) }}</span>
      <button
        class="reset"
        :disabled="value === control.neutral"
        title="Reset to neutral"
        @click="onReset"
      >
        Reset
      </button>
    </div>
    <input
      ref="sliderEl"
      class="slider"
      type="range"
      :aria-label="control.label"
      :min="control.min"
      :max="control.max"
      :step="control.step"
      :value="value"
      @pointerdown="draft.begin(draftRef)"
      @input="draft.preview(draftRef, readSlider($event))"
      @change="draft.commit(draftRef, readSlider($event))"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SpriteId } from '@/types/canvas'
import {
  type AppearanceDraftRef,
  type AppearanceProperty,
  cancelAppearanceDraft,
  readAppearance,
  useAppearanceDraft,
} from '@/composables/useAppearanceDraft'
import { appearanceControl } from './effectControls'

const props = defineProps<{
  /** The row's appearance buttons: presses there switch, not close. */
  buttons: HTMLElement
  property: AppearanceProperty
  /** The row's sprite: the value shown is its own. */
  spriteId: SpriteId
  /** The sprites an edit applies to, in array order. */
  targetIds: readonly SpriteId[]
}>()

const emit = defineEmits<{ close: [] }>()

const draft = useAppearanceDraft()
const control = computed(() => appearanceControl(props.property))
const draftRef = computed<AppearanceDraftRef>(() => ({
  property: props.property,
  spriteIds: props.targetIds,
}))
const value = computed(
  () => readAppearance(props.spriteId, props.property) ?? control.value.neutral,
)

const rootEl = ref<HTMLElement | null>(null)
const sliderEl = ref<HTMLInputElement | null>(null)

function readSlider(event: Event): number {
  return Number((event.target as HTMLInputElement).value)
}

function onReset(): void {
  draft.commit(draftRef.value, control.value.neutral)
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopImmediatePropagation()
  cancelAppearanceDraft()
  emit('close')
}

function onPointerDownOutside(event: PointerEvent): void {
  const target = event.target as Node | null
  if (target && (rootEl.value?.contains(target) || props.buttons.contains(target))) return
  emit('close')
}

onMounted(() => {
  sliderEl.value?.focus({ preventScroll: true })
  rootEl.value?.scrollIntoView({ block: 'nearest' })
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('pointerdown', onPointerDownOutside, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('pointerdown', onPointerDownOutside, true)
})
</script>

<style scoped>
.effect-slider {
  flex: 0 0 100%;
  box-sizing: border-box;
  margin-top: 4px;
  padding: 6px 8px 4px;
  background: var(--effect-tab-bg);
  border-radius: 4px;
  color: #ddd;
  font-size: 12px;
  cursor: default;
}
.head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}
.label {
  font-weight: 600;
}
.value {
  flex: 1;
  color: #aaa;
  font-variant-numeric: tabular-nums;
}
.reset {
  background: transparent;
  border: 1px solid #3a3a3a;
  border-radius: 4px;
  color: #ccc;
  cursor: pointer;
  font-size: 10px;
  padding: 2px 5px;
}
.reset:disabled {
  opacity: 0.4;
  cursor: default;
}
.slider {
  display: block;
  width: 100%;
  margin: 0;
  accent-color: #2f5cff;
}
</style>
