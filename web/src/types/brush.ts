// types/brush.ts
//
// Brush tool state and settings. Unlike types/canvas.ts, almost none of this
// is persisted — it's session/UI state for whichever paint mode is active.
// This file covers the paint brush (@doc docs/requirements.md#manual-editing).

import { type RasterSurface, type SpriteId, type Vector2 } from './canvas.js'

// ---------------------------------------------------------------------------
// Brush settings
// ---------------------------------------------------------------------------

/**
 * `sizeRatio` is relative to the *current target's own* local raster size —
 * not a world/canvas unit, and not a fixed pixel count. A world-space unit
 * breaks down exactly where it matters most: a sprite can be a handful of
 * canvas pixels wide while still holding its full native resolution (e.g.
 * 1MP), and any world-space brush small enough to dial in with a mouse
 * would already cover most or all of that sprite's raster — painting fine
 * detail on it becomes impossible. Sizing relative to the target instead
 * means the same slider position is always usable, at the cost of the
 * brush not feeling like a constant size across different sprites — an
 * accepted trade-off. `brushRadiusInLocalPixels` below does the conversion
 * to actual local pixels for whichever target is active.
 */
export interface BrushSettings {
  sizeRatio: number // 0–1, relative to target's own min(width, height)
  hardness: number // 0 (fully soft radial falloff) – 1 (hard edge)
  opacity: number // 0–1, ceiling for the whole stroke
}

/** Local-raster-pixel radius of the brush for a given target, at the current sizeRatio. */
export function brushRadiusInLocalPixels(
  settings: BrushSettings,
  targetRaster: RasterSurface,
): number {
  return (settings.sizeRatio * Math.min(targetRaster.width, targetRaster.height)) / 2
}

/**
 * Clamp explicit brush settings into the ranges the UI paths always
 * produce — the one clamp semantic stroke inputs go through so they can
 * never produce a degenerate brush: sizeRatio keeps the panel slider's
 * 0.02–1 range, hardness and opacity clamp into 0..1.
 */
export function clampBrushSettings(settings: BrushSettings): BrushSettings {
  return {
    sizeRatio: Math.min(1, Math.max(0.02, settings.sizeRatio)),
    hardness: Math.min(1, Math.max(0, settings.hardness)),
    opacity: Math.min(1, Math.max(0, settings.opacity)),
  }
}

// ---------------------------------------------------------------------------
// Paint target — which raster a stroke actually writes into
// ---------------------------------------------------------------------------

/**
 * The brush's four paint modes (@doc docs/requirements.md#manual-editing),
 * one persisted preference:
 *  - `paint` — the paint color into the sprite content;
 *  - `erase` — the content eraser: subtracts the content raster's own
 *    alpha, the mask stays untouched (later paint on the spot shows);
 *  - `mask-reveal` — white into mask alpha, revealing content;
 *  - `mask-hide` — subtracts mask alpha, hiding content that stays stored
 *    underneath (revealable, but content painted there stays hidden too).
 */
export type BrushPaintMode = 'paint' | 'erase' | 'mask-reveal' | 'mask-hide'

/** Whether a paint mode writes the sprite's alpha mask rather than its content. */
export function isMaskMode(mode: BrushPaintMode): boolean {
  return mode === 'mask-reveal' || mode === 'mask-hide'
}

/**
 * Which surface a stroke writes, and with what semantics. Both kinds carry
 * a `mode`: the adding direction (`paint` / `reveal`) composites the
 * stroke source-over, `erase` subtracts alpha via destination-out. Soft
 * edges accumulate naturally in both directions. The sprite-alpha `erase`
 * is the UI's mask "hide".
 */
export type BrushTarget =
  | { kind: 'sprite-content'; spriteId: SpriteId; mode: 'paint' | 'erase' }
  | { kind: 'sprite-alpha'; spriteId: SpriteId; mode: 'reveal' | 'erase' }

/** The stroke target a paint mode resolves to on a given sprite. */
export function brushTargetFor(mode: BrushPaintMode, spriteId: SpriteId): BrushTarget {
  switch (mode) {
    case 'paint':
      return { kind: 'sprite-content', spriteId, mode: 'paint' }
    case 'erase':
      return { kind: 'sprite-content', spriteId, mode: 'erase' }
    case 'mask-reveal':
      return { kind: 'sprite-alpha', spriteId, mode: 'reveal' }
    case 'mask-hide':
      return { kind: 'sprite-alpha', spriteId, mode: 'erase' }
  }
}

// ---------------------------------------------------------------------------
// Modifier-key gesture — adjust size/hardness/opacity without painting
// ---------------------------------------------------------------------------

export type BrushAdjustableProperty = 'size' | 'hardness' | 'opacity'

/**
 * While a gesture is active, pointer drag maps to a property delta instead
 * of painting — no raster mutation happens at all. The UI shows a live
 * brush-outline preview (a Konva overlay shape, not backed by any
 * RasterSurface) reflecting the in-progress value. Screen-space, not
 * world-space: this is a UI gesture, not a canvas coordinate, and shouldn't
 * be affected by zoom/pan.
 */
export interface BrushGesture {
  property: BrushAdjustableProperty
  startValue: number
  startPointer: Vector2 // screen space
}

/**
 * Which modifier combo maps to which property. Kept as data rather than
 * hardcoded into the gesture state machine so the binding can change
 * without touching the interaction logic. The values below are a proposal,
 * not a confirmed decision.
 */
type ModifierCombo = 'alt' | 'alt+shift' | 'alt+meta'
export type BrushGestureBindings = Record<ModifierCombo, BrushAdjustableProperty>

export const defaultBrushGestureBindings: BrushGestureBindings = {
  alt: 'size', // horizontal drag
  'alt+shift': 'hardness', // vertical drag
  'alt+meta': 'opacity', // horizontal drag
}

/**
 * What a single pointerdown-to-pointerup session is doing, decided once at
 * pointerdown from whether a bound modifier combo was held at that instant
 * — and never re-evaluated for the rest of the session. If the user
 * releases the modifier key partway through adjusting size/hardness/
 * opacity, the session stays a `gesture` (and therefore keeps painting
 * nothing) until pointerup; it does not fall through to painting just
 * because the key state changed mid-drag. The next pointerdown is a fresh
 * decision.
 */
export type PointerSession =
  | { kind: 'stroke'; stroke: { target: BrushTarget } }
  | { kind: 'gesture'; gesture: BrushGesture }
