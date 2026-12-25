// composables/useMarquee.ts
//
// Marquee-selection rect state for the select tool. Lives at module scope
// like the other session-only composables — there's only one marquee at a
// time per active pointer session. Hit testing is axis-aligned on the
// world-space bbox (not the rotated quad) for predictable feel; rotated
// sprites can be selected by a corner-touching marquee even when the
// visible rotated quad is outside — known v1 limitation. The same caveat
// applies to 'enclose' mode: "fully enclosed" means the bbox is enclosed,
// so a rotated sprite can be enclosed by a marquee that only covers its
// bbox, not its visible quad.

import { reactive, computed } from 'vue'
import type { CanvasSprite, SpriteId } from '@/types/canvas'

export interface MarqueeRect {
  start: { x: number; y: number }
  current: { x: number; y: number }
}

const state = reactive<{ rect: MarqueeRect | null }>({ rect: null })

export function useMarquee() {
  const rect = computed(() => state.rect)

  function start(worldPoint: { x: number; y: number }): void {
    state.rect = { start: { ...worldPoint }, current: { ...worldPoint } }
  }

  function update(worldPoint: { x: number; y: number }): void {
    if (state.rect) state.rect.current = { ...worldPoint }
  }

  function clear(): void {
    state.rect = null
  }

  return { rect, start, update, clear }
}

/**
 * Hit-test mode for the marquee:
 *  - 'intersect' — sprite bbox touches the rect at all (remove marquee).
 *    Edge-inclusive.
 *  - 'enclose' — sprite bbox fully inside the rect, edge-inclusive (replace
 *    and add marquees: at high zoom a background sprite can easily cover
 *    the whole screen, and an intersect-style replace would let it dominate
 *    every selection). Still axis-aligned on the world bbox (rotation
 *    ignored — documented v1 limitation above).
 */
export type MarqueeHitMode = 'intersect' | 'enclose'

export function hitTestSprites(
  rect: MarqueeRect,
  sprites: readonly CanvasSprite[],
  mode: MarqueeHitMode = 'intersect',
): SpriteId[] {
  const minX = Math.min(rect.start.x, rect.current.x)
  const maxX = Math.max(rect.start.x, rect.current.x)
  const minY = Math.min(rect.start.y, rect.current.y)
  const maxY = Math.max(rect.start.y, rect.current.y)
  // A zero-width/height rect has no interior to speak of: never a hit.
  if (minX >= maxX || minY >= maxY) return []
  const out: SpriteId[] = []
  for (const sprite of sprites) {
    const w = sprite.composite.width * Math.abs(sprite.transform.scaleX)
    const h = sprite.composite.height * Math.abs(sprite.transform.scaleY)
    const left = sprite.transform.x
    const top = sprite.transform.y
    const right = left + w
    const bottom = top + h
    const hit =
      mode === 'enclose'
        ? left >= minX && right <= maxX && top >= minY && bottom <= maxY
        : left <= maxX && right >= minX && top <= maxY && bottom >= minY
    if (hit) out.push(sprite.id)
  }
  return out
}
