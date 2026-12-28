// canvas/replaceMask.ts
//
// The change mask and the crop of a Replace or Blend redraw, both from a
// selection surface in the source sprite's own pixels: the sprite's Replace
// area (@doc docs/frontend/replace-area.md#the-area), or for Blend its alpha
// mask, the default. The backend reads the mask as is: every pixel above 0 is drawn anew as one solid area, the
// value is the paste weight (@doc docs/backend/replace.md#reading-the-change-mask).
// So the shapes the backend's tests established are built here completely
// (@doc docs/backend/replace.md#shapes-that-work):
//
// - Replace: the solid area is every pixel where the mask is above 1 % (a
//   soft fringe counts as solid, so no faint remnant of the old content
//   survives), plus a margin of 1 % of the selection box's longer side, at
//   least 3 render pixels, fading linearly to 0 outward.
// - Blend: the band around the outline (the mask's soft fringe, a 0.5 %
//   strip into the fully set core, a 3 % ring outside the outline), plus a
//   1 % fade (at least 3 render pixels) on both sides of the band. The core
//   beyond the inward fade has weight 0 and comes back exactly. Strip and
//   ring together are at least 16 render pixels wide (widened in
//   proportion below that), because the sampler redraws the mask once per
//   8 x 8 block.
//
// Replace adds the strip of kept picture all around its area
// (@doc docs/backend/replace.md#the-strip). Blend has none: it keeps the
// cut-out's core exactly.
//
// The crop is what the backend renders (@doc docs/backend/replace.md#the-extract,
// @doc docs/frontend/redraw-modes.md#the-crop):
// the shape's box (the selection box grown by the shape's outer reach) plus
// half its size on each side, the shorter side widened until the aspect is
// within 1:2 to 2:1, sized to about one megapixel by the size contract. It
// lives in the source's own frame as signed margins around its rect
// (negative inside it), so rotation and scale come from the sprite's
// transform, and a crop smaller than the sprite works. The crop stays
// inside the scene: it is clipped to the bounds of everything visible (in
// the source's frame), and when clipping breaks the aspect bound the long
// side shrinks around the shape, never cutting into it. Where the picture
// is still empty inside the crop (a scene that does not fill its bounds, a
// rotated source), the change mask is cleared, so nothing is drawn past
// the existing picture. With no scene at all, both are skipped.
//
// Pixel floors are render pixels, and the render scale depends on the crop,
// which depends on the reach: the crop is planned from the percentage reach
// first and re-planned with the floors at that scale until the reach stops
// growing. The crop's context (half the box per side) absorbs the small
// difference between the planning scale and the final one.
//
// No store access: callers pass the sprite.

import { computeDims } from '@/backend/sizes'
import { distanceTo, drawSourceMask, extendedSize, type ChangeMask } from '@/canvas/changeMask'
import { isCompositeEmpty } from '@/canvas/bounds'
import { isSceneSource } from '@/canvas/document'
import { spriteWorldTransform } from '@/canvas/geometry'
import { STRIP_PX, stripBeside } from '@/canvas/edgeStrip'
import { createRasterSurface } from '@/canvas/raster'
import type { CanvasSprite, Document, RasterSurface, SpriteMargins } from '@/types/canvas'

/** Which shape a redraw that draws anew builds. */
export type ReplaceShapeKind = 'replace' | 'blend'

/** Why a shape cannot be built for a sprite. */
export type ReplaceShapeRefusal =
  /** The mask is nowhere above 1 %: nothing to draw anew. */
  | 'empty-mask'
  /** Blend only: the mask is fully set everywhere, so it has no edge to blend. */
  | 'no-edge'

/** The user-facing reason a shape cannot be built, shared by every caller that refuses. */
export function replaceRefusalMessage(reason: ReplaceShapeRefusal): string {
  switch (reason) {
    case 'empty-mask':
      return "This sprite's mask is empty: there is nothing to draw anew"
    case 'no-edge':
      return "This sprite's mask has no edge to blend"
  }
}

/** Mask values above this (of 1) belong to the selection. */
const VISIBLE = 0.01
/** Mask values at or above this count as fully set (resample rounding absorbed). */
const FULL = 254 / 255

/** Replace's margin and both Blend fades, in % of the selection box's longer side. */
const FADE_PERCENT = 1
/** The fades' floor, in render pixels. */
const FADE_MIN_PX = 3
/** Blend's strip into the fully set core, in %. */
const BLEND_STRIP_PERCENT = 0.5
/** Blend's ring outside the outline, in %. */
const BLEND_RING_PERCENT = 3
/** Strip plus ring at least this wide, in render pixels. */
const BLEND_MIN_BAND_PX = 16

/** Context added on each side of the shape's box, as a share of the box's size. */
const CONTEXT = 0.5
/** The crop's longest side is at most this many times its shortest. */
const MAX_ASPECT = 2
/** The longest side of the reduced mask the live tint uses. */
const REDUCED_MAX_SIDE = 256
/** Scene bounds within this of a whole pixel snap to it (transform round-off). */
const SCENE_EPSILON = 1e-3
/** Re-plans of the crop with the pixel floors at the planned scale. */
const PLAN_PASSES = 3

/** The crop of a Replace or Blend redraw, in the source's own frame. */
export interface ReplaceCrop {
  kind: ReplaceShapeKind
  /** The crop as signed margins around the source's rect (negative = inside it). */
  margins: SpriteMargins
  /** The crop's size in the source's own pixels. */
  localWidth: number
  localHeight: number
  /** The render size the size contract gives the crop. */
  width: number
  height: number
  /** The selection box's longer side, in the source's own pixels. */
  selectionLonger: number
  /**
   * The area the shape can change: the selection box grown by the shape's
   * outer reach, in the source's own pixels (pixel-edge coordinates).
   */
  shapeBox: SelectionBox
}

/** A planned crop, or why there is none. */
export type ReplaceCropPlan =
  | { ok: true; crop: ReplaceCrop }
  | { ok: false; reason: ReplaceShapeRefusal }

/** A crop with its change mask at one resolution. */
interface ReplaceShape {
  crop: ReplaceCrop
  /** The change mask over the crop; at render size from `replaceShape`. */
  mask: ChangeMask
  /** Source pixels per mask pixel, horizontally and vertically. */
  sx: number
  sy: number
}

/** A built shape, or why there is none. */
export type ReplaceShapeResult =
  | { ok: true; shape: ReplaceShape }
  | { ok: false; reason: ReplaceShapeRefusal }

/** A box in the source's own pixels, in pixel-edge coordinates. */
export interface SelectionBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** What the full-mask scan finds: the selection box and whether the mask is fully set everywhere. */
export interface MaskSelection {
  /** The box of the pixels above 1 %, in pixel-edge coordinates; null when nothing is selected. */
  box: SelectionBox | null
  /** True when every mask pixel is fully set (a plain rect: no edge to blend). */
  allFull: boolean
}

/**
 * The scan per surface. An edit of a mask or of a Replace area always
 * replaces its surface (brush stroke commit, undo, redo, invert), so a surface's scan
 * never goes stale; the panel's availability, the tint and the submission
 * share one scan per mask.
 */
const selectionCache = new WeakMap<RasterSurface, MaskSelection>()

/**
 * The selection box of a mask or area (pixels above 1 %) and whether it
 * is fully set everywhere; null box when nothing is selected. Scanned
 * once per mask surface.
 */
export function maskSelection(surface: RasterSurface): MaskSelection {
  const cached = selectionCache.get(surface)
  if (cached) return cached
  const selection = scanSelection(surface)
  selectionCache.set(surface, selection)
  return selection
}

function scanSelection(maskSurface: RasterSurface): MaskSelection {
  const { width, height } = maskSurface
  const alpha = maskSurface.ctx.getImageData(0, 0, width, height).data
  const visible = Math.ceil(VISIBLE * 255)
  const full = Math.round(FULL * 255)
  let x0 = width
  let y0 = height
  let x1 = -1
  let y1 = -1
  let allFull = true
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = alpha[(y * width + x) * 4 + 3] ?? 0
      if (a < full) allFull = false
      if (a < visible) continue
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  return { box: x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 }, allFull }
}

/**
 * The bounds of everything visible in `doc`, in `source`'s own pixels: the
 * exact raster rects of the scene sources that show any pixels (an empty
 * sprite's rect is no picture), their corners mapped into the source's
 * frame. For rotated sprites the box is larger than the picture. Null when
 * nothing is visible.
 */
export function sceneBoundsInSource(doc: Document, source: CanvasSprite): SelectionBox | null {
  const toLocal = spriteWorldTransform(source).invert()
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const sprite of doc.sprites) {
    if (!isSceneSource(doc, sprite) || isCompositeEmpty(sprite.composite)) continue
    const toWorld = spriteWorldTransform(sprite)
    const { width, height } = sprite.composite
    for (const [cx, cy] of [
      [0, 0],
      [width, 0],
      [0, height],
      [width, height],
    ] as const) {
      const p = toLocal.point(toWorld.point({ x: cx, y: cy }))
      x0 = Math.min(x0, p.x)
      y0 = Math.min(y0, p.y)
      x1 = Math.max(x1, p.x)
      y1 = Math.max(y1, p.y)
    }
  }
  return x1 < x0 ? null : { x0, y0, x1, y1 }
}

/**
 * The shape's outer reach beyond the selection, in the source's own pixels,
 * at `renderPerLocal` render pixels per source pixel: Replace's margin;
 * Blend's ring plus its outer fade.
 */
function outerReach(kind: ReplaceShapeKind, longer: number, renderPerLocal: number): number {
  const fade = Math.max((FADE_PERCENT / 100) * longer, FADE_MIN_PX / renderPerLocal)
  if (kind === 'replace') return fade
  return blendWidths(longer, renderPerLocal).ring + fade
}

/** Blend's strip and ring at a resolution, widened in proportion to the 16 px floor. */
function blendWidths(longer: number, renderPerWork: number): { strip: number; ring: number } {
  const strip = (BLEND_STRIP_PERCENT / 100) * longer
  const ring = (BLEND_RING_PERCENT / 100) * longer
  const floor = BLEND_MIN_BAND_PX / renderPerWork
  const widen = strip + ring > 0 ? Math.max(1, floor / (strip + ring)) : 1
  return { strip: strip * widen, ring: ring * widen }
}

/** The integer crop rect, in the source's own pixels, around `box` grown by `reach`. */
function cropRect(
  box: SelectionBox,
  reach: number,
): { x0: number; y0: number; x1: number; y1: number } {
  const bw = box.x1 - box.x0 + 2 * reach
  const bh = box.y1 - box.y0 + 2 * reach
  let cw = bw * (1 + 2 * CONTEXT)
  let ch = bh * (1 + 2 * CONTEXT)
  if (cw > MAX_ASPECT * ch) ch = cw / MAX_ASPECT
  else if (ch > MAX_ASPECT * cw) cw = ch / MAX_ASPECT
  const cx = (box.x0 + box.x1) / 2
  const cy = (box.y0 + box.y1) / 2
  let x0 = Math.floor(cx - cw / 2)
  let x1 = Math.ceil(cx + cw / 2)
  let y0 = Math.floor(cy - ch / 2)
  let y1 = Math.ceil(cy + ch / 2)
  // Rounding outward can tip the aspect past the bound by a pixel: widen
  // the shorter side again, split around the centre.
  const w = x1 - x0
  const h = y1 - y0
  if (w > MAX_ASPECT * h) {
    const extra = Math.ceil(w / MAX_ASPECT) - h
    y0 -= Math.floor(extra / 2)
    y1 += Math.ceil(extra / 2)
  } else if (h > MAX_ASPECT * w) {
    const extra = Math.ceil(h / MAX_ASPECT) - w
    x0 -= Math.floor(extra / 2)
    x1 += Math.ceil(extra / 2)
  }
  return { x0, y0, x1, y1 }
}

/**
 * `rect` clipped to `scene` (rounded inward to whole pixels). When clipping
 * leaves a side longer than the aspect bound allows, that side shrinks
 * around `shape`'s centre, but never below the part of `shape` inside the
 * clipped rect. Unchanged when `scene` is null or the two do not overlap.
 */
function clipToScene(
  rect: SelectionBox,
  scene: SelectionBox | null,
  shape: SelectionBox,
): SelectionBox {
  if (!scene) return rect
  const x0 = Math.max(rect.x0, Math.ceil(scene.x0 - SCENE_EPSILON))
  const y0 = Math.max(rect.y0, Math.ceil(scene.y0 - SCENE_EPSILON))
  const x1 = Math.min(rect.x1, Math.floor(scene.x1 + SCENE_EPSILON))
  const y1 = Math.min(rect.y1, Math.floor(scene.y1 + SCENE_EPSILON))
  if (x1 - x0 < 1 || y1 - y0 < 1) return rect
  const [nx0, nx1] = shrinkAxis(x0, x1, y1 - y0, shape.x0, shape.x1)
  const [ny0, ny1] = shrinkAxis(y0, y1, nx1 - nx0, shape.y0, shape.y1)
  return { x0: nx0, y0: ny0, x1: nx1, y1: ny1 }
}

/**
 * One axis of `clipToScene`: the span [lo, hi] shrunk to at most
 * `MAX_ASPECT` times `other`, centred on the shape's span and kept within
 * [lo, hi], never shorter than the shape's span inside [lo, hi].
 */
function shrinkAxis(
  lo: number,
  hi: number,
  other: number,
  shapeLo: number,
  shapeHi: number,
): [number, number] {
  const limit = Math.floor(MAX_ASPECT * other)
  if (hi - lo <= limit) return [lo, hi]
  const keepLo = Math.max(lo, Math.floor(shapeLo))
  const keepHi = Math.min(hi, Math.ceil(shapeHi))
  const span = Math.max(limit, keepHi - keepLo)
  const centre = (keepLo + keepHi) / 2
  let a = Math.round(centre - span / 2)
  a = Math.min(Math.max(a, lo), hi - span)
  return [a, a + span]
}

/**
 * Plan the crop of a Replace or Blend redraw of `source`: where it lies in
 * the source's frame and the render size it gets. Refused when the mask
 * selects nothing, and for Blend when the mask has no edge.
 */
export function planReplaceCrop(
  source: CanvasSprite,
  kind: ReplaceShapeKind,
  scene: SelectionBox | null,
  selection: RasterSurface = source.mask,
): ReplaceCropPlan {
  const { box, allFull } = maskSelection(selection)
  if (!box) return { ok: false, reason: 'empty-mask' }
  if (kind === 'blend' && allFull) return { ok: false, reason: 'no-edge' }
  const longer = Math.max(box.x1 - box.x0, box.y1 - box.y0)

  // Percentage reach first (an unbounded scale ignores the pixel floors),
  // then the floors at the scale each plan gives, until the reach settles.
  const grown = (r: number): SelectionBox => ({
    x0: box.x0 - r,
    y0: box.y0 - r,
    x1: box.x1 + r,
    y1: box.y1 + r,
  })
  let reach = outerReach(kind, longer, Infinity)
  let rect = clipToScene(cropRect(box, reach), scene, grown(reach))
  let dims = computeDims(rect.x1 - rect.x0, rect.y1 - rect.y0)
  for (let pass = 0; pass < PLAN_PASSES; pass++) {
    const next = outerReach(kind, longer, dims.width / (rect.x1 - rect.x0))
    if (next <= reach) break
    reach = next
    rect = clipToScene(cropRect(box, reach), scene, grown(reach))
    dims = computeDims(rect.x1 - rect.x0, rect.y1 - rect.y0)
  }

  const contentWidth = source.content.width
  const contentHeight = source.content.height
  return {
    ok: true,
    crop: {
      kind,
      margins: {
        left: -rect.x0,
        top: -rect.y0,
        right: rect.x1 - contentWidth,
        bottom: rect.y1 - contentHeight,
      },
      localWidth: rect.x1 - rect.x0,
      localHeight: rect.y1 - rect.y0,
      width: dims.width,
      height: dims.height,
      selectionLonger: longer,
      shapeBox: grown(reach),
    },
  }
}

/**
 * Build the shape's values from `user` (the source mask over the crop,
 * row-major [0, 1], `width`×`height`). `longer` is the selection box's
 * longer side at this resolution; `renderPerWork` is render pixels per
 * pixel of this resolution, which places the pixel floors.
 */
export function buildReplaceShapeMask(
  user: Float32Array,
  width: number,
  height: number,
  kind: ReplaceShapeKind,
  longer: number,
  renderPerWork: number,
): ChangeMask {
  const n = width * height
  const visible = new Uint8Array(n)
  for (let i = 0; i < n; i++) visible[i] = (user[i] ?? 0) > VISIBLE ? 1 : 0
  const fade = Math.max((FADE_PERCENT / 100) * longer, FADE_MIN_PX / renderPerWork)
  const dOut = distanceTo(visible, 1, width, height)
  const values = new Float32Array(n)

  if (kind === 'replace') {
    for (let i = 0; i < n; i++) {
      if (visible[i]) values[i] = 1
      else {
        const d = dOut[i] ?? Infinity
        values[i] = d < fade ? 1 - d / fade : 0
      }
    }
  } else {
    const { strip, ring } = blendWidths(longer, renderPerWork)
    const full = new Uint8Array(n)
    for (let i = 0; i < n; i++) full[i] = (user[i] ?? 0) >= FULL ? 1 : 0
    const dIn = distanceTo(full, 0, width, height)
    for (let i = 0; i < n; i++) {
      if (!visible[i]) values[i] = ramp(dOut[i] ?? Infinity, ring, fade)
      else if (!full[i]) values[i] = 1
      else values[i] = ramp(dIn[i] ?? Infinity, strip, fade)
    }
  }

  let max = 0
  for (let i = 0; i < n; i++) if ((values[i] ?? 0) > max) max = values[i] ?? 0
  return {
    width,
    height,
    values,
    max,
    fullRect: false,
    margins: { left: 0, top: 0, right: 0, bottom: 0 },
  }
}

/** 1 up to `solid`, then a straight ramp down to 0 over `fade`. */
function ramp(d: number, solid: number, fade: number): number {
  if (d <= solid) return 1
  if (d < solid + fade) return 1 - (d - solid) / fade
  return 0
}

/** The strip all around `mask`'s area. */
function stripAround(mask: ChangeMask, renderPerPixel: number): Float32Array {
  const { values, width, height } = mask
  const area = new Uint8Array(values.length)
  for (let i = 0; i < area.length; i++) area[i] = (values[i] ?? 0) > 0 ? 1 : 0
  return stripBeside(area, width, height, STRIP_PX, renderPerPixel)
}

/**
 * Whether a shape gets a strip: Replace only, and only over a picture (with
 * no scene at all there is nothing to join).
 */
function hasStrip(kind: ReplaceShapeKind, scene: SelectionBox | null): boolean {
  return kind === 'replace' && scene !== null
}

/** The shape of a planned crop at `width`×`height` (render size or reduced). */
function shapeAt(
  source: CanvasSprite,
  selection: RasterSurface,
  crop: ReplaceCrop,
  width: number,
  height: number,
  withStrip: boolean,
): ReplaceShape {
  const surface = createRasterSurface(width, height)
  drawSourceMask(surface, source, crop.margins, selection)
  const rgba = surface.ctx.getImageData(0, 0, width, height).data
  const user = new Float32Array(width * height)
  for (let i = 0; i < user.length; i++) user[i] = (rgba[i * 4 + 3] ?? 0) / 255
  const full = extendedSize(source, crop.margins)
  const workPerLocal = width / full.width
  const built = buildReplaceShapeMask(
    user,
    width,
    height,
    crop.kind,
    crop.selectionLonger * workPerLocal,
    crop.width / width,
  )
  const mask = withStrip ? { ...built, strip: stripAround(built, crop.width / width) } : built
  return { crop, mask, sx: full.width / width, sy: full.height / height }
}

/**
 * The crop and the change mask at render size: what a Replace or Blend
 * submission sends once the mask is cleared where the picture is empty
 * (`clearChangeWhereEmpty`).
 */
export function replaceShape(
  source: CanvasSprite,
  kind: ReplaceShapeKind,
  scene: SelectionBox | null,
  selection: RasterSurface = source.mask,
): ReplaceShapeResult {
  const plan = planReplaceCrop(source, kind, scene, selection)
  if (!plan.ok) return plan
  const { width, height } = plan.crop
  const strip = hasStrip(kind, scene)
  return { ok: true, shape: shapeAt(source, selection, plan.crop, width, height, strip) }
}

/**
 * The same crop with its change mask on a copy reduced to at most
 * `REDUCED_MAX_SIDE` on its longest side: fast enough for a live tint. The
 * pixel floors keep their render-size meaning.
 */
export function reducedReplaceShape(
  source: CanvasSprite,
  kind: ReplaceShapeKind,
  scene: SelectionBox | null,
  selection: RasterSurface = source.mask,
): ReplaceShapeResult {
  const plan = planReplaceCrop(source, kind, scene, selection)
  if (!plan.ok) return plan
  const { localWidth, localHeight } = plan.crop
  const scale = Math.min(1, REDUCED_MAX_SIDE / Math.max(localWidth, localHeight))
  const width = Math.max(1, Math.round(localWidth * scale))
  const height = Math.max(1, Math.round(localHeight * scale))
  const strip = hasStrip(kind, scene)
  return { ok: true, shape: shapeAt(source, selection, plan.crop, width, height, strip) }
}

/**
 * `mask` with every value cleared where `extract` (the flattened picture
 * over the crop) is fully transparent, so nothing is drawn past the
 * existing picture. Unchanged when the extract is transparent everywhere:
 * with no picture at all, Replace draws into empty space. The strip is
 * cleared wherever the picture is not fully opaque, since the result is
 * opaque over it.
 */
export function clearChangeWhereEmpty(mask: ChangeMask, extract: RasterSurface): ChangeMask {
  const { width, height } = mask
  const alpha = extract.ctx.getImageData(0, 0, width, height).data
  const values = new Float32Array(mask.values)
  const strip = mask.strip && new Float32Array(mask.strip)
  let painted = false
  let max = 0
  for (let i = 0; i < values.length; i++) {
    if ((alpha[i * 4 + 3] ?? 0) === 0) values[i] = 0
    else painted = true
    if (strip && (alpha[i * 4 + 3] ?? 0) < 255) strip[i] = 0
    if ((values[i] ?? 0) > max) max = values[i] ?? 0
  }
  const cleared = painted ? { ...mask, values, max } : mask
  return strip ? { ...cleared, strip } : cleared
}
