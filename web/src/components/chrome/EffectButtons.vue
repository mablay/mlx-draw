<!--
  EffectButtons.vue — a sprite row's appearance buttons: opacity, then each
  non-destructive effect (exposure, contrast, saturation, hue, blur).

  A button's icon is highlighted while its value differs from neutral
  (`aria-pressed` follows the same state). The button whose slider is open
  is drawn as a tab joined to the slider panel below it in the card
  (EffectSlider.vue). A click asks the panel to toggle that property's
  slider (the panel owns the single open slider); a
  double-click resets the property to neutral as one undoable command over
  the row's targets — the whole selection when the row is selected, else
  the row's sprite. (@doc docs/frontend/sprite-effects.md#sprites-panel)
-->
<template>
  <div ref="rootEl" class="effects" role="group" aria-label="Sprite appearance">
    <button
      v-for="control in APPEARANCE_CONTROLS"
      :key="control.property"
      class="effect"
      :class="{ active: !isNeutralValue(control), open: openProperty === control.property }"
      :aria-pressed="!isNeutralValue(control)"
      :aria-expanded="openProperty === control.property"
      :aria-label="`${control.label}: ${control.format(valueOf(control))}`"
      :title="`${control.label}: ${control.format(valueOf(control))} (double-click to reset)`"
      v-bind="{ 'data-effect': control.property }"
      @click.stop="onClick(control.property)"
      @dblclick.stop="onReset(control)"
    >
      <AppIcon :name="control.icon" :size="16" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import type { CanvasSprite, SpriteId } from '@/types/canvas'
import { type AppearanceProperty, useAppearanceDraft } from '@/composables/useAppearanceDraft'
import { APPEARANCE_CONTROLS, type AppearanceControl } from './effectControls'

const props = defineProps<{
  sprite: CanvasSprite
  /** The sprites an edit on this row applies to, in array order. */
  targetIds: readonly SpriteId[]
  /** The property whose slider is open for this row, if any. */
  openProperty: AppearanceProperty | null
}>()

const emit = defineEmits<{
  toggle: [property: AppearanceProperty, buttons: HTMLElement]
}>()

const draft = useAppearanceDraft()
const rootEl = ref<HTMLElement | null>(null)

function valueOf(control: AppearanceControl): number {
  return control.property === 'opacity'
    ? props.sprite.opacity
    : props.sprite.effects[control.property]
}

function isNeutralValue(control: AppearanceControl): boolean {
  return valueOf(control) === control.neutral
}

function onClick(property: AppearanceProperty): void {
  if (rootEl.value) emit('toggle', property, rootEl.value)
}

function onReset(control: AppearanceControl): void {
  draft.commit({ property: control.property, spriteIds: props.targetIds }, control.neutral)
}
</script>

<style scoped>
.effects {
  display: flex;
  align-items: center;
  gap: 1px;
}
.effect {
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  color: #777;
  cursor: pointer;
  display: flex;
  align-items: center;
  padding: 1px;
}
.effect:hover {
  color: #fff;
}
.effect.active {
  color: #8fa8ff;
}
/* The open button is the slider panel's tab: same fill, square bottom,
   reaching down past the row to overlap the panel's top edge by 1px. */
.effect.open {
  background: var(--effect-tab-bg);
  border-radius: 4px 4px 0 0;
  color: #fff;
  padding-bottom: 6px;
  margin-bottom: -5px;
}
.effect.open.active {
  color: #8fa8ff;
}
</style>
