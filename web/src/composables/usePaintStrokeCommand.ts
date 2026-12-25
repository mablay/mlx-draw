// composables/usePaintStrokeCommand.ts
//
// The ONE paint-stroke command factory — the single construction path for
// PaintStrokeCommands, shared by the pointer path (useBrushEngine's
// endStroke) and the semantic `sprite-paint-stroke` action. Both callers
// hand over detached before/after rasters produced by the shared
// local-stroke rasterizer (tools/brush-stroke.ts); this factory only turns
// them into the committed command: metadata from the target itself, and
// exec/undo that route each snapshot through the document store's
// `setSpriteContent` / `setSpriteMask` write funnel, so the composite is
// rebuilt and the live Konva.Image cache invalidated exactly like every
// other raster swap.
//
// Pure construction: the factory reads no UI prefs, no active tool, and no
// pointer session — everything comes in through the arguments.

import type { BrushTarget } from '@/types/brush'
import type { SpriteId } from '@/types/canvas'
import type { RasterSurface } from '@/types/canvas'
import { createCommandId, type PaintStrokeCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createPaintStrokeCommand(
  target: BrushTarget,
  before: RasterSurface,
  after: RasterSurface,
): PaintStrokeCommand {
  const layer: 'content' | 'mask' = target.kind === 'sprite-content' ? 'content' : 'mask'
  return {
    id: createCommandId(),
    kind: 'paintStroke',
    target,
    layer,
    before,
    after,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [target.spriteId],
    exec: () => applyPaintSnapshot(target.spriteId, layer, after),
    undo: () => applyPaintSnapshot(target.spriteId, layer, before),
  }
}

// Restore a paint-stroke's before/after snapshot on the appropriate layer
// for the sprite. Routes through the document store's write funnel so the
// composite is rebuilt and the live Konva.Image cache is invalidated.
function applyPaintSnapshot(
  spriteId: SpriteId,
  layer: 'content' | 'mask',
  snapshot: RasterSurface,
): void {
  const doc = useDocumentStore()
  if (layer === 'content') {
    doc.setSpriteContent(spriteId, snapshot)
  } else {
    doc.setSpriteMask(spriteId, snapshot)
  }
}
