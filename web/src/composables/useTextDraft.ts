// composables/useTextDraft.ts
//
// The live text draft of the Text panel (@doc docs/frontend/text-boxes.md#editing).
// Typing and size-slider drags preview on the canvas at once, but a run of
// changes is one history entry:
//
// - the first preview captures the draft: the text box and its text record
//   and content surface before the run (no history yet);
// - each preview renders the new record into a fresh content surface and
//   writes it through the store funnel, never as a command;
// - commit pushes one `setSpriteText` command from the captured state to
//   the current one (a run that changed nothing pushes nothing);
// - cancel restores the captured state with no history entry.
//
// The panel commits after a pause in typing, on blur, and when the text box
// or the tool changes; the text actions commit a pending draft before they
// run, so a draft never interleaves with another edit. The draft is a
// module singleton: one text box is edited at a time.

import { computed, shallowRef } from 'vue'
import { ensureFontLoaded } from '@/canvas/fonts'
import { renderTextSurface } from '@/canvas/text'
import type { RasterSurface, SpriteId, SpriteText } from '@/types/canvas'
import { commitPreparedCommand } from '@/application/commit'
import { useDocumentStore } from './useDocumentStore'
import { createSetSpriteTextCommand } from './useTextCommands'

interface Draft {
  spriteId: SpriteId
  before: { text: SpriteText; content: RasterSurface }
}

const draft = shallowRef<Draft | null>(null)
// The latest preview render, awaited by commit so its write lands first.
let pending: Promise<void> = Promise.resolve()
// Bumped by commit and cancel: a render that resolves after them is stale.
let generation = 0

function liveText(spriteId: SpriteId): { text: SpriteText; content: RasterSurface } | null {
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === spriteId)
  if (!sprite?.text || sprite.status.kind !== 'idle') return null
  return { text: sprite.text, content: sprite.content }
}

/**
 * Preview a text record on a text box. The first preview of a run captures
 * the before state; a draft for another text box is committed first.
 */
async function preview(spriteId: SpriteId, text: SpriteText): Promise<void> {
  if (draft.value && draft.value.spriteId !== spriteId) await commitTextDraft()
  if (!draft.value) {
    const before = liveText(spriteId)
    if (!before) return
    draft.value = { spriteId, before }
  }
  const token = generation
  const render = (async () => {
    await ensureFontLoaded(text)
    if (token !== generation) return
    const live = liveText(spriteId)
    if (!live) return
    const content = renderTextSurface(live.content.width, live.content.height, text)
    useDocumentStore().setSpriteText(spriteId, text, content)
  })()
  pending = render
  await render
}

/** Push the active draft as one command. Nothing active, nothing pushed. */
export async function commitTextDraft(): Promise<void> {
  await pending
  const active = draft.value
  if (!active) return
  draft.value = null
  generation += 1
  const live = liveText(active.spriteId)
  if (!live) return
  commitPreparedCommand(createSetSpriteTextCommand(active.spriteId, active.before, live))
}

/** Restore the state before the draft, with no history entry. */
function cancel(): void {
  const active = draft.value
  if (!active) return
  draft.value = null
  generation += 1
  if (!liveText(active.spriteId)) return
  useDocumentStore().setSpriteText(active.spriteId, active.before.text, active.before.content)
}

export function useTextDraft() {
  return {
    /** The text box a draft is open on, or null. */
    spriteId: computed(() => draft.value?.spriteId ?? null),
    preview,
    commit: commitTextDraft,
    cancel,
  }
}
