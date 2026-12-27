// composables/useEmptySpriteBbox.ts
//
// In-flight bbox state for the empty-sprite tool. Lives at module scope —
// there's only one bbox at a time per active pointer session, same model as
// useMarquee. The OverlayLayer reads the rect to draw the dashed preview;
// the tool's handler reads it at end-of-drag to size the new CanvasSprite.

import { computed, reactive } from 'vue'
import type { Vector2 } from '@/types/canvas'

export interface EmptySpriteBbox {
  start: { x: number; y: number }
  current: { x: number; y: number }
}

const state = reactive<{ rect: EmptySpriteBbox | null }>({ rect: null })

export function useEmptySpriteBbox() {
  const rect = computed(() => state.rect)

  function start(worldPoint: Vector2): void {
    state.rect = { start: { ...worldPoint }, current: { ...worldPoint } }
  }

  function update(worldPoint: Vector2): void {
    if (state.rect) state.rect.current = { ...worldPoint }
  }

  function clear(): void {
    state.rect = null
  }

  return { rect, start, update, clear }
}

/** Bbox dimensions in world units — negative-safe via Math.abs. */
export function bboxSize(rect: EmptySpriteBbox): { width: number; height: number } {
  return {
    width: Math.abs(rect.current.x - rect.start.x),
    height: Math.abs(rect.current.y - rect.start.y),
  }
}
