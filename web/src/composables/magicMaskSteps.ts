// composables/magicMaskSteps.ts
//
// The session-free steps of a Magic Mask selection and its actions, shared
// by the pointer session (composables/useMagicMask) and the bridge's
// `object-remove` / `object-isolate` actions, so both reach the same
// document state through one path:
//
//  - placing the transient frame sprite and baking the scope below it,
//  - mapping world points to the segmentation request and decoding its
//    candidate masks,
//  - building Remove's or Isolate's command from a removal basis: the plan
//    at the given Grow and Fade, the LaMa fill from the backend
//    (@doc docs/backend/inpainting.md), the patch, and for Isolate Copy's
//    cut-out above it.
//
// Committing the command (and with it consuming the frame) stays with the
// caller.

import { createRasterSurface } from '@/canvas/raster'
import { renderScopeComposite } from '@/canvas/render'
import type { RasterSurface, SpriteId, Vector2, WorldBounds } from '@/types/canvas'
import type { AnyCommand } from '@/types/command'
import { BackendError } from '@/backend/base'
import { inpaintFill } from '@/backend/inpaint'
import type { CropBox, SegmentPoint, SegmentResult } from '@/backend/segment'
import { buildFlattenedCutout } from '@/tools/cutout'
import {
  buildRemovalPatch,
  planRemoval,
  removeRequest,
  type RemovalBasis,
  type RemovalSettings,
} from '@/tools/removal'
import { createFrameSprite } from './useFrameSprite'
import { useDocumentStore } from './useDocumentStore'
import {
  createIsolateWithinMaskCommand,
  createRemoveWithinMaskCommand,
} from './useWithinMaskCommand'

/** Alpha at or above this counts as painted on the scope composite (same threshold the eyedropper uses). */
export const PAINTED_ALPHA_MIN = 8

/** The action a removal applies: Remove (the patch) or Isolate (patch plus cut-out). */
export type MagicMaskRemovalAction = 'remove' | 'isolate'

/** A committed prompt point, in world space, with SAM's label convention (1 = include, 0 = exclude). */
export interface MagicMaskPoint {
  x: number
  y: number
  label: 0 | 1
}

/** The flattened scope: composite raster plus the world rect it covers. */
export interface MagicMaskScope {
  surface: RasterSurface
  rect: WorldBounds
}

/**
 * The decoded live mask: the backend's soft mask at the scope's resolution
 * plus the crop box (scope pixels). The surface is the RAW grayscale decode —
 * matte in luminance, alpha 255 everywhere — so every consumer keys on it
 * through the shared `maskFromLuminance` conversion (the preview tint, the
 * entity stencil). Swapped by identity per refinement so overlay
 * consumers can watch the ref.
 */
export interface MagicMaskLiveMask {
  surface: RasterSurface
  crop: CropBox
  width: number
  height: number
}

/**
 * Add the empty frame sprite at the rect, directly at the top of the stack
 * (no command), and bake the scope composite below it.
 */
export function placeScopeFrame(rect: WorldBounds): { frameId: SpriteId; scope: MagicMaskScope } {
  const doc = useDocumentStore()
  const sprite = createFrameSprite(rect)
  doc.addSprite(sprite)
  const surface = renderScopeComposite(doc.document.value, rect, sprite.id)
  return { frameId: sprite.id, scope: { surface, rect } }
}

/** The scope composite as the PNG every segmentation request posts (null when encoding fails). */
export function encodeScope(surface: RasterSurface): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      surface.canvas.toBlob(resolve, 'image/png')
    } catch {
      resolve(null)
    }
  })
}

/** World-space points → normalized scope coordinates (the wire API's convention). */
export function wirePoints(
  scopeValue: MagicMaskScope,
  sessionPoints: readonly MagicMaskPoint[],
  hoverPoint?: Vector2,
): SegmentPoint[] {
  const all: MagicMaskPoint[] = hoverPoint
    ? [...sessionPoints, { x: hoverPoint.x, y: hoverPoint.y, label: 1 }]
    : [...sessionPoints]
  const rect = scopeValue.rect
  return all.map((point) => ({
    x: (point.x - rect.x) / rect.width,
    y: (point.y - rect.y) / rect.height,
    label: point.label,
  }))
}

/** Alpha of the scope composite pixel under a world point; 0 outside the scope rect. */
export function paintedAlphaAt(scopeValue: MagicMaskScope, world: Vector2): number {
  const { surface, rect } = scopeValue
  const cx = Math.floor(((world.x - rect.x) / rect.width) * surface.width)
  const cy = Math.floor(((world.y - rect.y) / rect.height) * surface.height)
  if (cx < 0 || cy < 0 || cx >= surface.width || cy >= surface.height) return 0
  return surface.ctx.getImageData(cx, cy, 1, 1).data[3] ?? 0
}

/** Every candidate of a segmentation answer, decoded into live masks (small → large). */
export function decodeCandidates(result: SegmentResult): Promise<MagicMaskLiveMask[]> {
  return Promise.all(
    result.candidates.map(async (candidate) => ({
      surface: await decodeMaskSurface(candidate.maskPng),
      crop: candidate.crop,
      width: result.width,
      height: result.height,
    })),
  )
}

/** The soft mask PNG (data URL at the scope's resolution) decoded once into a raster surface. */
async function decodeMaskSurface(maskPng: string): Promise<RasterSurface> {
  const blob = await (await fetch(maskPng)).blob()
  const bitmap = await createImageBitmap(blob)
  try {
    const surface = createRasterSurface(bitmap.width, bitmap.height)
    surface.ctx.drawImage(bitmap, 0, 0)
    surface.markDirty()
    return surface
  } finally {
    bitmap.close()
  }
}

/** What Remove or Isolate needs besides the basis and the sliders. */
export interface RemovalInput {
  action: MagicMaskRemovalAction
  basis: RemovalBasis
  settings: RemovalSettings
  scope: MagicMaskScope
  mask: MagicMaskLiveMask
  frameId: SpriteId
  /** The adopted sprite the new sprites land above; null puts them on top. */
  sourceId: SpriteId | null
  signal?: AbortSignal
}

/** The command to commit, or why there is nothing to apply (the caller's toast or rejection). */
export type RemovalOutcome = { ok: true; command: AnyCommand } | { ok: false; reason: string }

/**
 * Remove's or Isolate's command for one setting of the sliders: the
 * full-resolution plan, the fill from the backend, the patch, and for
 * Isolate the cut-out above it. `current` is asked after every wait; once
 * it answers false the work stops and the result is null. Backend failures
 * throw (see `formatRemovalFailure`).
 */
export async function buildRemovalCommand(
  input: RemovalInput,
  current: () => boolean = () => true,
): Promise<RemovalOutcome | null> {
  const { action, basis, frameId, sourceId } = input
  const plan = planRemoval(basis, input.settings)
  if (!plan) return { ok: false, reason: 'Nothing to remove inside the frame' }
  const request = await removeRequest(plan)
  if (!current()) return null
  const fill = await inpaintFill(
    request.image,
    request.hole,
    input.signal ? { signal: input.signal } : {},
  )
  if (!current()) return null
  const patch = await buildRemovalPatch(plan, fill)
  if (!current()) return null
  if (action === 'remove') {
    return { ok: true, command: createRemoveWithinMaskCommand(patch, frameId, sourceId) }
  }
  const doc = useDocumentStore().document.value
  const cutout = buildFlattenedCutout(doc, input.scope, input.mask, frameId, basis.target)
  if (!cutout) return { ok: false, reason: 'Nothing to isolate inside the frame' }
  return { ok: true, command: createIsolateWithinMaskCommand(patch, cutout, frameId, sourceId) }
}

/** Typed-error → message for segmentation failures (one formatting point). */
export function formatSegmentFailure(err: unknown): string {
  if (err instanceof BackendError) {
    switch (err.code) {
      case 'network':
        return 'Backend unreachable'
      default:
        return err.message
    }
  }
  return 'Segmentation failed'
}

/** Typed-error → message for removal failures. */
export function formatRemovalFailure(err: unknown): string {
  if (err instanceof BackendError) {
    switch (err.code) {
      case 'network':
        return 'Backend unreachable'
      case 'inpainting_unavailable':
        return 'The LaMa model is not available yet'
      default:
        return err.message
    }
  }
  return 'Removal failed'
}
