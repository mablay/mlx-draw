// canvas/effects.ts
//
// Sprite effects: neutral values, ranges, clamping, and the one canvas
// filter string every renderer applies over a sprite's composite — the
// live stage node, every offscreen scene bake, the single-sprite export,
// and the Sprites Panel thumbnail — so all of them show the same pixels.
// Pure module: no store access.
// (@doc docs/frontend/sprite-effects.md)

import type Konva from 'konva'
import type { SpriteEffectKey, SpriteEffects } from '@/types/canvas'

/** The effect values that change nothing. */
export const NEUTRAL_EFFECTS: Readonly<SpriteEffects> = Object.freeze({
  exposure: 0,
  contrast: 1,
  saturation: 1,
  hue: 0,
  blur: 0,
})

/** Every effect key, in pipeline order. */
export const EFFECT_KEYS: readonly SpriteEffectKey[] = [
  'exposure',
  'contrast',
  'saturation',
  'hue',
  'blur',
]

/** Inclusive value range per effect (exposure in stops, hue in degrees, blur in sprite-local pixels). */
export const EFFECT_RANGES: Readonly<Record<SpriteEffectKey, { min: number; max: number }>> =
  Object.freeze({
    exposure: { min: -3, max: 3 },
    contrast: { min: 0, max: 2 },
    saturation: { min: 0, max: 2 },
    hue: { min: -180, max: 180 },
    blur: { min: 0, max: 64 },
  })

/** A fresh, mutable neutral effects record. */
export function neutralEffects(): SpriteEffects {
  return { ...NEUTRAL_EFFECTS }
}

/** Clamp a value into its effect's range; a non-finite value becomes neutral. */
export function clampEffect(key: SpriteEffectKey, value: number): number {
  if (!Number.isFinite(value)) return NEUTRAL_EFFECTS[key]
  const { min, max } = EFFECT_RANGES[key]
  return Math.min(max, Math.max(min, value))
}

export function isNeutralEffect(key: SpriteEffectKey, value: number): boolean {
  return value === NEUTRAL_EFFECTS[key]
}

function isNeutral(effects: SpriteEffects): boolean {
  return EFFECT_KEYS.every((key) => isNeutralEffect(key, effects[key]))
}

/**
 * The canvas `filter` string for a sprite's effects, `'none'` when all are
 * neutral. Fixed order: brightness (exposure, 2^stops) → contrast →
 * saturate → hue-rotate → blur. Canvas filter lengths are output pixels and ignore the
 * context transform, so `pixelScale` (output pixels per sprite-local
 * pixel, see `transformPixelScale`) turns the sprite-local blur radius
 * into the output radius.
 */
export function effectsFilter(effects: SpriteEffects, pixelScale = 1): string {
  const parts: string[] = []
  if (!isNeutralEffect('exposure', effects.exposure)) {
    parts.push(`brightness(${2 ** effects.exposure})`)
  }
  if (!isNeutralEffect('contrast', effects.contrast)) parts.push(`contrast(${effects.contrast})`)
  if (!isNeutralEffect('saturation', effects.saturation)) {
    parts.push(`saturate(${effects.saturation})`)
  }
  if (!isNeutralEffect('hue', effects.hue)) parts.push(`hue-rotate(${effects.hue}deg)`)
  if (!isNeutralEffect('blur', effects.blur)) parts.push(`blur(${effects.blur * pixelScale}px)`)
  return parts.length === 0 ? 'none' : parts.join(' ')
}

/**
 * Output pixels per sprite-local pixel for a 2D affine matrix: the square
 * root of its absolute determinant (the geometric mean of the two axis
 * scales — exact for uniform scale, a fair radius otherwise).
 */
export function transformPixelScale(matrix: {
  a: number
  b: number
  c: number
  d: number
}): number {
  return Math.sqrt(Math.abs(matrix.a * matrix.d - matrix.b * matrix.c))
}

/**
 * Set a context's filter for drawing a sprite under its current transform.
 * `localScale` is the drawing units per sprite-local pixel when the caller
 * resizes the sprite outside the transform (a thumbnail drawn at a fitted
 * size), so the blur keeps the same look relative to the sprite. Returns
 * whether a filter was set, so the caller resets it only then.
 */
export function applyEffectsFilter(
  ctx: CanvasRenderingContext2D,
  effects: SpriteEffects,
  localScale = 1,
): boolean {
  if (isNeutral(effects)) return false
  ctx.filter = effectsFilter(effects, localScale * transformPixelScale(ctx.getTransform()))
  return true
}

/** A Konva shape scene function. */
export type EffectsSceneFunc = (context: Konva.Context, shape: Konva.Shape) => void

/**
 * The Konva image scene function for a sprite's effects: Konva's own image
 * drawing, wrapped in the effects filter when any effect is non-neutral
 * (blur scaled by the context's current matrix — pixel ratio, zoom, and
 * sprite transform included). Pass it as the image's `sceneFunc`
 * attribute; the hit function is untouched, so hit-testing stays on the
 * plain image rect. `localScale` is as in `applyEffectsFilter`: 1 when the
 * image is sized in sprite-local pixels, the fit factor for a thumbnail.
 */
export function effectsSceneFunc(effects: SpriteEffects, localScale = 1): EffectsSceneFunc {
  const snapshot = { ...effects }
  return (context, shape) => {
    const ctx = context._context
    const filtered = applyEffectsFilter(ctx, snapshot, localScale)
    ;(shape as Konva.Image)._sceneFunc(context)
    if (filtered) ctx.filter = 'none'
  }
}
