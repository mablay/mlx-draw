// canvas/document.ts
//
// The empty document every new project starts as, and pure document-level
// predicates and read helpers: which sprites persist,
// which are skipped by composite passes, the shared scene-source selector
// (effectively visible and non-transient, optionally below the Magic Mask
// frame), effective visibility (the sprite's own flag and its group's), and
// whether a sprite is a text box.
// No store access — callers hand in the document.
// (@doc docs/frontend/canvas-operations.md#source-inclusion-and-effective-appearance)

import { randomUuid } from '@/lib/uuid'
import type { CanvasSprite, CanvasSpriteGroup, Document, SpriteId } from '@/types/canvas'

/**
 * A text box: its content is rendered from its text record, so operations
 * that write content pixels wait until the text is rasterized
 * (@doc docs/frontend/text-boxes.md#what-a-text-box-allows).
 */
export function isTextSprite(sprite: CanvasSprite): boolean {
  return sprite.text !== null
}

/** Only idle sprites persist: pending (@doc docs/requirements.md#generation-behavior) and the transient Magic Mask frame are excluded from both save and export. */
export function isPersistable(sprite: CanvasSprite): boolean {
  return sprite.status.kind === 'idle'
}

/**
 * The sprites the flatten/bounds/composite passes skip: pending (job in
 * flight) and the transient Magic Mask frame (always empty — it must not
 * grow content bounds or appear in flatten output).
 */
function isTransientSprite(sprite: CanvasSprite): boolean {
  return sprite.status.kind === 'pending' || sprite.status.kind === 'frame'
}

/** The group a sprite belongs to, or null when it is loose. */
function groupOf(doc: Document, spriteId: SpriteId): CanvasSpriteGroup | null {
  return doc.groups.find((group) => group.spriteIds.includes(spriteId)) ?? null
}

/**
 * Effective visibility: the sprite's own flag and its group's flag (a loose
 * sprite has only its own). Hiding a group never writes member flags, so
 * showing it again restores exactly the members that were shown before.
 * The one visibility rule the live stage, every bake, and every
 * "operates on a visible sprite" availability gate share.
 */
export function isEffectivelyVisible(doc: Document, sprite: CanvasSprite): boolean {
  if (!sprite.visible) return false
  return groupOf(doc, sprite.id)?.visible ?? true
}

/**
 * The scene-source predicate: effectively visible and non-transient. The
 * one inclusion rule shared by scene rendering (the Magic Mask scope and
 * cut-outs included) and the bounds passes, so every pass sees exactly the
 * same sprite set.
 */
export function isSceneSource(doc: Document, sprite: CanvasSprite): boolean {
  return isEffectivelyVisible(doc, sprite) && !isTransientSprite(sprite)
}

/**
 * The scene sources in z-order — the visible, non-transient sprites. The
 * shared source of the flatten/extract/bounds passes; z-order is preserved.
 */
export function sceneSources(doc: Document): CanvasSprite[] {
  return doc.sprites.filter((sprite) => isSceneSource(doc, sprite))
}

/**
 * The scene sources strictly below `frameSpriteId` in z-order — what a
 * Magic Mask session sees: the scope composite and the flattened cut-out
 * draw exactly the same sprites. The frame sprite itself is
 * never included (it is transient and sits at the boundary). Throws when
 * the frame sprite doesn't resolve (callers own session error paths).
 */
export function sceneSourcesBelowFrame(doc: Document, frameSpriteId: SpriteId): CanvasSprite[] {
  const frameIndex = doc.sprites.findIndex((o) => o.id === frameSpriteId)
  if (frameIndex < 0) {
    throw new Error('sceneSourcesBelowFrame: frame sprite not found in this document')
  }
  return doc.sprites.slice(0, frameIndex).filter((sprite) => isSceneSource(doc, sprite))
}

/** A new project: no sprites, default canvas settings. */
export function createEmptyDocument(): Document {
  return {
    id: randomUuid() as Document['id'],
    name: 'Untitled',
    sprites: [],
    groups: [],
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: 1024,
      canvasHeight: 1024,
    },
  }
}
