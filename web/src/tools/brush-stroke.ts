// tools/brush-stroke.ts
//
// The input-agnostic local-stroke rasterizer — the ONE drawing/compositing
// implementation behind every brush stroke. Pure browser-canvas module: no
// Konva, no pointer events, no document store, no UI prefs, no active tool.
// Callers convert their input into local raster points and feed them in —
// the pointer path (composables/useBrushEngine.ts converts coalesced
// pointer events) and the semantic `sprite-paint-stroke` action both drive
// this same object, so the two paths cannot drift apart byte-wise.
//
// The rasterizer owns everything raster about a stroke:
//   - the detached `before` snapshot, taken at begin,
//   - the coverage of the pointer path (tools/brush-coverage.ts), which
//     gives the stroke the profile of a single dab,
//   - the scratch buffer holding that coverage at full strength, from the
//     dab at the press point on, so a press shows (and a click commits)
//     paint at once,
//   - the area of scratch that changed, for the live preview,
//   - the opacity-once commit onto a detached `after` clone through the
//     shared stroke-composite primitive (tools/brush-composite.ts), which
//     also gives paint / erase / reveal / hide their composite modes (every
//     scratch except content paint is opaque white — the adding/subtracting
//     distinction is a commit composite mode, not a color).

import { brushRadiusInLocalPixels, type BrushSettings, type BrushTarget } from '@/types/brush'
import { applyStrokeComposite } from '@/tools/brush-composite'
import {
  brushDab,
  createBrushCoverage,
  unionRects,
  type BrushDab,
  type PixelRect,
} from '@/tools/brush-coverage'
import { cloneRasterSurface, createRasterSurface } from '@/canvas/raster'
import type { RasterSurface, Vector2 } from '@/types/canvas'

/**
 * The scratch color for every stroke but content paint (mask reveal/hide,
 * content erase): opaque white. Only the alpha matters there; the
 * adding/subtracting distinction is applied at commit time via the
 * composite mode.
 */
const ALPHA_COLOR = 'rgba(255, 255, 255, 1)'

function strokeColor(target: BrushTarget, contentColor: string): string {
  return target.kind === 'sprite-content' && target.mode === 'paint' ? contentColor : ALPHA_COLOR
}

/**
 * The dab a click on `target` with these settings would place at `local` —
 * a click's whole effect, which the live preview shows under a hovering
 * pointer. Null when it misses the raster.
 */
export function brushDabAt(
  target: BrushTarget,
  settings: BrushSettings,
  contentColor: string,
  targetRaster: RasterSurface,
  local: Vector2,
): BrushDab | null {
  return brushDab(
    targetRaster.width,
    targetRaster.height,
    brushRadiusInLocalPixels(settings, targetRaster),
    settings.hardness,
    strokeColor(target, contentColor),
    local,
  )
}

/** The stroke's detached before/after snapshots, taken on the target layer. */
interface CommittedStrokeRasters {
  before: RasterSurface
  after: RasterSurface
}

export interface LocalStrokeRasterizer {
  /**
   * The whole stroke so far at full strength, on transparent. Exposed so
   * the live preview composites the stroke from the same surface a release
   * commits.
   */
  readonly scratch: RasterSurface
  /** The area the stroke covers so far (null: it has not touched the raster). */
  readonly bounds: PixelRect | null
  /** Continue the stroke through further local raster points, in order. */
  addPoints(points: Vector2[]): void
  /** The area of scratch that changed since the last call (null when unchanged). */
  takeChanges(): PixelRect | null
  /**
   * Commit the scratch onto a detached clone of the target layer at the
   * stroke opacity. Returns the before/after snapshot pair the paint
   * command is built from. The target layer itself is never drawn into.
   */
  finish(): CommittedStrokeRasters
}

/**
 * Begin a stroke in the target's local raster space: takes the detached
 * before snapshot, prepares the scratch buffer and places the dab at
 * `firstLocal`. `contentColor` is the opaque CSS color for content paint
 * strokes; it is ignored for every other target.
 */
export function beginLocalStroke(
  target: BrushTarget,
  settings: BrushSettings,
  contentColor: string,
  targetRaster: RasterSurface,
  firstLocal: Vector2,
): LocalStrokeRasterizer {
  const { width, height } = targetRaster
  const scratch = createRasterSurface(width, height)
  const before = cloneRasterSurface(targetRaster)
  const coverage = createBrushCoverage(
    width,
    height,
    brushRadiusInLocalPixels(settings, targetRaster),
    settings.hardness,
    strokeColor(target, contentColor),
  )

  let bounds: PixelRect | null = null
  let changes: PixelRect | null = null

  function show(changed: PixelRect | null): void {
    if (!changed) return
    coverage.write(scratch, changed)
    bounds = unionRects(bounds, changed)
    changes = unionRects(changes, changed)
  }

  show(coverage.start(firstLocal))

  return {
    scratch,
    get bounds() {
      return bounds
    },
    addPoints(points: Vector2[]): void {
      let changed: PixelRect | null = null
      for (const point of points) changed = unionRects(changed, coverage.lineTo(point))
      show(changed)
    },
    takeChanges(): PixelRect | null {
      const taken = changes
      changes = null
      return taken
    },
    finish(): CommittedStrokeRasters {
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
