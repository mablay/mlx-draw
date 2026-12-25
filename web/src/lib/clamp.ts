// lib/clamp.ts
//
// Shared numeric clamps. One implementation so every writer of an
// opacity-like scalar (document store ops, command factories, slider draft
// previews, project decode) clamps identically.

/** Clamp into the 0..1 range the opacity sliders and records use. */
export function clampOpacity(value: number): number {
  return Math.min(1, Math.max(0, value))
}
