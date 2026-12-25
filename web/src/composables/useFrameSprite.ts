// composables/useFrameSprite.ts
//
// The transient frame sprite a dragged-rect session places at the top of
// the stack (Magic Mask's frame, Liquify's rect scope). Its `frame` status
// keeps it out of the document's life: autosave, save, export and every
// flatten and bounds pass skip it, and it is never on the command stack.

import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { randomUuid } from '@/lib/uuid'
import type { CanvasSprite, SpriteId, WorldBounds } from '@/types/canvas'
import { nativeSizeForBbox } from './useEmptySpriteBbox'

/** An empty sprite at the rect, at the ~1 MP native size; status 'frame' keeps it transient. */
export function createFrameSprite(rect: WorldBounds): CanvasSprite {
  const { width: nw, height: nh } = nativeSizeForBbox(rect.width, rect.height)
  const triplet = createCanvasSpriteTriplet(nw, nh)
  return assembleSprite(triplet, {
    id: randomUuid() as SpriteId,
    name: null,
    transform: {
      x: rect.x,
      y: rect.y,
      scaleX: rect.width / nw,
      scaleY: rect.height / nh,
      rotation: 0,
    },
    opacity: 1,
    visible: true,
    status: { kind: 'frame' },
    provenance: null,
  })
}
