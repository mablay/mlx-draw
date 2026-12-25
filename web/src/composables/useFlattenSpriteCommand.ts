// composables/useFlattenSpriteCommand.ts
//
// Single construction path for the `flattenSprite` command — the `f`
// hotkey (src/hotkeys/registry.ts). One press with exactly one visible,
// non-pending sprite selected replaces the sprite's content with the
// flattened canvas composite within its bounds, rendered at its own
// native resolution (`extractFlattenedClipNative` — everything visible in
// its footprint, overlapping neighbors and their opacities and effects
// included, is baked in), resets the alpha mask to fully opaque, the own
// opacity scalar to 1, and the effects to neutral; a text box becomes a
// plain sprite (its text record is dropped, as a rasterize does). The resets are
// already baked into the extract, so the press is a visual no-op; the
// change is structural — all transparency now lives in the raster's own
// alpha and the mask starts from a clean slate. Group membership is kept:
// a group contributes no appearance beyond visibility.
//
// All before/after surfaces are detached snapshots built once at build
// time (`cloneRasterSurface` for the before half), so undo/redo replay
// byte-exact states even after unrelated edits — same doctrine as the
// paint-stroke and transform commands. exec/undo route every swap through
// the document store's write funnel (content → mask → opacity → effects) so the
// composite is recomposited and Konva caches invalidated exactly like a
// brush stroke's commit. Resolves to null when the id doesn't resolve or
// the sprite is pending — the action's availability gate already
// excludes pending-only selections, so there's no toast either way.
//
// The `f` hotkey and the `c` bake-clip binding resolve into the
// `sprite-flatten` / `sprite-bake-clip` actions
// (src/application/actions.ts), whose handler builds the command here and
// commits it through the application commit path. Selection is preserved
// (no declared policy).

import { cloneRasterSurface, createOpaqueMask } from '@/canvas/raster'
import { extractFlattenedClipNative } from '@/canvas/render'
import { NEUTRAL_EFFECTS } from '@/canvas/effects'
import { type SpriteId } from '@/types/canvas'
import { createCommandId, type FlattenSpriteCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

export function createFlattenSpriteCommand(id: SpriteId): FlattenSpriteCommand | null {
  const store = useDocumentStore()
  const sprite = store.sprites.value.find((o) => o.id === id)
  if (!sprite || sprite.status.kind === 'pending') return null

  const contentBefore = cloneRasterSurface(sprite.content)
  const maskBefore = cloneRasterSurface(sprite.mask)
  const opacityBefore = sprite.opacity
  const effectsBefore = { ...sprite.effects }
  const textBefore = sprite.text ? { ...sprite.text } : null
  const contentAfter = extractFlattenedClipNative(store.document.value, id)
  const maskAfter = createOpaqueMask(contentAfter.width, contentAfter.height)

  return {
    id: createCommandId(),
    kind: 'flattenSprite',
    spriteId: id,
    contentBefore,
    maskBefore,
    opacityBefore,
    effectsBefore,
    textBefore,
    contentAfter,
    maskAfter,
    opacityAfter: 1,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [id],
    exec() {
      const doc = useDocumentStore()
      doc.setSpriteText(id, null, contentAfter)
      doc.setSpriteMask(id, maskAfter)
      doc.setOpacity(id, 1)
      doc.setEffects(id, NEUTRAL_EFFECTS)
    },
    undo() {
      const doc = useDocumentStore()
      doc.setSpriteText(id, textBefore, contentBefore)
      doc.setSpriteMask(id, maskBefore)
      doc.setOpacity(id, opacityBefore)
      doc.setEffects(id, effectsBefore)
    },
  }
}
