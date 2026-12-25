// composables/useInvertSpriteMaskCommand.ts
//
// Single construction path for the `invertSpriteMask` command — the ⌘I
// hotkey (src/hotkeys/registry.ts). One press with one or more non-pending
// sprites selected inverts each selected sprite's alpha mask per pixel
// (alpha → 255 − alpha, RGB preserved; the mask's RGB carries no meaning,
// only its alpha filters the sprite's content through the recomposite).
//
// One press over a multi-selection is one command: per-sprite before/after
// mask rasters stored parallel to the sprite ids (the ApplyFilterCommand
// pattern), captured as detached clones at build time so undo/redo replay
// byte-exact states even after unrelated edits. exec/undo route every swap
// through the document store's write funnel (`setSpriteMask`) so the
// composite is recomposited exactly like a brush stroke's commit. Ids that
// don't resolve are skipped silently — the action's availability gate
// already guarantees at least one resolvable, non-pending target.
//
// The ⌘I hotkey resolves into the `sprite-invert-mask` action
// (src/application/actions.ts), whose handler builds the command here and
// commits it through the application commit path. Selection is preserved
// (no declared policy).

import { cloneRasterSurface } from '@/canvas/raster'
import { type SpriteId, type RasterSurface } from '@/types/canvas'
import { createCommandId, type InvertSpriteMaskCommand } from '@/types/command'
import { useDocumentStore } from './useDocumentStore'

/**
 * Alpha-inverted clone of the source mask. Pixels are read back once and
 * written back once; alpha is the only channel touched, so undo/redo
 * round-trips byte-exactly.
 */
function invertMaskAlpha(source: RasterSurface): RasterSurface {
  const inverted = cloneRasterSurface(source)
  const image = inverted.ctx.getImageData(0, 0, source.width, source.height)
  const data = image.data
  for (let i = 0; i < data.length; i += 4) {
    data[i + 3] = 255 - data[i + 3]!
  }
  inverted.ctx.putImageData(image, 0, 0)
  inverted.markDirty()
  return inverted
}

export function createInvertSpriteMaskCommand(
  spriteIds: SpriteId[],
): InvertSpriteMaskCommand | null {
  const doc = useDocumentStore()
  const masksBefore: RasterSurface[] = []
  const masksAfter: RasterSurface[] = []
  const targets: SpriteId[] = []
  for (const id of spriteIds) {
    const sprite = doc.sprites.value.find((o) => o.id === id)
    if (!sprite || sprite.status.kind === 'pending') continue
    targets.push(id)
    masksBefore.push(cloneRasterSurface(sprite.mask))
    masksAfter.push(invertMaskAlpha(sprite.mask))
  }
  if (targets.length === 0) return null

  return {
    id: createCommandId(),
    kind: 'invertSpriteMask',
    spriteIds: targets,
    maskBefore: masksBefore,
    maskAfter: masksAfter,
    createdSpriteIds: [],
    deletedSpriteIds: [],
    modifiedSpriteIds: [...targets],
    exec() {
      const store = useDocumentStore()
      for (let i = 0; i < targets.length; i++) {
        store.setSpriteMask(targets[i]!, masksAfter[i]!)
      }
    },
    undo() {
      const store = useDocumentStore()
      for (let i = 0; i < targets.length; i++) {
        store.setSpriteMask(targets[i]!, masksBefore[i]!)
      }
    },
  }
}
