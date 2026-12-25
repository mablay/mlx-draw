// canvas/liquify-sprite.ts
//
// The raster ends of Liquify (@doc docs/liquify.md): the rect scope's
// flattened picture, the conversion of rect-scope strokes between world
// units and the frame's raster, and the new sprite a rect commit adds. The
// grid lives in canvas/liquify-mesh.ts and the drawing in
// canvas/liquify-render.ts.

import type { CanvasSprite, Document, RasterSurface, SpriteId, WorldBounds } from '@/types/canvas'
import type { LiquifyStroke } from '@/types/liquify'
import { assembleSprite } from './sprite'
import { compositeThroughMask, createOpaqueMask } from './raster'
import { renderScopeInSpriteSpace } from './render'
import { randomUuid } from '@/lib/uuid'

/**
 * Everything visible below the frame, flattened into the frame's own raster
 * (its native ~1 MP size). The frame itself is excluded, as in Magic Mask.
 */
export function flattenedFrameContent(doc: Document, frameSpriteId: SpriteId): RasterSurface {
  return renderScopeInSpriteSpace(doc, frameSpriteId, frameSpriteId)
}

/** Raster pixels per world unit along each axis of a frame placed at `rect`. */
function frameScale(frame: CanvasSprite, rect: WorldBounds): { sx: number; sy: number } {
  return {
    sx: frame.content.width / Math.max(1e-9, rect.width),
    sy: frame.content.height / Math.max(1e-9, rect.height),
  }
}

function scaleStrokes(strokes: readonly LiquifyStroke[], sx: number, sy: number): LiquifyStroke[] {
  const sr = (sx + sy) / 2
  return strokes.map((stroke) => ({
    ...stroke,
    radius: stroke.radius * sr,
    stamps: stroke.stamps.map((s) => ({ x: s.x * sx, y: s.y * sy, dx: s.dx * sx, dy: s.dy * sy })),
  }))
}

/** Rect-scope strokes in world units from the rect's origin → the frame's raster pixels. */
export function rectStrokesToFrame(
  strokes: readonly LiquifyStroke[],
  frame: CanvasSprite,
  rect: WorldBounds,
): LiquifyStroke[] {
  const { sx, sy } = frameScale(frame, rect)
  return scaleStrokes(strokes, sx, sy)
}

/** The frame's raster pixels → world units from the rect's origin (the action payload). */
export function frameStrokesToRect(
  strokes: readonly LiquifyStroke[],
  frame: CanvasSprite,
  rect: WorldBounds,
): LiquifyStroke[] {
  const { sx, sy } = frameScale(frame, rect)
  return scaleStrokes(strokes, 1 / sx, 1 / sy)
}

/**
 * The sprite a rect commit adds: the warped picture at the frame's
 * placement, with an opaque mask (the border is pinned, so the warp fills
 * the rect). Provenance is null — the pixels are rendered, not generated.
 */
export function buildLiquifiedRectSprite(
  frame: CanvasSprite,
  content: RasterSurface,
): CanvasSprite {
  const mask = createOpaqueMask(content.width, content.height)
  return assembleSprite(
    { content, mask, composite: compositeThroughMask(content, mask) },
    {
      id: randomUuid() as SpriteId,
      name: null,
      transform: { ...frame.transform },
      opacity: 1,
      visible: true,
      status: { kind: 'idle' },
      provenance: null,
    },
  )
}
