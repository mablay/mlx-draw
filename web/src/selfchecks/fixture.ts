// src/selfchecks/fixture.ts
//
// Reusable deterministic browser fixture for the canvas-operations
// self-checks. Callers apply the document through
// `useDocumentStore().replaceDocument` or read from it directly; only
// `loadShapes` writes to the store itself.
//
// The fixture scene exercises every transform/inclusion/opacity axis the
// canvas operations rely on: overlapping sprites, fractional and
// negative coordinates, non-uniform scale, rotation, semi-transparent
// content AND mask (a soft alpha ramp), sprite opacity, non-neutral sprite
// effects, a hidden sprite, a hidden group whose member keeps its own
// visible flag, a pending sprite, the transient Magic Mask
// frame sprite at the top of the stack, off-canvas content, and an empty
// document variant. Every id is a fixed string so serialized-state JSON and
// derived renders are comparable across runs.
//
// Drawing is plain canvas 2D ops (fills, gradients) — deterministic within
// a browser, which the self-check comparisons rely on.

import { createEmptyDocument } from '@/canvas/document'
import { compositeThroughMask } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import {
  type CanvasSprite,
  type CanvasSpriteGroup,
  type Document,
  type DocumentId,
  type GroupId,
  type JobId,
  type RasterSurface,
  type SpriteId,
  type Transform,
} from '@/types/canvas'
import { neutralEffects } from '@/canvas/effects'
import { useDocumentStore } from '@/composables/useDocumentStore'

/** Configured output canvas for the fixture document (deliberately small). */
const FIXTURE_CANVAS = { canvasWidth: 512, canvasHeight: 384 } as const

interface FixtureIds {
  base: SpriteId
  overlap: SpriteId
  ghost: SpriteId
  offcanvas: SpriteId
  pending: SpriteId
  frame: SpriteId
}

export interface FixtureDocument {
  doc: Document
  ids: FixtureIds
}

function makeSprite(
  id: string,
  name: string | null,
  width: number,
  height: number,
  transform: Transform,
  options: {
    opacity?: number
    effects?: CanvasSprite['effects']
    visible?: boolean
    status?: CanvasSprite['status']
    provenance?: CanvasSprite['provenance']
    paint?: (content: RasterSurface, mask: RasterSurface) => void
  } = {},
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  if (options.paint) options.paint(triplet.content, triplet.mask)
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name,
    transform,
    opacity: options.opacity ?? 1,
    effects: options.effects ?? neutralEffects(),
    visible: options.visible ?? true,
    status: options.status ?? { kind: 'idle' },
    provenance: options.provenance ?? null,
  })
}

/**
 * The deterministic fixture scene. Sprites in z-order:
 *
 *  1. `base`      — 128×96, fractional/negative origin, non-uniform scale,
 *                   rotation 12°, semi-transparent content patch and a soft
 *                   (radial-gradient) mask hole, exposure +0.5 and
 *                   saturation 0.5.
 *  2. `overlap`   — 64×64, overlaps base, opacity 0.5, rotation −15°,
 *                   semi-transparent content patch.
 *  3. `ghost`     — 48×48, visible=false, rotation 30°, grouped with
 *                   `overlap` (contiguous z-block, visible group).
 *  4. `offcanvas` — 64×48 at (1200.5, −40.25): outside the canvas frame.
 *  5. `shrouded`  — 40×40 at (300, 300), own flag visible, alone in a
 *                   hidden group: not effectively visible.
 *  6. `pending`   — 96×64 with status { kind: 'pending', jobId }.
 *  7. `frame`     — 100×80 fully transparent, status { kind: 'frame' },
 *                   top of the stack (the Magic Mask session boundary).
 */
export function buildFixtureDocument(): FixtureDocument {
  const base = makeSprite(
    'fx-base',
    'Base',
    128,
    96,
    {
      x: -37.5,
      y: 12.25,
      scaleX: 1.5,
      scaleY: 0.75,
      rotation: 12,
    },
    {
      effects: { exposure: 0.5, contrast: 1, saturation: 0.5, hue: 0, blur: 0 },
      paint(content, mask) {
        content.ctx.fillStyle = 'rgb(230, 40, 40)'
        content.ctx.fillRect(0, 0, 128, 96)
        content.ctx.fillStyle = 'rgba(40, 60, 230, 0.5)'
        content.ctx.fillRect(0, 0, 64, 96)
        mask.ctx.fillStyle = 'rgb(255, 255, 255)'
        mask.ctx.fillRect(0, 0, 128, 96)
        const hole = mask.ctx.createRadialGradient(48, 32, 0, 48, 32, 24)
        hole.addColorStop(0, 'rgba(255, 255, 255, 1)')
        hole.addColorStop(1, 'rgba(255, 255, 255, 0)')
        mask.ctx.globalCompositeOperation = 'destination-out'
        mask.ctx.fillStyle = hole
        mask.ctx.fillRect(0, 0, 128, 96)
        mask.ctx.globalCompositeOperation = 'source-over'
      },
    },
  )

  const overlap = makeSprite(
    'fx-overlap',
    'Overlap',
    64,
    64,
    {
      x: 24,
      y: 48,
      scaleX: 1,
      scaleY: 1,
      rotation: -15,
    },
    {
      opacity: 0.5,
      paint(content) {
        content.ctx.fillStyle = 'rgb(30, 180, 80)'
        content.ctx.fillRect(0, 0, 64, 64)
        content.ctx.fillStyle = 'rgba(255, 220, 40, 0.5)'
        content.ctx.fillRect(32, 0, 32, 64)
      },
    },
  )

  const ghost = makeSprite(
    'fx-ghost',
    'Ghost',
    48,
    48,
    {
      x: 260,
      y: 210,
      scaleX: 1,
      scaleY: 1,
      rotation: 30,
    },
    {
      visible: false,
      paint(content) {
        content.ctx.fillStyle = 'rgb(255, 140, 0)'
        content.ctx.fillRect(0, 0, 48, 48)
      },
    },
  )

  const offcanvas = makeSprite(
    'fx-offcanvas',
    'Off Canvas',
    64,
    48,
    {
      x: 1200.5,
      y: -40.25,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    },
    {
      paint(content) {
        content.ctx.fillStyle = 'rgb(160, 60, 200)'
        content.ctx.fillRect(0, 0, 64, 48)
      },
    },
  )

  const shrouded = makeSprite(
    'fx-shrouded',
    'Shrouded',
    40,
    40,
    {
      x: 300,
      y: 300,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    },
    {
      paint(content) {
        content.ctx.fillStyle = 'rgb(0, 160, 160)'
        content.ctx.fillRect(0, 0, 40, 40)
      },
    },
  )

  const pending = makeSprite(
    'fx-pending',
    'Pending',
    96,
    64,
    {
      x: 380,
      y: 250,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    },
    {
      status: { kind: 'pending', jobId: 'fx-job-1' as JobId },
      paint(content) {
        content.ctx.fillStyle = 'rgb(120, 120, 120)'
        content.ctx.fillRect(0, 0, 96, 64)
      },
    },
  )

  // The frame sprite: fully transparent triplet, no paint at all — the
  // transient Magic Mask boundary sprite.
  const frame = makeSprite(
    'fx-frame',
    'Frame',
    100,
    80,
    {
      x: 40,
      y: 30,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    },
    {
      status: { kind: 'frame' },
    },
  )

  const group: CanvasSpriteGroup = {
    id: 'fx-group-1' as GroupId,
    name: 'Fixture Group',
    spriteIds: [overlap.id, ghost.id],
    visible: true,
    collapsed: false,
  }

  const hiddenGroup: CanvasSpriteGroup = {
    id: 'fx-group-hidden' as GroupId,
    name: 'Hidden Group',
    spriteIds: [shrouded.id],
    visible: false,
    collapsed: false,
  }

  const doc: Document = {
    id: 'fx-doc' as DocumentId,
    name: 'Canvas fixture',
    sprites: [base, overlap, ghost, offcanvas, shrouded, pending, frame],
    groups: [group, hiddenGroup],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: FIXTURE_CANVAS.canvasWidth,
      canvasHeight: FIXTURE_CANVAS.canvasHeight,
    },
  }
  return {
    doc,
    ids: {
      base: base.id,
      overlap: overlap.id,
      ghost: ghost.id,
      offcanvas: offcanvas.id,
      pending: pending.id,
      frame: frame.id,
    },
  }
}

/** Empty document with the same canvas settings — the blank-fallback case. */
export function emptyFixtureDocument(): Document {
  return {
    id: 'fx-doc-empty' as DocumentId,
    name: 'Empty fixture',
    sprites: [],
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: FIXTURE_CANVAS.canvasWidth,
      canvasHeight: FIXTURE_CANVAS.canvasHeight,
    },
  }
}

/**
 * Three plain overlapping shapes in the live document. The runner loads them
 * before every spec, so checks that need any sprite find one; the app itself
 * starts empty.
 *
 * @public Imported by the runner inside the page.
 */
export function loadShapes(): void {
  const shape = (
    id: string,
    fill: string,
    width: number,
    height: number,
    x: number,
    y: number,
    rotation: number,
  ): CanvasSprite =>
    makeSprite(
      id,
      null,
      width,
      height,
      { x, y, scaleX: 0.25, scaleY: 0.25, rotation },
      {
        paint(content) {
          content.ctx.fillStyle = fill
          content.ctx.fillRect(0, 0, width, height)
        },
      },
    )
  useDocumentStore().replaceDocument({
    ...createEmptyDocument(),
    sprites: [
      shape('shape-1', '#4f8cff', 1216, 832, 240, 180, 0),
      shape('shape-2', '#ff7a59', 1024, 1024, 620, 320, -8),
      shape('shape-3', '#54c98c', 832, 1216, 980, 220, 6),
    ],
  })
}
