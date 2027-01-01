// application/seed.ts
//
// The concrete uint32 seed of a generation: fixed → the value mod 2³²;
// increment → the previous resolved seed + 1 mod 2³²; random → a fresh crypto
// uint32. The random one is drawn ahead and kept until a submission takes it,
// so that a live preview can show the seed the submission will use
// (@doc docs/frontend/live-preview.md#same-seed).

import type { GenerationParams } from '@/types/canvas'

let drawn: number | null = null

/** The seed the next submission with these params will use. */
export function nextSeed(params: GenerationParams): number {
  if (params.seedMode === 'random') {
    drawn ??= crypto.getRandomValues(new Uint32Array(1))[0]!
    return drawn
  }
  const base = Math.max(0, Math.floor(params.seed))
  return (params.seedMode === 'increment' ? base + 1 : base) % 2 ** 32
}

/**
 * Resolve the seed for one submit attempt; the next random one is new. Every
 * submit resolves (cancelled and failed runs included), and the caller writes
 * the seed back into the persisted params (`lastGenerationParams`) so the next
 * increment attempt continues the series and the form shows what ran. Called
 * once per actual submission attempt, never on redo.
 */
export function resolveSeed(params: GenerationParams): number {
  const seed = nextSeed(params)
  drawn = null
  return seed
}
