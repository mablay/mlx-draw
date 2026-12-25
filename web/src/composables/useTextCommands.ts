// composables/useTextCommands.ts
//
// Construction paths for the text box commands
// (@doc docs/frontend/text-boxes.md):
//
// - `createTextSprite` puts a new text box on top of the stack and selects
//   it; undo removes it.
// - `setSpriteText` swaps a text box's text record and the content raster
//   rendered from it. Rasterize uses the same command with no text after
//   and the content unchanged.
//
// Content surfaces are swapped by identity and never written in place, so
// the surfaces a command holds are its byte-exact undo and redo states.
// Selection is preserved by `setSpriteText` (no declared policy).

import { spriteTextEquals } from '@/canvas/text'
import type { CanvasSprite, RasterSurface, SpriteId, SpriteText } from '@/types/canvas'
import {
  createCommandId,
  type CreateTextSpriteCommand,
  type SetSpriteTextCommand,
} from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createTextSpriteCommand(sprite: CanvasSprite): CreateTextSpriteCommand {
  return {
    id: createCommandId(),
    kind: 'createTextSprite',
    sprite,
    createdSpriteIds: [sprite.id],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    selectionOnExec: { replace: [sprite.id] },
    exec: () => useDocumentStore().addSprite(sprite),
    undo: () => useDocumentStore().removeSprite(sprite.id),
  }
}

/**
 * One text transition from an explicit before state to the sprite's
 * target text and content. Null when nothing changes (same record, same
 * surface) — no history entry.
 */
export function createSetSpriteTextCommand(
  spriteId: SpriteId,
  before: { text: SpriteText | null; content: RasterSurface },
  after: { text: SpriteText | null; content: RasterSurface },
): SetSpriteTextCommand | null {
  if (spriteTextEquals(before.text, after.text) && before.content === after.content) return null
  const textBefore = before.text ? { ...before.text } : null
  const textAfter = after.text ? { ...after.text } : null
  return {
    id: createCommandId(),
    kind: 'setSpriteText',
    spriteId,
    textBefore,
    textAfter,
    contentBefore: before.content,
    contentAfter: after.content,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [spriteId],
    exec: () => useDocumentStore().setSpriteText(spriteId, textAfter, after.content),
    undo: () => useDocumentStore().setSpriteText(spriteId, textBefore, before.content),
  }
}
