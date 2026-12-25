// composables/useRedrawExtension.ts
//
// Extend to fit band as a session
// (@doc docs/frontend/redraw-change-mask.md#extend-to-fit-band): pressing
// Extend marks the redraw target as extended, and while it is, the tint and
// the next redraw of that sprite work on its rect grown by the margins the
// band needs (computed live from the band, so moving a slider keeps the
// band fitting). The sprite itself is never resized, moved or recorded in
// history: the extension is session state only, never saved.
//
// The session ends
//
//  - when the redraw it fed settles — completed, failed, cancelled, or
//    refused before a job existed (`runRedraw`). While that redraw runs the
//    selection moves to the pending result, which must not end it early;
//  - before a redraw, when the sprite stops being the redraw target: another
//    tool, a mode other than Refine, a different or empty selection, the sprite deleted
//    or no longer idle, a document replaced;
//  - when the user presses Extend again (the button toggles).
//
// Module singleton: the Generation Panel toggles it, the change-mask
// preview reads it, the `job-redraw` action consumes it.

import { computed, effectScope, shallowRef, watch, type ComputedRef, type EffectScope } from 'vue'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, SpriteId } from '@/types/canvas'

interface ExtensionState {
  spriteId: SpriteId
  /** A redraw of the sprite runs with the extension; it ends when that settles. */
  running: boolean
}

const state = shallowRef<ExtensionState | null>(null)
/** Watches the redraw target while the session waits for its redraw. */
let targetWatch: EffectScope | null = null

/**
 * The single idle sprite a Refine would act on: the Generate tool in Refine
 * mode with exactly one idle sprite selected, else null.
 */
export function useRedrawTarget(): ComputedRef<CanvasSprite | null> {
  const doc = useDocumentReader()
  const session = useSessionState()
  const prefs = useUiPrefs()
  return computed<CanvasSprite | null>(() => {
    if (session.activeTool.value !== 'generate') return null
    if (prefs.lastGenerationMode.value !== 'refine') return null
    const ids = session.selectedSpriteIds.value
    if (ids.size !== 1) return null
    const [id] = ids
    const sprite = doc.sprites.value.find((o) => o.id === id)
    return sprite && sprite.status.kind === 'idle' ? sprite : null
  })
}

export function useRedrawExtension() {
  return {
    /** The sprite whose redraw is extended to fit its band, or null. */
    extendedSpriteId: computed(() => state.value?.spriteId ?? null),
    /** Whether a redraw of the extended sprite is running. */
    running: computed(() => state.value?.running ?? false),
    toggle,
    end,
    runRedraw,
  }
}

/** Extend `spriteId` (ending any other session), or end the session when it already is. */
function toggle(spriteId: SpriteId): void {
  if (state.value?.spriteId === spriteId && !state.value.running) {
    end()
    return
  }
  end()
  state.value = { spriteId, running: false }
  targetWatch = effectScope(true)
  targetWatch.run(() => {
    const target = useRedrawTarget()
    watch(
      () => target.value?.id ?? null,
      (id) => {
        const current = state.value
        if (current && !current.running && id !== current.spriteId) end()
      },
    )
  })
}

function end(): void {
  targetWatch?.stop()
  targetWatch = null
  state.value = null
}

/**
 * Run a single-sprite redraw of `spriteId` through the session. When the
 * sprite is extended, the redraw is extended (unless `override` says
 * otherwise) and the session ends once `run` settles, whatever its outcome.
 * Otherwise the redraw is extended only when `override` asks for it.
 */
async function runRedraw<T>(
  spriteId: SpriteId,
  override: boolean | undefined,
  run: (extend: boolean) => Promise<T>,
): Promise<T> {
  const current = state.value
  if (!current || current.spriteId !== spriteId || current.running) return run(override ?? false)
  targetWatch?.stop()
  targetWatch = null
  const running: ExtensionState = { spriteId, running: true }
  state.value = running
  try {
    return await run(override ?? true)
  } finally {
    if (state.value === running) end()
  }
}
