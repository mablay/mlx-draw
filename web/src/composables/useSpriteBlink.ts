// composables/useSpriteBlink.ts
//
// A request to point out one sprite on the canvas: entering its row in the
// Sprites Panel raises it, and the stage overlay answers with one short
// blink of the sprite's outline (@doc docs/frontend/groups.md#sprites-panel).
// Session state only; every request is a new object, so entering the same
// row again blinks again.

import { shallowRef } from 'vue'
import type { SpriteId } from '@/types/canvas'

const request = shallowRef<{ spriteId: SpriteId } | null>(null)

export function useSpriteBlink() {
  function blink(spriteId: SpriteId): void {
    request.value = { spriteId }
  }
  function clear(): void {
    request.value = null
  }
  return { request, blink, clear }
}
