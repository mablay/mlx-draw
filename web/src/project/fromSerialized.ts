// project/fromSerialized.ts
//
// Reconstruction helper: turn a codec-decoded
// project (`DecodedProject` — JSON metadata + per-sprite content/mask
// surfaces) back into a `Document` of `CanvasSprite`s. Every decoded sprite
// is idle (pending sprites never reach the file), z-order is the
// metadata array order (= frame order), and each composite is recomputed from
// content × mask through the shared compositing primitive (the composite is
// never stored). Pure module: no Vue imports, no store access — callers
// hand the result to `useDocumentStore().replaceDocument` and own any
// session-state consequences (selection etc.).

import { compositeThroughMask } from '@/canvas/raster'
import { assembleSprite } from '@/canvas/sprite'
import { EFFECT_KEYS, clampEffect, neutralEffects } from '@/canvas/effects'
import { normalizeSpriteText } from '@/canvas/text'
import {
  type CanvasSprite,
  type CanvasSpriteGroup,
  type Document,
  type GroupId,
  type SerializedCanvasSprite,
  type SerializedCanvasSpriteGroup,
  type SpriteEffects,
  type SpriteId,
  type SpriteProvenance,
} from '@/types/canvas'
import type { DecodedFramePair, DecodedProject } from '@/project/codec'

/**
 * The sparse effects key decoded: a missing key or a missing / non-finite
 * value is neutral; present values are clamped into their range.
 */
function effectsFromSerialized(raw: unknown): SpriteEffects {
  const effects = neutralEffects()
  if (typeof raw !== 'object' || raw === null) return effects
  const record = raw as Partial<Record<keyof SpriteEffects, unknown>>
  for (const key of EFFECT_KEYS) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) effects[key] = clampEffect(key, value)
  }
  return effects
}

/** The provenance record, or null for a kind this version does not know. */
function provenanceFromSerialized(
  raw: SpriteProvenance | null | undefined,
): SpriteProvenance | null {
  if (!raw) return null
  const known = raw.mode === 'entityMask' || raw.mode === 'objectRemoval' || 'prompt' in raw
  return known ? { ...raw } : null
}

/**
 * Rebuild one `CanvasSprite` from its serialized metadata and its decoded
 * content/mask pair. Copies name/transform/provenance out of the metadata
 * (the other direction of `serializeSprite`) and assigns
 * `status: { kind: 'idle' }`.
 */
export function spriteFromSerialized(
  serialized: SerializedCanvasSprite,
  pair: DecodedFramePair,
): CanvasSprite {
  const { content, mask } = pair
  if (content.width !== mask.width || content.height !== mask.height) {
    throw new Error(
      `sprite "${serialized.id}": content surface is ${content.width}×${content.height} but mask is ${mask.width}×${mask.height}`,
    )
  }
  if (!serialized.transform) throw new Error(`sprite "${serialized.id}" has no transform`)
  return assembleSprite(
    // A fresh composite surface here (sprites aren't rendered yet), so no
    // Konva cache invalidation is needed; the whole layer re-renders after
    // replaceDocument.
    { content, mask, composite: compositeThroughMask(content, mask) },
    {
      id: serialized.id,
      name: serialized.name ?? null,
      transform: { ...serialized.transform },
      opacity: serialized.opacity ?? 1,
      effects: effectsFromSerialized(serialized.effects),
      // The stored raster is kept as saved, never re-rendered on load; an
      // invalid record decodes as a plain sprite.
      text: normalizeSpriteText(serialized.text),
      visible: serialized.visible !== false,
      status: { kind: 'idle' },
      provenance: provenanceFromSerialized(serialized.provenance),
    },
  )
}

/**
 * Groups decode (additive optional `groups` key): a missing or invalid key
 * yields `[]`; entries referencing unknown sprite ids or violating the
 * contiguity invariant (members not one consecutive, id-order-matched range
 * in `sprites`, or a sprite already claimed by an earlier group) are dropped
 * record-by-record. Most app-written files satisfy the invariant, but the
 * stale member order a within-block reorder leaves behind is saved as-is,
 * so the tolerance also guards the app's own records, not only hand-edited
 * files.
 */
function groupsFromSerialized(
  raw: SerializedCanvasSpriteGroup[] | undefined,
  sprites: CanvasSprite[],
): CanvasSpriteGroup[] {
  if (!Array.isArray(raw)) return []
  const indexOf = new Map<string, number>()
  sprites.forEach((sprite, index) => indexOf.set(sprite.id, index))
  const claimed = new Set<number>()
  const groups: CanvasSpriteGroup[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const { id, name, spriteIds, visible, collapsed } =
      entry as Partial<SerializedCanvasSpriteGroup>
    if (typeof id !== 'string' || typeof name !== 'string') continue
    if (!Array.isArray(spriteIds) || spriteIds.length === 0) continue
    if (spriteIds.some((memberId) => typeof memberId !== 'string' || !indexOf.has(memberId))) {
      continue
    }
    const indices = spriteIds.map((memberId) => indexOf.get(memberId) ?? -1)
    const contiguous = indices.every((value, i) => i === 0 || value === indices[i - 1]! + 1)
    if (!contiguous) continue
    if (indices.some((value) => claimed.has(value))) continue // single membership
    for (const value of indices) claimed.add(value)
    groups.push({
      id: id as GroupId,
      name,
      spriteIds: [...spriteIds] as SpriteId[],
      // Anything but an explicit false is visible.
      visible: visible !== false,
      collapsed: collapsed === true,
    })
  }
  return groups
}

/**
 * The full decode → Document reconstruction: validate the triplet count
 * against the metadata (the same 1:1 pairing the encoder wrote), then rebuild
 * every sprite in array order. Throws on a metadata/frame mismatch so a
 * corrupt or hand-edited file fails loudly instead of silently dropping
 * sprites or mispairing content/mask frames.
 */
export function fromSerialized(decoded: DecodedProject): Document {
  const { meta, triplets } = decoded
  if (triplets.length !== meta.sprites.length) {
    throw new Error(
      `project metadata/frame mismatch: ${meta.sprites.length} sprites in metadata but ${triplets.length} decoded content/mask pairs`,
    )
  }
  const sprites = meta.sprites.map((serialized, index) => {
    const pair = triplets[index]
    if (!pair) throw new Error(`no decoded surfaces for sprite index ${index} ("${serialized.id}")`)
    return spriteFromSerialized(serialized, pair)
  })
  return {
    id: meta.id,
    name: meta.name,
    canvasSettings: { ...meta.canvasSettings },
    sprites,
    groups: groupsFromSerialized(meta.groups, sprites),
  }
}
