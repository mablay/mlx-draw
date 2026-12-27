// components/chrome/effectControls.ts
//
// Presentation metadata for the Sprites Panel's appearance buttons: one
// entry per slider-editable property (the sprite's opacity, then each
// effect in pipeline order) with its icon, label, slider range and step,
// neutral value, and value formatting. Ranges and neutral values come from
// the effects module, so the slider can never leave what the store accepts.
// (@doc docs/frontend/sprite-effects.md#sprites-panel)

import type { IconName } from '@/components/icons/iconRegistry'
import type { AppearanceProperty } from '@/composables/useAppearanceDraft'
import { EFFECT_RANGES, NEUTRAL_EFFECTS } from '@/canvas/effects'

export interface AppearanceControl {
  property: AppearanceProperty
  icon: IconName
  label: string
  min: number
  max: number
  step: number
  neutral: number
  format: (value: number) => string
}

const percent = (value: number): string => `${Math.round(value * 100)} %`

export const APPEARANCE_CONTROLS: readonly AppearanceControl[] = [
  {
    property: 'opacity',
    icon: 'effect.opacity',
    label: 'Opacity',
    min: 0,
    max: 1,
    step: 0.01,
    neutral: 1,
    format: percent,
  },
  {
    property: 'exposure',
    icon: 'effect.exposure',
    label: 'Exposure',
    ...EFFECT_RANGES.exposure,
    step: 0.05,
    neutral: NEUTRAL_EFFECTS.exposure,
    format: (value) => `${value > 0 ? '+' : ''}${value.toFixed(2)} EV`,
  },
  {
    property: 'contrast',
    icon: 'effect.contrast',
    label: 'Contrast',
    ...EFFECT_RANGES.contrast,
    step: 0.01,
    neutral: NEUTRAL_EFFECTS.contrast,
    format: percent,
  },
  {
    property: 'saturation',
    icon: 'effect.saturation',
    label: 'Saturation',
    ...EFFECT_RANGES.saturation,
    step: 0.01,
    neutral: NEUTRAL_EFFECTS.saturation,
    format: percent,
  },
  {
    property: 'hue',
    icon: 'effect.hue',
    label: 'Hue',
    ...EFFECT_RANGES.hue,
    step: 1,
    neutral: NEUTRAL_EFFECTS.hue,
    format: (value) => {
      const degrees = Math.round(value)
      return `${degrees > 0 ? '+' : degrees < 0 ? '−' : ''}${Math.abs(degrees)}°`
    },
  },
  {
    property: 'blur',
    icon: 'effect.blur',
    label: 'Blur',
    ...EFFECT_RANGES.blur,
    step: 0.5,
    neutral: NEUTRAL_EFFECTS.blur,
    format: (value) => `${value.toFixed(1)} px`,
  },
]

export function appearanceControl(property: AppearanceProperty): AppearanceControl {
  const control = APPEARANCE_CONTROLS.find((entry) => entry.property === property)
  if (!control) throw new Error(`no appearance control for "${property}"`)
  return control
}
