// application/replaceAvailability.ts
//
// Whether a Replace, Blend or Expand redraw can run now, and if not, why:
// one pure rule per redraw that the Generation Panel's blocker line and
// Blend cell, the job-redraw action's availability (hotkey, palette, agent
// bridge) and the bridge's describeAction all read, so every path refuses
// with the same reason. (@doc docs/backend/replace.md#request)
//
// The reasons, in the order they are checked:
//
// 1. several sprites are selected (each of these redraws acts on one sprite);
// 2. the sprite is still rendering;
// 3. the ControlNet support asset is downloading, failed or missing (only
//    Replace, Blend and Expand need it; Generate and Refine never wait for it);
// 4. Replace: nothing is selected in its area. Blend: the sprite's mask is
//    empty, or fully set everywhere (no edge to blend);
// 5. Blend only: no other visible sprite lies beneath the band's area.
//
// Expand checks the frame instead of 4 and 5: it must add area, must keep
// some of the picture, must not be too narrow to render, and must leave a hole (the new area is not already
// covered by the picture), from the reduced hole build; submission rebuilds
// the hole at render size and refuses with the same reason if it is empty.
//
// The mask scan behind 4 and 5 is the builder's per-mask-surface scan, so
// asking repeatedly costs no further full-mask reads.

import type { SupportAssetInfo } from '@/backend/base'
import { isSceneSource } from '@/canvas/document'
import { foldProjectedRect, newBoundsFold, spriteWorldRect } from '@/canvas/geometry'
import {
  planReplaceCrop,
  sceneBoundsInSource,
  replaceRefusalMessage,
  type ReplaceShapeKind,
} from '@/canvas/replaceMask'
import { expandRefusalMessage, planExpand } from '@/canvas/expandPlan'
import { expandHoleRefusalMessage, reducedExpandMask } from '@/canvas/expandMask'
import type { CanvasSprite, Document, RedrawVariant, SpriteId, SpriteMargins } from '@/types/canvas'
import { REDRAW_VARIANT_LABEL } from '@/application/generationModes'
import { documentWithout, type ReplaceTarget } from '@/composables/useReplaceArea'
import { SUPPORT_ASSET_LABELS } from '@/composables/useModelsDialog'

/** The ControlNet asset's name, as the setup check and the Models dialog show it. */
const CONTROLNET_LABEL = SUPPORT_ASSET_LABELS['controlnet'] ?? 'controlnet'

/** Why a Replace, Blend or Expand cannot run now. */
export interface ReplaceUnavailable {
  code:
    | 'several-sprites'
    | 'pending'
    | 'asset-downloading'
    | 'asset-unavailable'
    | 'no-area'
    | 'empty-mask'
    | 'no-edge'
    | 'nothing-beneath'
    | 'no-extension'
    | 'no-picture'
    | 'too-narrow'
    | 'no-hole'
  /** The user-facing reason, as the panel's blocker line and a refused action show it. */
  message: string
}

/** The reasons that disable the Blend cell itself rather than only blocking submit. */
export function disablesBlendCell(reason: ReplaceUnavailable | null): boolean {
  return reason?.code === 'no-edge' || reason?.code === 'nothing-beneath'
}

/**
 * Null when a `kind` redraw of `spriteIds` can run now, else the first
 * reason it cannot. `target` is what Replace works on
 * (@doc docs/frontend/replace-area.md#running-again), null when no area is
 * selected; omitted, the sprite and its alpha mask, as Blend uses them.
 * `controlnet` is the asset's status from the backend's
 * model list; unknown (no model list) does not block here, because the
 * setup check already blocks every generation without a backend. Busy
 * state and unknown ids stay the action's own checks.
 */
export function replaceUnavailableReason(
  kind: ReplaceShapeKind,
  spriteIds: readonly SpriteId[],
  doc: Document,
  controlnet: SupportAssetInfo | undefined,
  target?: ReplaceTarget | null,
): ReplaceUnavailable | null {
  const shared = sharedUnavailableReason(kind, spriteIds, doc, controlnet)
  if (shared !== null) return shared
  const sprite = doc.sprites.find((o) => o.id === spriteIds[0])
  if (!sprite) return null
  if (target === null) return { code: 'no-area', message: 'Select an area to replace first' }
  const source = target?.source ?? sprite
  const scene = documentWithout(doc, target?.hide ?? [])
  const plan = planReplaceCrop(source, kind, sceneBoundsInSource(scene, source), target?.area)
  if (!plan.ok) return { code: plan.reason, message: replaceRefusalMessage(plan.reason) }
  if (kind === 'blend' && !hasSpriteBeneath(doc, source, plan.crop.shapeBox)) {
    return { code: 'nothing-beneath', message: 'Nothing beneath this sprite to blend into' }
  }
  return null
}

/**
 * Null when an Expand (@doc docs/frontend/expand.md#availability) of
 * `spriteIds` by `extension` (the frame past each
 * side of the sprite's rect, in its own pixels) can run now, else the first
 * reason it cannot: the shared reasons, then a frame that adds no area,
 * keeps too little of the picture, is too narrow to render, or leaves no hole. Busy state and unknown ids stay
 * the action's own checks. `buildHole` builds the reduced hole; a caller
 * that already holds that build for the session frame passes it in, so the
 * check costs no second build.
 */
export function expandUnavailableReason(
  spriteIds: readonly SpriteId[],
  doc: Document,
  controlnet: SupportAssetInfo | undefined,
  extension: Partial<SpriteMargins>,
  buildHole: typeof reducedExpandMask = reducedExpandMask,
): ReplaceUnavailable | null {
  const shared = sharedUnavailableReason('expand', spriteIds, doc, controlnet)
  if (shared !== null) return shared
  const source = doc.sprites.find((o) => o.id === spriteIds[0])
  if (!source) return null
  const planned = planExpand(source.content.width, source.content.height, extension)
  if (!planned.ok) {
    return { code: planned.reason, message: expandRefusalMessage(planned.reason) }
  }
  const hole = buildHole(doc, source.id, planned.plan)
  if (!hole.ok) return { code: hole.reason, message: expandHoleRefusalMessage(hole.reason) }
  return null
}

/**
 * The reasons Replace, Blend and Expand share, in order: several sprites,
 * a sprite still rendering, the ControlNet asset not ready. Null when none
 * applies (an unknown id included: that stays the action's own check).
 */
function sharedUnavailableReason(
  variant: Exclude<RedrawVariant, 'refine'>,
  spriteIds: readonly SpriteId[],
  doc: Document,
  controlnet: SupportAssetInfo | undefined,
): ReplaceUnavailable | null {
  const label = REDRAW_VARIANT_LABEL[variant]
  if (spriteIds.length !== 1) {
    return { code: 'several-sprites', message: `Select a single sprite to ${label}` }
  }
  const source = doc.sprites.find((o) => o.id === spriteIds[0])
  if (!source) return null
  if (source.status.kind !== 'idle') {
    return { code: 'pending', message: 'The selected sprite is still rendering' }
  }
  if (controlnet && controlnet.status !== 'ready') {
    if (controlnet.status === 'downloading') {
      return { code: 'asset-downloading', message: `${CONTROLNET_LABEL} is downloading…` }
    }
    return {
      code: 'asset-unavailable',
      message:
        `${CONTROLNET_LABEL} is not available` + (controlnet.error ? `: ${controlnet.error}` : ''),
    }
  }
  return null
}

/**
 * Whether another visible, settled sprite lower in the stack overlaps the
 * band's area in the world. Axis-aligned world bounds on both sides: the
 * band's box projected through the source's transform, the other sprite's
 * whole raster rect.
 */
function hasSpriteBeneath(
  doc: Document,
  source: CanvasSprite,
  box: { x0: number; y0: number; x1: number; y1: number },
): boolean {
  const fold = newBoundsFold()
  foldProjectedRect(fold, source, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0)
  const index = doc.sprites.findIndex((o) => o.id === source.id)
  for (let i = 0; i < index; i++) {
    const other = doc.sprites[i]!
    if (other.status.kind !== 'idle' || !isSceneSource(doc, other)) continue
    const rect = spriteWorldRect(other)
    if (
      rect.x < fold.maxX &&
      rect.x + rect.width > fold.minX &&
      rect.y < fold.maxY &&
      rect.y + rect.height > fold.minY
    ) {
      return true
    }
  }
  return false
}
