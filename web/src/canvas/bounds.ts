// canvas/bounds.ts
//
// Content bounds and footprints: full-raster world bounds, sampled
// visible-pixel footprints, selected bounds, and the composite-emptiness
// test. Corner projection goes through the shared Konva-backed world
// matrices and corner fold (canvas/geometry.ts); pixel scans sample at
// reduced resolution so even large rasters cost one small readback.
// Inclusion goes through the shared scene-source selector
// (canvas/document.ts). Pure module: no store access.
// (@doc docs/frontend/canvas-operations.md#bounds-variants)

import type { CanvasSprite, Document, RasterSurface, SpriteId, WorldBounds } from '@/types/canvas'
import { createRasterSurface } from '@/canvas/raster'
import { foldProjectedRect, finalizeBounds, newBoundsFold } from '@/canvas/geometry'
import { isSceneSource } from '@/canvas/document'

/**
 * World-space bounding box of the sprites matched by `include` —
 * rotation-aware: transformed rect corners via each sprite's world matrix,
 * not just x/y/scale. The rect is each sprite's full composite raster, so
 * transparent raster margins are included. Scene sources only (visible,
 * non-transient), and matched sprites outside the canvas frame are included
 * with nothing clipped. Null when nothing matches.
 * Shared by the fitted export and the zoom-to-fit viewport action
 * (composables/useViewport.ts).
 */
function contentBounds(
  doc: Document,
  include: (sprite: CanvasSprite) => boolean,
): WorldBounds | null {
  const fold = newBoundsFold()

  for (const sprite of doc.sprites) {
    if (!isSceneSource(doc, sprite)) continue
    if (!include(sprite)) continue
    foldProjectedRect(fold, sprite, 0, 0, sprite.composite.width, sprite.composite.height)
  }

  if (!fold.any) return null
  return finalizeBounds(fold.minX, fold.minY, fold.maxX, fold.maxY)
}

/** Longest scratch-canvas side for the footprint alpha readback. */
const FOOTPRINT_SAMPLE_MAX = 256
/** Alpha at or above this counts as painted (ignores near-invisible residue). */
const FOOTPRINT_ALPHA_MIN = 10

/**
 * Bounding box, in the composite's own pixel coordinates, of its
 * non-transparent pixels — sampled at reduced resolution (≤
 * FOOTPRINT_SAMPLE_MAX per side) so even large rasters cost one small
 * readback instead of a full-resolution scan. Null when the composite is
 * fully transparent.
 */
function compositeFootprintRect(
  composite: RasterSurface,
): { x: number; y: number; width: number; height: number } | null {
  const scale = Math.min(1, FOOTPRINT_SAMPLE_MAX / Math.max(composite.width, composite.height))
  const sw = Math.max(1, Math.round(composite.width * scale))
  const sh = Math.max(1, Math.round(composite.height * scale))
  const scratch = createRasterSurface(sw, sh)
  scratch.ctx.drawImage(composite.canvas, 0, 0, sw, sh)
  const data = scratch.ctx.getImageData(0, 0, sw, sh).data

  let minSx = sw
  let minSy = sh
  let maxSx = -1
  let maxSy = -1
  for (let sy = 0; sy < sh; sy++) {
    const row = sy * sw * 4
    for (let sx = 0; sx < sw; sx++) {
      const alpha = data[row + sx * 4 + 3] ?? 0
      if (alpha >= FOOTPRINT_ALPHA_MIN) {
        if (sx < minSx) minSx = sx
        if (sx > maxSx) maxSx = sx
        if (sy < minSy) minSy = sy
        if (sy > maxSy) maxSy = sy
      }
    }
  }
  if (maxSx < 0) return null

  // Sample (sx, sy) covers raster [sx/scale, (sx+1)/scale); expand half a
  // sample per side so sub-threshold anti-aliased edge pixels keep cover.
  const x0 = Math.max(0, (minSx - 0.5) / scale)
  const y0 = Math.max(0, (minSy - 0.5) / scale)
  const x1 = Math.min(composite.width, (maxSx + 1.5) / scale)
  const y1 = Math.min(composite.height, (maxSy + 1.5) / scale)
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

/**
 * True when the composite carries no painted pixels at all (its footprint
 * is null) — the runtime "empty sprite" test backing the `c` hotkey, which
 * composites the clip canvas space into an empty sprite.
 */
export function isCompositeEmpty(composite: RasterSurface): boolean {
  return compositeFootprintRect(composite) === null
}

/**
 * Selection-restricted bounds backing the `1` zoom hotkey
 * (composables/useViewport.ts): the union of the selected sprites'
 * *visible footprint* — the non-transparent pixels of each composite, not
 * the full raster rect — so a small painted region inside a large sprite
 * raster fits tightly. Footprints are sampled at reduced resolution
 * (compositeFootprintRect) and their corners projected rotation-aware
 * through the sprite's world matrix (the shared corner fold). Scene
 * sources only; null when none of the selection shows any pixels.
 */
export function selectedContentBounds(
  doc: Document,
  selectedIds: ReadonlySet<SpriteId>,
): WorldBounds | null {
  const fold = newBoundsFold()

  for (const sprite of doc.sprites) {
    if (!isSceneSource(doc, sprite)) continue
    if (!selectedIds.has(sprite.id)) continue
    const footprint = compositeFootprintRect(sprite.composite)
    if (!footprint) continue
    foldProjectedRect(fold, sprite, footprint.x, footprint.y, footprint.width, footprint.height)
  }

  if (!fold.any) return null
  return finalizeBounds(fold.minX, fold.minY, fold.maxX, fold.maxY)
}

/** All-content variant backing the fitted export and the `0` zoom hotkey. */
export function visibleContentBounds(doc: Document): WorldBounds | null {
  return contentBounds(doc, () => true)
}

/**
 * Smallest world rect containing the full raster rects (transparent
 * margins included, rotation-aware) of the named scene-source sprites —
 * the merge target. Null when none of them is a scene source.
 */
export function selectedSpriteBounds(
  doc: Document,
  ids: ReadonlySet<SpriteId>,
): WorldBounds | null {
  return contentBounds(doc, (sprite) => ids.has(sprite.id))
}
