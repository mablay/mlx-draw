// composables/useCrop.ts
//
// The Crop tool's session state (@doc docs/frontend/crop.md): the frame laid
// over the one selected sprite. Never part of the document and never
// undoable; only applying it is, as the `cropSprite` command reached through
// the `sprite-crop` action.
//
// Everything follows from the active tool and the selection: the tool frames
// the only selected sprite when it can be cropped and asks for one otherwise.
// The frame belongs to one sprite and one content raster, so it is void as
// soon as another sprite is selected or the sprite's pixels are replaced.
// Module singleton.

import { computed, shallowRef } from 'vue'
import { planCrop, cutToExtension } from '@/canvas/crop'
import { NO_MARGINS } from '@/canvas/changeMask'
import { isEffectivelyVisible, isTextSprite } from '@/canvas/document'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import type { Action } from '@/types/action'
import type { CanvasSprite, RasterSurface, SpriteId, SpriteMargins } from '@/types/canvas'

interface CropFrame {
  spriteId: SpriteId
  content: RasterSurface
  cut: SpriteMargins
}

const frame = shallowRef<CropFrame | null>(null)

const active = computed(() => useSessionState().activeTool.value === 'crop')

function usableSprite(id: SpriteId): CanvasSprite | null {
  const store = useDocumentStore()
  const sprite = store.sprites.value.find((o) => o.id === id)
  return sprite &&
    sprite.status.kind === 'idle' &&
    isEffectivelyVisible(store.document.value, sprite)
    ? sprite
    : null
}

/** The only selected sprite, when it is visible and settled. */
const selected = computed(() => {
  if (!active.value) return null
  const ids = useSessionState().selectedSpriteIds.value
  const [id] = ids
  return ids.size === 1 && id ? usableSprite(id) : null
})

/** The sprite being cropped; null while the tool is inactive or asks for one. */
const sprite = computed(() =>
  selected.value && !isTextSprite(selected.value) ? selected.value : null,
)

/** Whether the tool waits for a sprite to crop. */
const picking = computed(() => active.value && sprite.value === null)

/** Whether it waits because the selected sprite is a text box. */
const textSelected = computed(() => picking.value && selected.value !== null)

/** Whole sprite pixels the frame cuts away per side. */
const cut = computed<SpriteMargins>(() => {
  const f = frame.value
  const s = sprite.value
  return f && s && f.spriteId === s.id && f.content === s.content ? f.cut : { ...NO_MARGINS }
})

const extension = computed(() => cutToExtension(cut.value))

/** What applying would do; null while the frame cuts nothing. */
const plan = computed(() => (sprite.value ? planCrop(sprite.value, cut.value) : null))

/** Lays the frame out from a dragged extension; a side never leaves the sprite. */
function setExtension(spriteId: SpriteId, next: SpriteMargins): void {
  const s = sprite.value
  if (!s || s.id !== spriteId) return
  const inward = (side: number): number => Math.max(0, 0 - side)
  frame.value = {
    spriteId,
    content: s.content,
    cut: {
      left: inward(next.left),
      top: inward(next.top),
      right: inward(next.right),
      bottom: inward(next.bottom),
    },
  }
}

/** A click on a sprite while one is asked for. */
function pick(id: SpriteId): void {
  if (picking.value && usableSprite(id)) useSessionState().replaceSelection([id])
}

function reset(): void {
  frame.value = null
}

/** Leaves the tool; nothing was touched. */
function cancel(): void {
  reset()
  useSessionState().setActiveTool('select')
}

/** The action that applies the frame, or null while it cuts nothing. */
function currentAction(): Extract<Action, { type: 'sprite-crop' }> | null {
  if (!sprite.value || !plan.value) return null
  return { type: 'sprite-crop', spriteId: sprite.value.id, ...plan.value.cut }
}

export function useCrop() {
  return {
    active,
    sprite,
    picking,
    textSelected,
    extension,
    plan,
    setExtension,
    pick,
    reset,
    cancel,
    currentAction,
  }
}
