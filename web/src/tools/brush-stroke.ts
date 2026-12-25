// tools/brush-stroke.ts
//
// The input-agnostic local-stroke rasterizer — the ONE stamping/compositing
// implementation behind every brush stroke. Pure browser-canvas module: no
// Konva, no pointer events, no document store, no UI prefs, no active tool.
// Callers convert their input into local raster points and feed them in —
// the pointer path (composables/useBrushEngine.ts converts coalesced
// pointer events) and the semantic `sprite-paint-stroke` action both drive
// this same object, so the two paths cannot drift apart byte-wise.
//
// The rasterizer owns everything raster about a stroke:
//   - the detached `before` snapshot, taken at begin,
//   - the scratch buffer stamps accumulate into at full strength,
//   - the reused stamp bitmap and where a dab of it lands (the tip),
//   - the initial dab at the press point, so a press shows (and a click
//     commits) paint at once,
//   - distance-based interpolation/spacing between points, and the closing
//     dab at the last point (when at least half a spacing was left over),
//   - the area of scratch the stamps have changed, for the live preview,
//   - the opacity-once commit onto a detached `after` clone through the
//     shared stroke-composite primitive (tools/brush-composite.ts), which
//     also gives paint / erase / reveal / hide their composite modes (every
//     stamp except content paint is opaque white — the adding/subtracting
//     distinction is a commit composite mode, not a stamp color).
//
// Stamp math comes from tools/brush-stamp.ts (placement, bitmap and
// footprint). Stamping goes into the existing scratch buffer — no
// per-stamp raster copies.

import {
  brushRadiusInLocalPixels,
  stampSpacing,
  type BrushSettings,
  type BrushTarget,
} from '@/types/brush'
import { applyStrokeComposite } from '@/tools/brush-composite'
import {
  getBrushStamp,
  placeStamps,
  stampBounds,
  unionRects,
  type PixelRect,
} from '@/tools/brush-stamp'
import { cloneRasterSurface, createRasterSurface } from '@/canvas/raster'
import type { RasterSurface, Vector2 } from '@/types/canvas'

/**
 * The stamp color for every stroke but content paint (mask reveal/hide,
 * content erase): opaque white. Only the stamp's alpha matters there; the
 * adding/subtracting distinction is applied at commit time via the
 * composite mode — baking it into the stamp's fillStyle would turn the
 * stamp fully transparent for one direction and the commit would never
 * reach the target.
 */
const ALPHA_STAMP_COLOR = 'rgba(255, 255, 255, 1)'

/**
 * One dab: the stamp bitmap and its fractional top-left in the target's
 * local raster space — exactly where the rasterizer draws it into scratch.
 */
export interface BrushTip {
  image: HTMLCanvasElement
  x: number
  y: number
}

/** The integer pixels a tip covers (see `stampBounds`). */
export function tipBounds(tip: BrushTip): PixelRect {
  return stampBounds(tip.x, tip.y, tip.image.width)
}

/**
 * The dab a stroke on `target` with these settings would place at `local`
 * — a click's whole effect. The live preview draws it under a hovering
 * pointer; the rasterizer draws the same tip for every stamp.
 */
export function brushTipAt(
  target: BrushTarget,
  settings: BrushSettings,
  contentColor: string,
  targetRaster: RasterSurface,
  local: Vector2,
): BrushTip {
  const paintsColor = target.kind === 'sprite-content' && target.mode === 'paint'
  const radius = brushRadiusInLocalPixels(settings, targetRaster)
  const image = getBrushStamp(
    radius,
    settings.hardness,
    paintsColor ? contentColor : ALPHA_STAMP_COLOR,
  )
  return { image, x: local.x - radius, y: local.y - radius }
}

/** The stroke's detached before/after snapshots, taken on the target layer. */
interface CommittedStrokeRasters {
  before: RasterSurface
  after: RasterSurface
}

export interface LocalStrokeRasterizer {
  /**
   * The scratch buffer stamps accumulate into (full strength, starts
   * transparent). Exposed so the live preview composites the stroke from
   * the same surface it is stamping into.
   */
  readonly scratch: RasterSurface
  /** Everything stamped into scratch so far (from the initial dab on). */
  readonly bounds: PixelRect | null
  /**
   * The closing dab: where the pointer last was, when the path since the
   * last stamp is at least half a spacing (a shorter gap is below what is
   * visible, and stamping it would only pile soft brushes up). `finish()`
   * stamps exactly this tip, and the live preview draws it over the
   * stamps, so the visible stroke reaches the pointer and a release
   * commits what was shown. Null when nothing is pending.
   */
  readonly closingTip: BrushTip | null
  /** Feed further local raster points (interpolated/stamped in order). */
  addPoints(points: Vector2[]): void
  /** The area of scratch stamped since the last call (null when unchanged). */
  takeChanges(): PixelRect | null
  /**
   * Stamp the closing dab (if any), then commit the scratch onto a detached clone of the target layer at the stroke
   * opacity. Returns the before/after snapshot pair the paint command is
   * built from. The target layer itself is never drawn into.
   */
  finish(): CommittedStrokeRasters
}

/**
 * Begin a stroke in the target's local raster space: takes the detached
 * before snapshot, prepares the scratch buffer and the stamp bitmap, places
 * the initial dab at `firstLocal` and measures stamp spacing along the path
 * from there. `contentColor` is the opaque CSS
 * color for content paint strokes; it is ignored for every other target,
 * whose stamps are always opaque white.
 */
export function beginLocalStroke(
  target: BrushTarget,
  settings: BrushSettings,
  contentColor: string,
  targetRaster: RasterSurface,
  firstLocal: Vector2,
): LocalStrokeRasterizer {
  const spacing = stampSpacing(settings, targetRaster)
  const scratch = createRasterSurface(targetRaster.width, targetRaster.height)
  const before = cloneRasterSurface(targetRaster)

  // The last input point and the path travelled since the last stamp.
  let lastInput = firstLocal
  let carried = 0
  let bounds: PixelRect | null = null
  let changes: PixelRect | null = null

  // The stamp resolves once per stroke; each dab only offsets it
  // (`-radius + local` is exactly `local - radius` in floating point).
  const tipAtOrigin = brushTipAt(target, settings, contentColor, targetRaster, { x: 0, y: 0 })
  function tipAt(local: Vector2): BrushTip {
    return { image: tipAtOrigin.image, x: tipAtOrigin.x + local.x, y: tipAtOrigin.y + local.y }
  }

  function stampAt(at: Vector2): void {
    const tip = tipAt(at)
    scratch.ctx.drawImage(tip.image, tip.x, tip.y)
    const footprint = tipBounds(tip)
    bounds = unionRects(bounds, footprint)
    changes = unionRects(changes, footprint)
  }

  function closingTip(): BrushTip | null {
    return carried * 2 >= spacing ? tipAt(lastInput) : null
  }

  stampAt(firstLocal)
  let finished = false

  return {
    scratch,
    get bounds() {
      return bounds
    },
    get closingTip() {
      return finished ? null : closingTip()
    },
    addPoints(points: Vector2[]): void {
      for (const point of points) {
        const placement = placeStamps(lastInput, point, spacing, carried)
        for (const stamp of placement.stamps) stampAt(stamp)
        carried = placement.carried
        lastInput = point
      }
    },
    takeChanges(): PixelRect | null {
      const taken = changes
      changes = null
      return taken
    },
    finish(): CommittedStrokeRasters {
      if (!finished) {
        const closing = closingTip()
        if (closing) scratch.ctx.drawImage(closing.image, closing.x, closing.y)
        finished = true
      }
      const after = cloneRasterSurface(targetRaster)
      applyStrokeComposite(after, target, scratch.canvas, settings.opacity)
      return { before, after }
    },
  }
}

/**
 * Byte-exact surface equality over the RGBA data — the no-op verdict for
 * semantic strokes (a stroke whose after equals before built nothing).
 */
export function rasterSurfacesEqual(a: RasterSurface, b: RasterSurface): boolean {
  if (a.width !== b.width || a.height !== b.height) return false
  const da = a.ctx.getImageData(0, 0, a.width, a.height).data
  const db = b.ctx.getImageData(0, 0, b.width, b.height).data
  for (let i = 0; i < da.length; i++) {
    if (da[i] !== db[i]) return false
  }
  return true
}
