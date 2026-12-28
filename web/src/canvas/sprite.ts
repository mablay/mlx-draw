// canvas/sprite.ts
//
// Sprite construction: the generic triplet→sprite assembler, deep-clone
// duplication, the per-sprite layer-triplet factory, the empty sprite, the
// text box, and the pending-sprite builders the generation submits use
// (text-to-image, single-source redraw, Replace and Blend, Expand,
// selection-bbox redraw). Pure
// module: no store access — callers own document insertion, command
// wiring, and the job lifecycle.
// (@doc docs/frontend/canvas-operations.md#sprite-construction)

import {
  type CanvasSprite,
  type CanvasSpriteTriplet,
  type GenerationJob,
  type GenerationProvenance,
  type RasterSurface,
  type SpriteEffects,
  type SpriteId,
  type SpriteMargins,
  type SpriteProvenance,
  type SpriteStatus,
  type SpriteText,
  type Transform,
  type WorldBounds,
} from '@/types/canvas'
import {
  cloneRasterSurface,
  compositeThroughMask,
  createOpaqueMask,
  createPlaceholderRaster,
  createRasterSurface,
} from '@/canvas/raster'
import {
  NO_MARGINS,
  changesPixel,
  drawSourceMask,
  extendedSize,
  raiseAlphaTo,
  raiseAlphaToOpaqueWhereChanged,
  type ChangeMask,
} from '@/canvas/changeMask'
import { spriteWorldTransform } from '@/canvas/geometry'
import type { ExpandPlan } from '@/canvas/expandPlan'
import type { ReplaceShapeKind } from '@/canvas/replaceMask'
import { randomUuid } from '@/lib/uuid'
import { neutralEffects } from '@/canvas/effects'
import { renderTextInto } from '@/canvas/text'

function newSpriteId(): SpriteId {
  return randomUuid() as SpriteId
}

/**
 * A layer triplet plus everything that is not pixels: the full explicit
 * input of `assembleSprite`. Construction sites build the triplet (the
 * factory guarantees a correct composite for fresh surfaces; painting
 * after the factory re-runs the compositing primitive) and hand the
 * metadata over verbatim.
 */
export interface SpriteAssembly {
  id: SpriteId
  name: string | null
  transform: Transform
  opacity: number
  /** Copied into the sprite; omitted means neutral (@doc docs/frontend/sprite-effects.md#model). */
  effects?: SpriteEffects
  /** Copied into the sprite; omitted means a plain sprite (@doc docs/frontend/text-boxes.md#model). */
  text?: SpriteText | null
  visible: boolean
  status: SpriteStatus
  provenance: SpriteProvenance | null
}

/**
 * The generic sprite assembler: one CanvasSprite from an explicit layer
 * triplet plus its metadata — the single construction literal every
 * sprite goes through (seed, empty, frame, import, deserialization,
 * cut-outs, pending, clones). Trusts the given triplet as-is: the caller
 * owns triplet correctness, so the composite is never recomposited here
 * (clones rely on that).
 */
export function assembleSprite(triplet: CanvasSpriteTriplet, meta: SpriteAssembly): CanvasSprite {
  return {
    id: meta.id,
    name: meta.name,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: meta.transform,
    opacity: meta.opacity,
    effects: meta.effects ? { ...meta.effects } : neutralEffects(),
    text: meta.text ? { ...meta.text } : null,
    visible: meta.visible,
    status: meta.status,
    provenance: meta.provenance,
  }
}

export function createCanvasSpriteTriplet(width: number, height: number): CanvasSpriteTriplet {
  const content = createRasterSurface(width, height)
  // Pre-filled opaque white so newly-created sprites are fully revealed —
  // compositing transparent-through-transparent leaves the composite fully
  // transparent, which would make a freshly-imported image invisible until
  // the user paints a reveal stroke.
  const mask = createOpaqueMask(width, height)
  // Initial composite = content (mask is all-white, so content-through-mask
  // is a plain content draw).
  const composite = compositeThroughMask(content, mask)
  return { content, mask, composite }
}

/**
 * Deep-clone duplication: a new sprite with a new id, idle status, the
 * source's metadata copied (name, transform, opacity, effects, text,
 * visibility, provenance), and three independent deep-cloned surfaces. The duplicate's
 * composite is cloned as-is, never recomputed from the cloned content/mask
 * pair.
 */
export function cloneSprite(source: CanvasSprite): CanvasSprite {
  return assembleSprite(
    {
      content: cloneRasterSurface(source.content),
      mask: cloneRasterSurface(source.mask),
      composite: cloneRasterSurface(source.composite),
    },
    {
      id: newSpriteId(),
      name: source.name,
      transform: { ...source.transform },
      opacity: source.opacity,
      effects: source.effects,
      text: source.text,
      visible: source.visible,
      status: { kind: 'idle' },
      provenance: source.provenance ? { ...source.provenance } : null,
    },
  )
}

// ---------------------------------------------------------------------------
// Empty sprite — a paint target that isn't clipped to an existing sprite
// ---------------------------------------------------------------------------

/**
 * Lets the user start a fresh, fully-transparent sprite whose native size
 * targets ~1MP at the placed bbox's aspect ratio (@doc docs/requirements.md#domain-model) instead
 * of being confined to an existing sprite's
 * bounds. This is what makes it possible to paint a stroke that crosses
 * several existing sprites without being clipped by any single one of them.
 *
 * Purely local: no generation job, no pending state — idle immediately, and
 * `provenance` is null (hand-authored, not generated), same as any other
 * manually-painted sprite. A freshly-created canvas is already all-zero
 * (fully transparent), so no explicit clear step is needed.
 */
export function createEmptySprite(
  nativeWidth: number,
  nativeHeight: number,
  transform: Transform,
): CanvasSprite {
  return assembleSprite(createCanvasSpriteTriplet(nativeWidth, nativeHeight), {
    id: newSpriteId(),
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

/**
 * A text box: a sprite whose content raster is rendered from its text
 * record (@doc docs/frontend/text-boxes.md#model). Built through the triplet
 * factory, so the mask is opaque and the composite is the rendered text.
 * The caller must have waited for the text's font (canvas/fonts.ts).
 */
export function createTextSprite(
  nativeWidth: number,
  nativeHeight: number,
  transform: Transform,
  text: SpriteText,
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(nativeWidth, nativeHeight)
  renderTextInto(triplet.content, text)
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: newSpriteId(),
    name: null,
    transform,
    opacity: 1,
    text,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

/**
 * An empty sprite covering exactly the source's rect on the canvas: the
 * source's position and rotation kept, its scale multiplied per-axis by the
 * source-raster→native factors so the world size (and any flip) matches,
 * while the raster itself has its own native size (the caller passes the
 * ~1MP-by-aspect dims for the source's world size). The sketch-over-then-
 * redraw workflow paints on it without touching the source.
 */
export function createEmptySpriteOver(
  source: CanvasSprite,
  nativeWidth: number,
  nativeHeight: number,
): CanvasSprite {
  return createEmptySprite(nativeWidth, nativeHeight, {
    x: source.transform.x,
    y: source.transform.y,
    scaleX: source.transform.scaleX * (source.content.width / nativeWidth),
    scaleY: source.transform.scaleY * (source.content.height / nativeHeight),
    rotation: source.transform.rotation,
  })
}

// ---------------------------------------------------------------------------
// Pending sprite builders
// ---------------------------------------------------------------------------

/**
 * The source-fitting transform both single-source pending variants share:
 * the source's position and rotation kept, its scale multiplied per-axis by
 * the source-raster→target-dims factors that invert the size contract's
 * /64 resample — including its rounding — so the pending sprite's rect on
 * canvas is identical to the source's until the final frame maps 1:1 onto
 * the target dims. The Replace and Blend tint places its reduced mask with
 * it, so the tint lies exactly where the result sprite will.
 */
export function sourceFittingTransform(
  source: CanvasSprite,
  width: number,
  height: number,
  margins: SpriteMargins = NO_MARGINS,
): Transform {
  // With signed margins applied, the rect's top-left is the source's local
  // point (−left, −top), placed in the world through the source's own
  // transform (a negative margin moves it inside the source's rect).
  const origin =
    margins.left === 0 && margins.top === 0
      ? { x: source.transform.x, y: source.transform.y }
      : spriteWorldTransform(source).point({ x: -margins.left, y: -margins.top })
  const full = extendedSize(source, margins)
  return {
    x: origin.x,
    y: origin.y,
    scaleX: source.transform.scaleX * (full.width / width),
    scaleY: source.transform.scaleY * (full.height / height),
    rotation: source.transform.rotation,
  }
}

/**
 * The one pending-sprite construction path all three submits share: paint
 * hooks fill a factory triplet at the declared dims, the composite is
 * rebuilt in place from the painted content/mask pair, and the sprite is
 * assembled with the pending status, the job id, and the variant's
 * provenance. Fresh surfaces only — a pending sprite has no stage
 * dependencies yet.
 */
function buildPendingSpriteFromTriplet(
  triplet: CanvasSpriteTriplet,
  transform: Transform,
  jobId: GenerationJob['id'],
  provenance: GenerationProvenance | null,
): CanvasSprite {
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: newSpriteId(),
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'pending', jobId },
    provenance,
  })
}

/**
 * Pending triplet for a generate result, at the declared generation dims
 * (from the size contract, not the source's raw raster size). Content is
 * the source-content placeholder; the mask is the factory's opaque default
 * (nothing clipped); the transform rescales the source's per-axis via
 * `sourceFittingTransform`; provenance is null.
 */
export function buildPendingSprite(
  source: CanvasSprite,
  dims: { width: number; height: number },
  jobId: GenerationJob['id'],
): CanvasSprite {
  const { width, height } = dims
  const triplet = createCanvasSpriteTriplet(width, height)
  const placeholder = createPlaceholderRaster(source.content)
  triplet.content.ctx.drawImage(placeholder.canvas, 0, 0, width, height)
  triplet.content.markDirty()
  return buildPendingSpriteFromTriplet(
    triplet,
    sourceFittingTransform(source, width, height),
    jobId,
    null,
  )
}

/**
 * Pending triplet for a redraw result. Dims stay fixed at the extract's
 * W×H for the whole lifecycle — preview frames and the final bitmap arrive
 * 1:1 at those dims (the extract is sized through the size contract), and
 * are drawn scaled into these surfaces as a safety net.
 * `mask` is a scaled clone of the source's alpha mask (NOT the all-white
 * triplet default), raised to the change mask where one is given, so the
 * result shows the object plus the band: the clipping happens app-side
 * through `recomposite` when frames land via `setSpriteContent`.
 *
 * With `margins` (a redraw extended to fit its band) the rect is the
 * source's grown by them: the mask sits at their offset and the transform's
 * origin moves out, so the result is larger than the source while every
 * source pixel keeps its place on the canvas.
 *
 * The transform rescales the source's transform per-axis so the extract
 * maps back exactly onto the source's on-canvas rect. The extract is the
 * source rect resampled to the size contract's dims, so reusing the source
 * transform verbatim only fits when the source content is already at those
 * dims; the per-axis factors invert the resample — including its rounding
 * — for every other size.
 */
export function buildRedrawPendingSprite(
  source: CanvasSprite,
  jobId: GenerationJob['id'],
  extract: RasterSurface,
  provenance: GenerationProvenance,
  changeMask?: ChangeMask,
  margins: SpriteMargins = NO_MARGINS,
): CanvasSprite {
  const { width, height } = extract
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.drawImage(createPlaceholderRaster(extract).canvas, 0, 0)
  triplet.content.markDirty()
  // The factory's opaque white is cleared first: the scaled source mask
  // replaces the default, it does not multiply with it.
  drawSourceMask(triplet.mask, source, margins)
  triplet.mask.markDirty()
  if (changeMask) raiseAlphaTo(triplet.mask, changeMask)
  return buildPendingSpriteFromTriplet(
    triplet,
    sourceFittingTransform(source, width, height, margins),
    jobId,
    provenance,
  )
}

/**
 * Pending triplet for a Replace or Blend result
 * (@doc docs/backend/replace.md#the-extract): it covers the crop, given as
 * signed margins around the source's rect, in the source's own frame
 * (position, rotation and scale from its transform). Its mask is opaque
 * wherever the change mask or its strip is above 0, because the backend's
 * output is already blended there. A Replace result shows nothing else: it is a patch
 * over the scene. A Blend result also shows the source's own mask, so it is
 * the complete cut-out with the core that was not redrawn.
 */
export function buildReplacePendingSprite(
  source: CanvasSprite,
  jobId: GenerationJob['id'],
  extract: RasterSurface,
  provenance: GenerationProvenance,
  changeMask: ChangeMask,
  margins: SpriteMargins,
  kind: ReplaceShapeKind,
): CanvasSprite {
  const { width, height } = extract
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.drawImage(createPlaceholderRaster(extract).canvas, 0, 0)
  triplet.content.markDirty()
  // The factory's opaque white is cleared first, for either kind.
  if (kind === 'blend') drawSourceMask(triplet.mask, source, margins)
  else triplet.mask.ctx.clearRect(0, 0, width, height)
  triplet.mask.markDirty()
  raiseAlphaToOpaqueWhereChanged(triplet.mask, changeMask)
  return buildPendingSpriteFromTriplet(
    triplet,
    sourceFittingTransform(source, width, height, margins),
    jobId,
    provenance,
  )
}

/** What an Expand result is built from: the plan's render rect and the window it keeps. */
type ExpandResultGeometry = Pick<ExpandPlan, 'renderMargins' | 'render' | 'window' | 'windowClear'>

/**
 * The transform that places a window of a render over `margins` around
 * `source`'s rect: the source's rotation, its scale times the render's
 * source-pixels-per-render-pixel factor, and the origin at the window's
 * top-left corner in the source's own frame.
 */
function renderWindowTransform(source: CanvasSprite, geometry: ExpandResultGeometry): Transform {
  const full = extendedSize(source, geometry.renderMargins)
  const kx = full.width / geometry.render.width
  const ky = full.height / geometry.render.height
  const origin = spriteWorldTransform(source).point({
    x: -geometry.renderMargins.left + geometry.window.x * kx,
    y: -geometry.renderMargins.top + geometry.window.y * ky,
  })
  return {
    x: origin.x,
    y: origin.y,
    scaleX: source.transform.scaleX * kx,
    scaleY: source.transform.scaleY * ky,
    rotation: source.transform.rotation,
  }
}

/**
 * The mask of an Expand result over its window: the flattened scene's
 * alpha, raised to fully set wherever the change mask or its strip is above
 * 0 (the backend has already applied the fade once), and the share of the
 * window's outermost rows and columns that lies beyond the frame cleared.
 */
function drawExpandResultMask(
  target: RasterSurface,
  flattened: RasterSurface,
  changeMask: ChangeMask,
  geometry: ExpandResultGeometry,
): void {
  const { x: wx, y: wy, width, height } = geometry.window
  const image = flattened.ctx.getImageData(wx, wy, width, height)
  const data = image.data
  const clear = geometry.windowClear
  for (let y = 0; y < height; y++) {
    let rowKeep = 1
    if (y === 0) rowKeep *= 1 - clear.top
    if (y === height - 1) rowKeep *= 1 - clear.bottom
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const changed = changesPixel(changeMask, (wy + y) * changeMask.width + wx + x)
      let keep = rowKeep
      if (x === 0) keep *= 1 - clear.left
      if (x === width - 1) keep *= 1 - clear.right
      const alpha = changed ? 255 : (data[o + 3] ?? 0)
      data[o] = 255
      data[o + 1] = 255
      data[o + 2] = 255
      data[o + 3] = Math.round(alpha * keep)
    }
  }
  target.ctx.putImageData(image, 0, 0)
  target.markDirty()
}

/**
 * Pending triplet for an Expand result (@doc docs/frontend/expand.md#the-result):
 * the render's kept window, placed in the source's own frame so it covers
 * the target frame (the window's fraction of a pixel beyond the frame is
 * cleared in the mask). `extract` is the image sent (its blurred copy is
 * the placeholder) and `flattened` the scene over the render rect with its
 * transparency: the result's mask is that alpha, fully set wherever the
 * change mask is above 0. Over the picture beyond the hole and its strip
 * the result shows exactly the extract, so hiding or deleting it leaves no trace.
 */
export function buildExpandPendingSprite(
  source: CanvasSprite,
  jobId: GenerationJob['id'],
  extract: RasterSurface,
  flattened: RasterSurface,
  provenance: GenerationProvenance,
  changeMask: ChangeMask,
  geometry: ExpandResultGeometry,
): CanvasSprite {
  const { x, y, width, height } = geometry.window
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.drawImage(
    createPlaceholderRaster(extract).canvas,
    x,
    y,
    width,
    height,
    0,
    0,
    width,
    height,
  )
  triplet.content.markDirty()
  drawExpandResultMask(triplet.mask, flattened, changeMask, geometry)
  return buildPendingSpriteFromTriplet(
    triplet,
    renderWindowTransform(source, geometry),
    jobId,
    provenance,
  )
}

/**
 * Pending triplet for a multi-selection (selection-bbox) redraw result.
 * The extract maps back exactly onto the selection's combined world bbox:
 * the transform is the bbox origin with per-axis factors that invert the
 * `computeDims` resample, rotation 0. The mask is the all-white factory
 * default (nothing clipped) — the redraw repaints the whole bbox, not a
 * member's alpha.
 */
export function buildSelectionBboxPendingSprite(
  rect: WorldBounds,
  extract: RasterSurface,
  jobId: GenerationJob['id'],
  provenance: GenerationProvenance,
): CanvasSprite {
  const { width, height } = extract
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.drawImage(createPlaceholderRaster(extract).canvas, 0, 0)
  triplet.content.markDirty()
  return buildPendingSpriteFromTriplet(
    triplet,
    {
      x: rect.x,
      y: rect.y,
      scaleX: rect.width / width,
      scaleY: rect.height / height,
      rotation: 0,
    },
    jobId,
    provenance,
  )
}

/**
 * The idle sprite a merge produces: `raster` becomes the content, the mask
 * is the opaque default, and the transform maps the raster exactly back
 * onto the merged world rect (origin at the rect, per-axis scale inverting
 * the size-contract resample, rotation 0). Provenance is null — the pixels
 * are hand-assembled, not generated.
 */
export function buildMergedSprite(rect: WorldBounds, raster: RasterSurface): CanvasSprite {
  const { width, height } = raster
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.drawImage(raster.canvas, 0, 0)
  triplet.content.markDirty()
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: newSpriteId(),
    name: null,
    transform: {
      x: rect.x,
      y: rect.y,
      scaleX: rect.width / width,
      scaleY: rect.height / height,
      rotation: 0,
    },
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}
