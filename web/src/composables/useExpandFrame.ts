// composables/useExpandFrame.ts
//
// The Expand target frame as session state: the selected sprite's rect plus
// an extension per side (negative where the frame crops into the sprite), in
// the sprite's own pixels, so the
// sprite's transform places it (rotation and scale included). Never part of
// the document and never undoable.
//
// The frame belongs to one sprite and lasts while that sprite stays the
// only selected one: any other selection (another sprite, several, none)
// resets it to zero, so selecting a sprite, or an Expand result, always
// starts from a zero frame. (@doc docs/frontend/expand.md#the-frame)
//
// Module singleton: the canvas handles and the panel write it, the render
// planner's callers read it.

import { computed, effectScope, shallowRef, watch, type ComputedRef } from 'vue'
import { sanitizeExtension } from '@/canvas/expandPlan'
import { NO_MARGINS } from '@/canvas/changeMask'
import { useSessionState } from '@/composables/useSessionState'
import type { SpriteId, SpriteMargins } from '@/types/canvas'

/** One sprite's frame: its extension past each side of its rect, negative where it crops. */
export interface ExpandFrame extends SpriteMargins {
  spriteId: SpriteId
}

const state = shallowRef<ExpandFrame | null>(null)
let selectionWatchStarted = false

/** Resets the frame whenever the selection is no longer exactly its sprite. */
function startSelectionWatch(): void {
  if (selectionWatchStarted) return
  selectionWatchStarted = true
  const session = useSessionState()
  effectScope(true).run(() => {
    watch(session.selectedSpriteIds, (ids) => {
      const frame = state.value
      if (frame === null) return
      if (ids.size !== 1 || !ids.has(frame.spriteId)) state.value = null
    })
  })
}

export function useExpandFrame(): {
  /** The frame with a non-zero extension, or null when there is none. */
  frame: ComputedRef<ExpandFrame | null>
  extensionFor: (spriteId: SpriteId) => SpriteMargins
  setExtension: (spriteId: SpriteId, extension: Partial<SpriteMargins>) => void
  reset: () => void
} {
  startSelectionWatch()
  return {
    frame: computed(() => state.value),
    extensionFor,
    setExtension,
    reset,
  }
}

/** The extension of `spriteId`'s frame: zero on every side unless it holds the frame. */
function extensionFor(spriteId: SpriteId): SpriteMargins {
  const frame = state.value
  if (frame === null || frame.spriteId !== spriteId) return { ...NO_MARGINS }
  return { left: frame.left, top: frame.top, right: frame.right, bottom: frame.bottom }
}

/**
 * Sets `spriteId`'s frame; ignored unless the sprite is the only selected
 * one, since the frame lasts only while it is. Sides left out keep their value when the frame
 * already belongs to the sprite and are zero otherwise; every side is
 * rounded to an integer. A frame that comes out zero on every side is cleared.
 */
function setExtension(spriteId: SpriteId, extension: Partial<SpriteMargins>): void {
  const ids = useSessionState().selectedSpriteIds.value
  if (ids.size !== 1 || !ids.has(spriteId)) return
  const next = sanitizeExtension({ ...extensionFor(spriteId), ...extension })
  const zero = next.left === 0 && next.top === 0 && next.right === 0 && next.bottom === 0
  state.value = zero ? null : { spriteId, ...next }
}

/** Sets the frame back to zero (the panel's Reset frame). */
function reset(): void {
  state.value = null
}
