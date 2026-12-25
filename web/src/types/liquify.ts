// types/liquify.ts
//
// Plain-data shapes of Liquify (@doc docs/liquify.md): the brush modes the
// panel offers and the strokes a session records. A stroke is the unit of
// the session's own undo and the payload of the `liquify` action; replaying
// the stroke list from the pristine grid always reproduces the warp.

/** The brush modes the panel and the session keys select. */
export type LiquifyMode = 'warp' | 'bloat' | 'pucker' | 'twirl' | 'smooth' | 'restore'

/**
 * The mode a recorded stroke applies: alt has already been resolved (bloat ↔
 * pucker, clockwise ↔ counter-clockwise twirl), so replay needs no modifier
 * state.
 */
export const LIQUIFY_STROKE_MODES = [
  'warp',
  'bloat',
  'pucker',
  'twirl-cw',
  'twirl-ccw',
  'smooth',
  'restore',
] as const

export type LiquifyStrokeMode = (typeof LIQUIFY_STROKE_MODES)[number]

/** One brush application: a centre and, for warp, the drag since the previous stamp. */
export interface LiquifyStamp {
  x: number
  y: number
  dx: number
  dy: number
}

/** One pointer gesture: a mode, a radius and a force, applied at every stamp in order. */
export interface LiquifyStroke {
  mode: LiquifyStrokeMode
  radius: number
  /** 0–1: the share of the full effect a stamp applies at the brush centre. */
  force: number
  stamps: LiquifyStamp[]
}

/** The stroke mode a panel mode records, with alt reversing bloat/pucker and the twirl direction. */
export function strokeModeFor(mode: LiquifyMode, reversed: boolean): LiquifyStrokeMode {
  switch (mode) {
    case 'bloat':
      return reversed ? 'pucker' : 'bloat'
    case 'pucker':
      return reversed ? 'bloat' : 'pucker'
    case 'twirl':
      return reversed ? 'twirl-ccw' : 'twirl-cw'
    default:
      return mode
  }
}
