// composables/useAreaPatch.ts
//
// Patch: fills a Replace area with the picture's own continuation, without a
// prompt (@doc docs/frontend/replace-area.md#patch). The same LaMa fill and
// patch sprite as Magic Mask's Remove (tools/removal), with a fixed reach
// and without a session or a frame sprite.
//
// Remove works inside its target's rect. An area may fill its whole sprite
// (a dragged-out empty sprite, an earlier result), so the target here is a
// stand-in for the source: its frame and scale, over the area's box plus the
// context the fill needs, wherever the picture reaches.
//
// One fill runs at a time, never beside a generation. Module singleton.

import { computed, ref } from 'vue'
import { inpaintFill } from '@/backend/inpaint'
import { commitPreparedCommand } from '@/application/commit'
import { spriteWorldRect, spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask, createOpaqueMask, createRasterSurface } from '@/canvas/raster'
import { extractFlattenedClipSized } from '@/canvas/render'
import { maskSelection, sceneBoundsInSource } from '@/canvas/replaceMask'
import {
  buildRemovalPatch,
  planRemoval,
  removalBasis,
  removalPreview,
  removeRequest,
  type RemovalBasis,
  type RemovalPlan,
  type RemovalSettings,
} from '@/tools/removal'
import { formatRemovalFailure, PAINTED_ALPHA_MIN } from '@/composables/magicMaskSteps'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { documentWithout, useReplaceArea, type ReplaceTarget } from '@/composables/useReplaceArea'
import { useToastStore } from '@/composables/useToastStore'
import { createRemoveWithinMaskCommand } from '@/composables/useWithinMaskCommand'
import { actionApplied, actionRejected, type ActionResult } from '@/types/action'
import type { CanvasSprite, Document, SpriteId } from '@/types/canvas'

/**
 * How far a patch reaches past the area, in % of its longer side. An object
 * pick has already grown by 2 %, so its full strength ends at the 3 % a
 * clean removal needs.
 */
const PATCH_REACH: RemovalSettings = { grow: 1, fade: 3 }
/** Picture kept around the area's box on each side, as a multiple of the box. */
const CONTEXT_FACTOR = 1.6

let controller: AbortController | null = null
const busy = ref(false)

/** Why Patch cannot run on the selected sprites now, or null. */
function unavailableReason(spriteIds: readonly SpriteId[]): string | null {
  if (spriteIds.length !== 1) return 'Select a single sprite to patch'
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === spriteIds[0])
  if (!sprite) return null
  if (sprite.status.kind !== 'idle') return 'The selected sprite is still rendering'
  const lama = useCheckpoints().modelsInfo.value?.support_assets.lama?.status
  if (lama === undefined) return 'Patch needs the backend'
  if (lama === 'downloading') return 'The model Patch needs is still downloading'
  if (lama !== 'ready') return 'The model Patch needs is not available'
  const target = useReplaceArea().targetFor(sprite.id)
  if (!target) return 'Select an area to patch first'
  if (target.rerunOf === 'patch') return 'This area is already patched: paint to change it'
  return null
}

/**
 * The removal basis for a target: the area cut to the flattened picture,
 * over its box plus context, clipped to the picture. Null when the area
 * covers no picture.
 */
function basisFor(doc: Document, { source, area, hide }: ReplaceTarget): RemovalBasis | null {
  const scene = documentWithout(doc, hide)
  const bounds = sceneBoundsInSource(scene, source)
  const { box } = maskSelection(area)
  if (!bounds || !box) return null
  const padX = Math.ceil((box.x1 - box.x0) * CONTEXT_FACTOR) + 1
  const padY = Math.ceil((box.y1 - box.y0) * CONTEXT_FACTOR) + 1
  const x0 = Math.max(box.x0 - padX, Math.floor(bounds.x0))
  const y0 = Math.max(box.y0 - padY, Math.floor(bounds.y0))
  const x1 = Math.min(box.x1 + padX, Math.ceil(bounds.x1))
  const y1 = Math.min(box.y1 + padY, Math.ceil(bounds.y1))
  const width = x1 - x0
  const height = y1 - y0
  if (width < 1 || height < 1) return null
  const flattened = extractFlattenedClipSized(
    scene,
    source.id,
    {
      left: -x0,
      top: -y0,
      right: x1 - source.content.width,
      bottom: y1 - source.content.height,
    },
    { width, height },
  )
  const stencil = createRasterSurface(width, height)
  stencil.ctx.drawImage(area.canvas, -x0, -y0)
  stencil.ctx.globalCompositeOperation = 'destination-in'
  stencil.ctx.drawImage(flattened.canvas, 0, 0)
  stencil.ctx.globalCompositeOperation = 'source-over'
  const target = standIn(source, x0, y0, flattened)
  return removalBasis(target, spriteWorldRect(target), flattened, stencil)
}

/** A sprite in `source`'s frame whose raster is `flattened`, its corner at (x0, y0) in source pixels. */
function standIn(
  source: CanvasSprite,
  x0: number,
  y0: number,
  flattened: RemovalBasis['flattened'],
): CanvasSprite {
  const mask = createOpaqueMask(flattened.width, flattened.height)
  const corner = spriteWorldTransform(source).point({ x: x0, y: y0 })
  return {
    ...source,
    content: flattened,
    mask,
    composite: compositeThroughMask(flattened, mask),
    transform: { ...source.transform, x: corner.x, y: corner.y },
  }
}

/** Whether any picture lies in the crop outside the hole: what the fill continues. */
function hasSurroundings({ basis, crop, region, fade }: RemovalPlan): boolean {
  const known = createRasterSurface(crop.width, crop.height)
  known.ctx.drawImage(basis.flattened.canvas, -crop.x, -crop.y)
  known.ctx.globalCompositeOperation = 'destination-out'
  // Any touched pixel is hole: stacked draws make faint values opaque enough.
  for (let i = 0; i < 4; i++) {
    known.ctx.drawImage(fade.canvas, region.x - crop.x, region.y - crop.y)
  }
  const { data } = known.ctx.getImageData(0, 0, crop.width, crop.height)
  for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) >= PAINTED_ALPHA_MIN) return true
  return false
}

/** The area a patch of `spriteId` would cover, as a tint; null when it cannot run. */
function preview(spriteId: SpriteId) {
  const target = useReplaceArea().targetFor(spriteId)
  const basis = target ? basisFor(useDocumentStore().document.value, target) : null
  if (!basis) return null
  const { mask, transform } = removalPreview(basis, PATCH_REACH)
  return { surface: mask, transform }
}

/**
 * Patches the area of `spriteId`: one undoable command with the patch above
 * the selected sprite, selected. Refusals and failures toast and resolve to
 * `rejected`; a cancelled fill leaves no trace.
 */
async function run(spriteId: SpriteId): Promise<ActionResult> {
  const refuse = (reason: string, kind: 'info' | 'error' = 'info'): ActionResult => {
    useToastStore().push(reason, kind)
    return actionRejected(reason)
  }
  if (busy.value || useJobsStore().generationBusy.value) return refuse('Something is still running')
  const reason = unavailableReason([spriteId])
  if (reason) return refuse(reason)
  const area = useReplaceArea()
  const store = useDocumentStore()
  const target = area.targetFor(spriteId)
  if (!target) return refuse('Select an area to patch first')
  const basis = basisFor(store.document.value, target)
  const plan = basis ? planRemoval(basis, PATCH_REACH) : null
  if (!plan) return refuse('There is no picture inside the area')
  if (!hasSurroundings(plan)) return refuse('There is no picture around the area to continue')

  const mine = new AbortController()
  controller = mine
  busy.value = true
  const current = () => controller === mine
  const present = (id: SpriteId) => store.sprites.value.some((o) => o.id === id)
  try {
    const request = await removeRequest(plan)
    if (!current()) return actionRejected('Cancelled')
    const fill = await inpaintFill(request.image, request.hole, { signal: mine.signal })
    if (!current()) return actionRejected('Cancelled')
    const patch = await buildRemovalPatch(plan, fill)
    if (!current()) return actionRejected('Cancelled')
    if (!present(spriteId) || !present(target.source.id)) return refuse('Source sprite not found')
    area.recordAttempt(patch.id, target, 'patch')
    const committed = commitPreparedCommand(
      createRemoveWithinMaskCommand(patch, null, spriteId, target.hide),
    )
    return actionApplied({ affectedSpriteIds: committed?.createdSpriteIds ?? [patch.id] })
  } catch (err) {
    if (!current()) return actionRejected('Cancelled')
    return refuse(formatRemovalFailure(err), 'error')
  } finally {
    if (current()) {
      controller = null
      busy.value = false
    }
  }
}

/** Stops a running fill and drops its answer. */
function cancel(): void {
  controller?.abort()
  controller = null
  busy.value = false
}

export function useAreaPatch() {
  return { busy: computed(() => busy.value), unavailableReason, preview, run, cancel }
}
