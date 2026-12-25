// canvas/render.ts
//
// Scene rendering: one spec-driven renderer behind export flattening, redraw
// extraction, flatten-in-place, and the Magic Mask scope composite. The
// public operations are thin wrappers that compute bounds/dimensions and
// build a SceneRenderSpec; the shared renderer draws the spec's scene
// sources — the visible, non-transient sprites in z-order (optionally below
// a frame sprite), via the shared selectors (canvas/document.ts) — with the
// shared Konva-backed world matrices (canvas/geometry.ts; the same T·R·S·Sk
// order the live WorldSpriteNode rendering uses), `globalAlpha = opacity`,
// and the sprite's effects filter (canvas/effects.ts — the same filter the
// stage node applies), then resets the canvas state. Pure module: no store
// access.
// (@doc docs/frontend/canvas-operations.md#the-shared-scene-renderer)
// (@doc docs/frontend/sprite-effects.md#rendering)
//
// Alongside the scene renderer sits the focused single-sprite export
// operation (`renderSpriteForExport`): it is not a scene render — it draws
// exactly one existing composite at its opacity and effects, regardless of
// visibility/status, for the sprites panel's per-sprite PNG download.

import Konva from 'konva'
import { computeDims, type Dimensions } from '@/backend/sizes'
import type {
  CanvasSprite,
  Document,
  RasterSurface,
  SpriteId,
  SpriteMargins,
  WorldBounds,
} from '@/types/canvas'
import { createRasterSurface } from '@/canvas/raster'
import { sceneSources, sceneSourcesBelowFrame } from '@/canvas/document'
import { applyEffectsFilter, transformPixelScale } from '@/canvas/effects'
import { spriteWorldTransform } from '@/canvas/geometry'
import { selectedSpriteBounds, visibleContentBounds } from '@/canvas/bounds'
import { NO_MARGINS, extendedSize } from '@/canvas/changeMask'

/**
 * The world→output mapping applied before every sprite's world matrix —
 * one of the four destination spaces scene rendering supports:
 *
 * - `world`: world offset plus uniform scale (the flattened variants pan
 *   content by the negative of its origin and may upscale to a 1MP floor).
 * - `worldRect`: an arbitrary world rectangle mapped onto the output with
 *   per-axis scaling (selection redraw, scope composite).
 * - `spriteLocal`: a source sprite's local space through its inverse world
 *   transform, scaled so the sprite's own rect, with signed `margins`
 *   applied when given, fills the output (the flattened-clip extracts; the
 *   margins are a redraw extended to fit its band, the crop of a Replace
 *   or Blend redraw, which may lie inside the rect, or the render rect of
 *   an Expand, which lies outside it).
 */
type SceneDestination =
  | { kind: 'world'; offsetX: number; offsetY: number; scale: number }
  | { kind: 'worldRect'; rect: WorldBounds; scaleX: number; scaleY: number }
  | { kind: 'spriteLocal'; sourceSpriteId: SpriteId; margins?: SpriteMargins }

/**
 * One scene render: which sprites draw, where world space lands in the
 * output, and the output's pixel dimensions and smoothing policy. Every
 * sprite draws at its own opacity with its effects (no other mode has a
 * consumer). `frameSpriteId` restricts sources to the scene sources
 * strictly below that sprite (Magic Mask scope); otherwise every scene
 * source draws. Sources resolve (and throw) before any output is created.
 */
interface SceneRenderSpec {
  doc: Document
  frameSpriteId?: SpriteId
  /** Restricts the drawn sources to these ids (still scene sources, still z-order). */
  onlyIds?: ReadonlySet<SpriteId>
  destination: SceneDestination
  width: number
  height: number
  smoothingQuality?: ImageSmoothingQuality | undefined
}

/**
 * The destination's pre-matrix: composed with each sprite's fresh
 * Konva-backed world matrix (`pre · world`) so a sprite-local point lands
 * where it appears in the output. Fresh instance, only ever read (copied
 * per sprite) — a mutable transform is never shared.
 */
function sceneDestinationTransform(spec: SceneRenderSpec): Konva.Transform {
  switch (spec.destination.kind) {
    case 'world': {
      const { offsetX, offsetY, scale } = spec.destination
      return new Konva.Transform([scale, 0, 0, scale, offsetX * scale, offsetY * scale])
    }
    case 'worldRect': {
      const { rect, scaleX, scaleY } = spec.destination
      return new Konva.Transform([scaleX, 0, 0, scaleY, -rect.x * scaleX, -rect.y * scaleY])
    }
    case 'spriteLocal': {
      const { sourceSpriteId, margins = NO_MARGINS } = spec.destination
      const source = spec.doc.sprites.find((o) => o.id === sourceSpriteId)
      if (!source) throw new Error('renderScene: source sprite not found in this document')
      const full = extendedSize(source, margins)
      const scaleX = spec.width / Math.max(1, full.width)
      const scaleY = spec.height / Math.max(1, full.height)
      return new Konva.Transform([
        scaleX,
        0,
        0,
        scaleY,
        margins.left * scaleX,
        margins.top * scaleY,
      ]).multiply(spriteWorldTransform(source).invert())
    }
  }
}

/**
 * Clip to the output-pixel box the sprite's filtered draw can reach, so the
 * filter only processes those pixels. The box is the axis-aligned bounds
 * of the sprite's rect under the context's current matrix, grown by three
 * times the blur radius in output pixels (the reach of the canvas blur
 * kernel) plus a few pixels, and snapped outward to whole pixels so the
 * clip edge itself is never antialiased. The matrix is kept as it was.
 */
function clipToFilteredSprite(ctx: CanvasRenderingContext2D, sprite: CanvasSprite): void {
  const matrix = ctx.getTransform()
  const { width, height } = sprite.composite
  const corners = [
    matrix.transformPoint({ x: 0, y: 0 }),
    matrix.transformPoint({ x: width, y: 0 }),
    matrix.transformPoint({ x: 0, y: height }),
    matrix.transformPoint({ x: width, y: height }),
  ]
  const reach = 3 * sprite.effects.blur * transformPixelScale(matrix) + 4
  const left = Math.floor(Math.min(...corners.map((p) => p.x)) - reach)
  const top = Math.floor(Math.min(...corners.map((p) => p.y)) - reach)
  const right = Math.ceil(Math.max(...corners.map((p) => p.x)) + reach)
  const bottom = Math.ceil(Math.max(...corners.map((p) => p.y)) + reach)
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.beginPath()
  ctx.rect(left, top, right - left, bottom - top)
  ctx.clip()
  ctx.setTransform(matrix)
}

/**
 * Draw the spec's scene sources (visible, non-transient sprites in z-order,
 * below `frameSpriteId` when given) into a fresh surface at the spec's
 * dimensions. Every sprite draws with its shared world matrix composed
 * after the destination's pre-matrix, `globalAlpha = opacity`, and its
 * effects filter (blur scaled by that matrix, so the radius stays
 * sprite-local); transform, alpha, filter, and composite operation are
 * reset afterwards, and the
 * result is marked dirty. Smoothing is set only when the spec asks for it —
 * operations that never set a quality keep their default.
 */
function renderScene(spec: SceneRenderSpec): RasterSurface {
  const scoped =
    spec.frameSpriteId === undefined
      ? sceneSources(spec.doc)
      : sceneSourcesBelowFrame(spec.doc, spec.frameSpriteId)
  const { onlyIds } = spec
  const sources = onlyIds ? scoped.filter((sprite) => onlyIds.has(sprite.id)) : scoped
  const destination = sceneDestinationTransform(spec)
  const output = createRasterSurface(spec.width, spec.height)
  if (spec.smoothingQuality) output.ctx.imageSmoothingQuality = spec.smoothingQuality

  for (const sprite of sources) {
    output.ctx.globalAlpha = sprite.opacity
    const [a, b, c, d, e, f] = destination.copy().multiply(spriteWorldTransform(sprite)).getMatrix()
    output.ctx.setTransform(a ?? 1, b ?? 0, c ?? 0, d ?? 1, e ?? 0, f ?? 0)
    const filtered = applyEffectsFilter(output.ctx, sprite.effects)
    if (filtered) {
      // A canvas filter processes the whole clip region, not just the drawn
      // image: unclipped, every filtered sprite costs the full output area.
      output.ctx.save()
      clipToFilteredSprite(output.ctx, sprite)
      output.ctx.drawImage(sprite.composite.canvas, 0, 0)
      output.ctx.restore()
      // The filter was set before the save, so the restore keeps it.
      output.ctx.filter = 'none'
    } else {
      output.ctx.drawImage(sprite.composite.canvas, 0, 0)
    }
  }

  output.ctx.setTransform(1, 0, 0, 1, 0, 0)
  output.ctx.globalAlpha = 1
  output.ctx.globalCompositeOperation = 'source-over'
  output.markDirty()
  return output
}

/**
 * Single-sprite PNG export: one fresh surface at the sprite's own composite
 * dimensions with the composite drawn at its opacity and with its effects
 * (a blur halo past the raster rect is clipped). Deliberately NOT a scene render: it draws exactly one
 * existing composite regardless of visibility or status, excludes
 * neighbors, and therefore preserves the sprites panel's hidden/pending
 * download behavior — it never resolves scene sources, never uses
 * `renderScene`, and never goes through `extractFlattenedClipNative`.
 */
export function renderSpriteForExport(sprite: CanvasSprite): RasterSurface {
  const output = createRasterSurface(sprite.composite.width, sprite.composite.height)
  output.ctx.globalAlpha = sprite.opacity
  const filtered = applyEffectsFilter(output.ctx, sprite.effects)
  output.ctx.drawImage(sprite.composite.canvas, 0, 0)
  if (filtered) output.ctx.filter = 'none'
  output.ctx.globalAlpha = 1
  output.markDirty()
  return output
}

/**
 * Composite every scene source (visible, non-transient sprite) in z-order
 * into a single RasterSurface at `canvasSettings.canvasWidth ×
 * canvasHeight`.
 */
export function flattenDocument(doc: Document): RasterSurface {
  const { canvasWidth, canvasHeight } = doc.canvasSettings
  return renderScene({
    doc,
    destination: { kind: 'world', offsetX: 0, offsetY: 0, scale: 1 },
    width: canvasWidth,
    height: canvasHeight,
  })
}

/** Lower bound on the fitted export's resolution, in pixels (≥1MP per @doc docs/requirements.md#export). */
const MIN_EXPORT_PIXELS = 1_000_000
/** Chromium's largest canvas area (16384²); past it a canvas neither draws nor encodes. */
const MAX_CANVAS_PIXELS = 16_384 * 16_384
/** Chromium's longest canvas side. */
const MAX_CANVAS_SIDE = 32_767

/**
 * The fitted flatten's world scale and pixel size for content `bounds`:
 * upscaled to the 1MP floor (ceil rounding, so it can't land under it),
 * downscaled past the browser's canvas limits (floor rounding, so it can't
 * land over them), otherwise 1:1.
 */
export function fittedFlattenSize(bounds: WorldBounds): {
  scale: number
  width: number
  height: number
} {
  let scale = 1
  if (bounds.width * bounds.height < MIN_EXPORT_PIXELS) {
    scale = Math.sqrt(MIN_EXPORT_PIXELS / (bounds.width * bounds.height))
  }
  const width = Math.ceil(bounds.width * scale)
  const height = Math.ceil(bounds.height * scale)
  const fit = Math.min(
    1,
    Math.sqrt(MAX_CANVAS_PIXELS / (width * height)),
    MAX_CANVAS_SIDE / width,
    MAX_CANVAS_SIDE / height,
  )
  if (fit >= 1) return { scale, width, height }
  const capped = scale * fit
  return {
    scale: capped,
    width: Math.max(1, Math.floor(bounds.width * capped)),
    height: Math.max(1, Math.floor(bounds.height * capped)),
  }
}

/**
 * Export counterpart of `flattenDocument` that sizes the surface to the
 * content instead of the configured canvas dimensions: the union bounds of
 * every scene source (`visibleContentBounds`). Sprites
 * outside the canvas frame are included and nothing is clipped, so the
 * picture contains exactly what the user sees of the sprite stack, edge to
 * edge.
 *
 * Frames below `MIN_EXPORT_PIXELS` are uniformly upscaled (aspect-preserving)
 * so the export is always at least 1MP; frames past the browser's canvas
 * limits (`MAX_CANVAS_PIXELS`, `MAX_CANVAS_SIDE`) are uniformly downscaled
 * to fit, since a larger canvas cannot be encoded at all. With nothing
 * visible, falls back to the configured canvas size (a blank frame) rather
 * than a degenerate 1×1 surface.
 */
export function flattenDocumentFitted(doc: Document): RasterSurface {
  const bounds = visibleContentBounds(doc)
  if (!bounds) return flattenDocument(doc)
  const { scale, width, height } = fittedFlattenSize(bounds)
  return renderScene({
    doc,
    destination: { kind: 'world', offsetX: -bounds.x, offsetY: -bounds.y, scale },
    width,
    height,
    smoothingQuality: scale !== 1 ? 'high' : undefined,
  })
}

/** The project cover's resolution, in pixels. */
const COVER_PIXELS = 1_000_000

/**
 * The project file's cover: the same picture as `flattenDocumentFitted`
 * (content bounds, nothing clipped), uniformly scaled up or down to about
 * `COVER_PIXELS`, so its cost stays fixed however large the document
 * grows. With nothing visible, the blank frame at the configured canvas
 * size, as for the fitted flatten.
 */
export function flattenDocumentCover(doc: Document): RasterSurface {
  const bounds = visibleContentBounds(doc)
  if (!bounds) return flattenDocument(doc)
  const scale = Math.sqrt(COVER_PIXELS / (bounds.width * bounds.height))
  return renderScene({
    doc,
    destination: { kind: 'world', offsetX: -bounds.x, offsetY: -bounds.y, scale },
    width: Math.max(1, Math.round(bounds.width * scale)),
    height: Math.max(1, Math.round(bounds.height * scale)),
    smoothingQuality: 'high',
  })
}

/**
 * Redraw counterpart of `flattenDocument`: the same scene-source composite
 * pass, but rendered in the SOURCE sprite's local space instead of
 * canvas space, sized through the generation size contract (`computeDims` —
 * the source's aspect at ~1MP, /64-aligned inside the 0.2–5.0 MP window) so
 * the extract is directly submittable to the backend. The source's own rect
 * (with signed `margins` applied: grown for a redraw extended to fit its
 * band, the crop of a Replace or Blend redraw) maps exactly onto the
 * surface bounds; other sprites' content spilling in around it is
 * clipped by those bounds — expected.
 *
 * So the extract reads as "what the user currently sees inside the source's
 * footprint", flattened across whatever is visible there — the input the
 * backend's redraw job repaints into a high-fidelity version.
 */
export function extractFlattenedClip(
  doc: Document,
  sourceSpriteId: SpriteId,
  margins: SpriteMargins = NO_MARGINS,
): RasterSurface {
  const source = doc.sprites.find((o) => o.id === sourceSpriteId)
  if (!source) throw new Error('extractFlattenedClip: source sprite not found in this document')
  const full = extendedSize(source, margins)
  const { width, height } = computeDims(full.width, full.height)
  return renderScene({
    doc,
    destination: { kind: 'spriteLocal', sourceSpriteId, margins },
    width,
    height,
  })
}

/**
 * Sized variant of `extractFlattenedClip`: the same scene render in the
 * SOURCE sprite's local space over its rect with signed `margins` applied
 * (fractional margins allowed), but at an explicit `size` the caller has
 * already planned instead of the size contract's pick. An Expand renders
 * its render rect this way, at the planner's size, so the uniform scale
 * and the grid it planned hold exactly.
 */
export function extractFlattenedClipSized(
  doc: Document,
  sourceSpriteId: SpriteId,
  margins: SpriteMargins,
  size: Dimensions,
): RasterSurface {
  if (!doc.sprites.some((o) => o.id === sourceSpriteId)) {
    throw new Error('extractFlattenedClipSized: source sprite not found in this document')
  }
  return renderScene({
    doc,
    destination: { kind: 'spriteLocal', sourceSpriteId, margins },
    width: Math.max(1, Math.round(size.width)),
    height: Math.max(1, Math.round(size.height)),
  })
}

/**
 * In-place variant of `extractFlattenedClip` for the flatten command: the
 * same scene-source composite pass rendered in the SOURCE sprite's
 * local space, but sized exactly `source.content.width ×
 * source.content.height` — the sprite's own native resolution, no
 * `nativeSizeForBbox` resample. The output is in the source's local space
 * and the source's rect maps exactly onto the surface bounds (scale 1:1),
 * so the sprite's transform needs no adjustment after its content is
 * swapped for this extract.
 */
export function extractFlattenedClipNative(doc: Document, sourceSpriteId: SpriteId): RasterSurface {
  const source = doc.sprites.find((o) => o.id === sourceSpriteId)
  if (!source) {
    throw new Error('extractFlattenedClipNative: source sprite not found in this document')
  }
  return renderScene({
    doc,
    destination: { kind: 'spriteLocal', sourceSpriteId },
    width: source.content.width,
    height: source.content.height,
  })
}

/**
 * Rect variant of `extractFlattenedClip` backing the multi-selection
 * (selection-bbox) redraw: the same scene-source composite pass,
 * rendered in `rect`'s local space — the world→surface mapping is
 * `translate(-rect.origin) ∘ per-axis-scale`, composed per sprite with the
 * shared Konva-backed world matrices and the opacity-and-effects
 * discipline. Sized through the generation size contract
 * (`computeDims` — the rect's aspect at ~1MP, /64-aligned) so the extract is
 * directly submittable to the backend; anything drawn outside the surface
 * bounds is clipped. An empty rect (or one covering nothing visible) yields
 * a blank surface — callers gate on the selection bounds before extracting.
 */
export function extractFlattenedClipInRect(doc: Document, rect: WorldBounds): RasterSurface {
  const { width, height } = computeDims(rect.width, rect.height)
  return renderScene({
    doc,
    destination: {
      kind: 'worldRect',
      rect,
      scaleX: width / Math.max(1, rect.width),
      scaleY: height / Math.max(1, rect.height),
    },
    width,
    height,
  })
}

/**
 * Merge counterpart of `extractFlattenedClipInRect`: rasterizes ONLY the
 * named sprites (neighbors are not baked in) into `rect`'s local space,
 * sized through the generation size contract (`computeDims` — the rect's
 * aspect at ~1MP, /64-aligned) with high smoothing. Each sprite draws at
 * its opacity and with its effects, z-order preserved, so the result
 * looks like the selection did on its own.
 */
export function renderSelectionMerge(
  doc: Document,
  ids: ReadonlySet<SpriteId>,
  rect: WorldBounds,
): RasterSurface {
  const { width, height } = computeDims(rect.width, rect.height)
  return renderScene({
    doc,
    onlyIds: ids,
    destination: {
      kind: 'worldRect',
      rect,
      scaleX: width / Math.max(1, rect.width),
      scaleY: height / Math.max(1, rect.height),
    },
    width,
    height,
    smoothingQuality: 'high',
  })
}

/** Longest side of the clipboard image, in pixels. */
const CLIPBOARD_IMAGE_MAX_SIDE = 4096

/**
 * The image other applications receive when sprites are copied
 * (@doc docs/frontend/clipboard.md#what-a-copy-writes): the named scene
 * sources over the smallest world rect containing their rasters, drawn as
 * the canvas shows them (opacity, effects, rotation, z-order). The pixel
 * density is the sharpest named sprite's own, so a single unscaled sprite
 * copies at its native resolution; the longest side is capped at
 * CLIPBOARD_IMAGE_MAX_SIDE. Null when none of them is a scene source.
 */
export function renderClipboardImage(
  doc: Document,
  ids: ReadonlySet<SpriteId>,
): RasterSurface | null {
  const rect = selectedSpriteBounds(doc, ids)
  if (!rect) return null
  let density = 0
  for (const sprite of doc.sprites) {
    if (!ids.has(sprite.id)) continue
    const { scaleX, scaleY } = sprite.transform
    density = Math.max(density, 1 / Math.max(1e-6, Math.min(Math.abs(scaleX), Math.abs(scaleY))))
  }
  const longest = Math.max(rect.width, rect.height) * density
  if (longest > CLIPBOARD_IMAGE_MAX_SIDE) density *= CLIPBOARD_IMAGE_MAX_SIDE / longest
  const width = Math.max(1, Math.round(rect.width * density))
  const height = Math.max(1, Math.round(rect.height * density))
  return renderScene({
    doc,
    onlyIds: ids,
    destination: {
      kind: 'worldRect',
      rect,
      scaleX: width / Math.max(1e-6, rect.width),
      scaleY: height / Math.max(1e-6, rect.height),
    },
    width,
    height,
    smoothingQuality: 'high',
  })
}

/** Target area, in pixels, of the Magic Mask scope composite. */
const SCOPE_TARGET_PIXELS = 1_000_000

/**
 * The Magic Mask scope composite: the scene sources below `frameSpriteId`
 * in z-order (the shared below-frame selector — the exact set the
 * flattened cut-out later draws), clipped to the frame's world rect, uniformly
 * scaled (aspect preserved, both up- and downscale allowed, high smoothing)
 * so the surface is ~1MP. The frame sprite itself is excluded — it is empty.
 * The rect→surface mapping is `translate(-rect.origin) ∘ uniform-scale`,
 * composed per sprite with the shared Konva-backed world matrices and
 * the opacity-and-effects discipline the live rendering and the flattened-clip extracts use;
 * anything drawn outside the surface bounds is clipped.
 * Throws when the frame sprite doesn't resolve (callers own session error
 * paths).
 */
export function renderScopeComposite(
  doc: Document,
  frame: WorldBounds,
  frameSpriteId: SpriteId,
): RasterSurface {
  const area = Math.max(1, frame.width * frame.height)
  const scale = Math.sqrt(SCOPE_TARGET_PIXELS / area)
  return renderScene({
    doc,
    frameSpriteId,
    destination: { kind: 'worldRect', rect: frame, scaleX: scale, scaleY: scale },
    width: Math.max(1, Math.ceil(frame.width * scale)),
    height: Math.max(1, Math.ceil(frame.height * scale)),
    smoothingQuality: 'high',
  })
}

/**
 * The Magic Mask cut-out source: the same scene sources below `frameSpriteId`
 * as the scope composite, rendered in the TARGET sprite's local space at
 * the target's native size (`content.width × content.height`, high
 * smoothing) — the flattened picture as the target's own pixels. The target
 * is the adopted sprite (which is itself below the frame and draws) or the
 * transient frame sprite (empty, excluded as a source). Anything outside
 * the target's rect is clipped. Throws when either sprite doesn't resolve.
 */
export function renderScopeInSpriteSpace(
  doc: Document,
  frameSpriteId: SpriteId,
  targetSpriteId: SpriteId,
): RasterSurface {
  const target = doc.sprites.find((o) => o.id === targetSpriteId)
  if (!target) throw new Error('renderScopeInSpriteSpace: target sprite not found')
  return renderScene({
    doc,
    frameSpriteId,
    destination: { kind: 'spriteLocal', sourceSpriteId: targetSpriteId },
    width: Math.max(1, target.content.width),
    height: Math.max(1, target.content.height),
    smoothingQuality: 'high',
  })
}
