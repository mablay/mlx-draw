// composables/useFillSpriteCommand.ts
//
// The fillSprite command factory — the single construction path for the
// semantic `sprite-fill` action. Replaces the target's entire content with
// one opaque `#RRGGBB` color at the sprite's own native resolution (no
// resample), with detached before/after content snapshots routed through
// the document store's `setSpriteContent` write funnel on exec/undo — the
// mask, opacity, transform, visibility, group membership, status and
// provenance are never written, and the recomposite is rebuilt exactly
// like a brush stroke's commit.
//
// Pure construction with a truthful no-op: an already-solid content raster
// (every pixel already the exact target color, fully opaque) and an
// unknown sprite id both build nothing — `null`, no history entry.
// Availability (existence + idle status) stays in the action registry.

import { createCommandId, type FillSpriteCommand } from '@/types/command'
import type { SpriteId } from '@/types/canvas'
import { cloneRasterSurface, createRasterSurface } from '@/canvas/raster'
import { useDocumentStore } from './useDocumentStore'

const OPAQUE_HEX = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/

interface OpaqueColor {
  r: number
  g: number
  b: number
}

function parseOpaqueHex(color: string): OpaqueColor | null {
  const hex = OPAQUE_HEX.exec(color)
  if (!hex) return null
  return {
    r: parseInt(hex[1]!, 16),
    g: parseInt(hex[2]!, 16),
    b: parseInt(hex[3]!, 16),
  }
}

/** Whether every pixel of `surface` is exactly the opaque target color. */
function contentIsSolid(
  surface: ReturnType<typeof createRasterSurface>,
  color: OpaqueColor,
): boolean {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 0; i < data.length; i += 4) {
    if (
      data[i] !== color.r ||
      data[i + 1] !== color.g ||
      data[i + 2] !== color.b ||
      data[i + 3] !== 255
    ) {
      return false
    }
  }
  return true
}

export function createFillSpriteCommand(
  spriteId: SpriteId,
  color: string,
): FillSpriteCommand | null {
  const doc = useDocumentStore()
  const sprite = doc.sprites.value.find((o) => o.id === spriteId)
  if (!sprite) return null
  const parsed = parseOpaqueHex(color)
  if (!parsed) return null
  if (contentIsSolid(sprite.content, parsed)) return null

  const contentBefore = cloneRasterSurface(sprite.content)
  const contentAfter = createRasterSurface(sprite.content.width, sprite.content.height)
  contentAfter.ctx.fillStyle = color
  contentAfter.ctx.fillRect(0, 0, contentAfter.width, contentAfter.height)
  contentAfter.markDirty()

  return {
    id: createCommandId(),
    kind: 'fillSprite',
    spriteId,
    contentBefore,
    contentAfter,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [spriteId],
    exec: () => doc.setSpriteContent(spriteId, contentAfter),
    undo: () => doc.setSpriteContent(spriteId, contentBefore),
  }
}
