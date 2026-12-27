// composables/useDocumentStore.ts
//
// Module-singleton store for the active Document: plain Vue reactivity at
// module scope — no Pinia, no library — and
// `useDocumentStore()` returns the same state plus actions on every call.
//
// `addSprite` / `removeSprite` / `setVisible` / `setOpacity` / `rename` /
// `reorderGroup` are the single write funnels for their state slice:
// ordinary edits (opacity, visibility, z-order) reach them through
// command exec/undo closures dispatched by the application action
// registry (src/application/actions.ts), rename stays a deliberate
// non-undoable transition (src/application/rename.ts), and whole-document
// swaps go through the adoption path (src/application/adoption.ts).
// Generation submissions run through the effect runtime
// (src/application/jobEffects.ts) and touch this store only through the
// submission commands' exec/undo transitions. UI surfaces must not import
// this store directly — they
// read through `useDocumentReader` and write through the application
// entry points; the lint configuration enforces the boundary.
//
// Each CanvasSprite holds three
// RasterSurfaces — content, mask, composite — composited in place by the
// write-funnel methods (`setSpriteContent`, `setSpriteMask`) and then
// re-rendered via explicit Konva cache invalidation. The live Konva.Stage
// is registered separately in `useStageBridge` so the funnel can locate
// the live group without callers threading a stage reference through
// every API.

import { computed, reactive } from 'vue'
import { compositeThroughMask } from '@/canvas/raster'
import { createEmptyDocument } from '@/canvas/document'
import { identityTransform } from '@/canvas/geometry'
import { reorderGroupBlock } from '@/canvas/reorder'
import { clampOpacity } from '@/lib/clamp'
import { clampEffect, EFFECT_KEYS } from '@/canvas/effects'
import { flattenDocumentFitted } from '@/canvas/render'
import {
  type CanvasSprite,
  type CanvasSpriteGroup,
  type Document,
  type GroupId,
  type SpriteEffectKey,
  type SpriteEffects,
  type SpriteId,
  type SpriteText,
  type RasterSurface,
  type Transform,
} from '@/types/canvas'
import { clearSpriteImageCache, syncSpriteNodeTransform } from './konvaCache'
import { turnRaster, type QuarterTurns } from '@/canvas/orientation'
import { useStageBridge } from './useStageBridge'
import { recordDocumentTransition } from '@/application/journal'
import { randomUuid } from '@/lib/uuid'

interface State {
  document: Document
}

const state = reactive<State>({ document: createEmptyDocument() })

type RastersTurnedListener = (id: SpriteId, turns: QuarterTurns) => void
const rastersTurnedListeners: RastersTurnedListener[] = []

/** Calls `listener` after a sprite's rasters were turned: session state held in its pixels turns along. */
export function onSpriteRastersTurned(listener: RastersTurnedListener): void {
  rastersTurnedListeners.push(listener)
}

type RastersReplacedListener = (id: SpriteId) => void
const rastersReplacedListeners: RastersReplacedListener[] = []

/** Calls `listener` after a sprite's pixel grid was replaced: session state held in its pixels is void. */
export function onSpriteRastersReplaced(listener: RastersReplacedListener): void {
  rastersReplacedListeners.push(listener)
}

export function useDocumentStore() {
  function addSprite(sprite: CanvasSprite): void {
    state.document.sprites.push(sprite)
  }

  /**
   * Splice `sprite` directly above `sourceId` in z-order. When the source is
   * a group member the sprite joins its block (descendant placement: the
   * copy sits above its source inside the block and extends
   * `group.spriteIds`), keeping the contiguity invariant intact. Loose
   * sources just get the sprite above them. Used by the duplicate and Magic
   * Mask cut-out execs; generation results that land on top of the stack
   * still go through `addSprite`.
   */
  function insertSpriteAbove(sourceId: SpriteId, sprite: CanvasSprite): void {
    const list = state.document.sprites
    const index = list.findIndex((o) => o.id === sourceId)
    if (index < 0) return
    list.splice(index + 1, 0, sprite)
    const group = findGroupOf(sourceId)
    if (group) {
      const memberIndex = group.spriteIds.indexOf(sourceId)
      if (memberIndex >= 0) group.spriteIds.splice(memberIndex + 1, 0, sprite.id)
    }
  }

  /**
   * Ungroup: members leave their group's `spriteIds` and become loose rows.
   * A member already at a block edge stays in place; a member strictly
   * between two remaining members would hole the block (the remaining ids
   * would no longer be consecutive), so it is relocated to the nearer block
   * edge instead (ties → above) — the z-order of the remaining members is
   * untouched. Emptied group records disappear. Used by the ungroup command
   * (⌘⇧G, panel affordance, drag-out); membership-only drops that keep the
   * sprite in the array in a legal position go through `removeFromGroups`.
   */
  function ungroupSprites(spriteIds: SpriteId[]): void {
    for (const id of spriteIds) {
      const group = findGroupOf(id)
      if (!group) continue
      const list = state.document.sprites
      const index = list.findIndex((o) => o.id === id)
      if (index < 0) {
        removeFromGroups([id])
        continue
      }
      const remaining = group.spriteIds.filter((member) => member !== id)
      if (remaining.length === 0) {
        // Last member: the record disappears, the sprite stays where it is.
        const recordIndex = state.document.groups.indexOf(group)
        if (recordIndex >= 0) state.document.groups.splice(recordIndex, 1)
        continue
      }
      const indices = remaining
        .map((member) => list.findIndex((o) => o.id === member))
        .filter((i) => i >= 0)
      const start = Math.min(...indices)
      const end = Math.max(...indices)
      if (!(start < index && index < end)) {
        // Edge position (or an unsanctioned span state that isn't split):
        // plain membership removal keeps the block contiguous.
        removeFromGroups([id])
        continue
      }
      // Strictly between two remaining members: relocate to the nearer edge.
      const leaving = list[index]
      if (!leaving) continue
      const target = end - index <= index - start ? end : start
      list.splice(index, 1)
      list.splice(target, 0, leaving)
      group.spriteIds = remaining
    }
  }

  function removeSprite(id: SpriteId): void {
    const index = state.document.sprites.findIndex((o) => o.id === id)
    if (index >= 0) state.document.sprites.splice(index, 1)
    // Group maintenance per the contiguity invariant: a deleted sprite
    // leaves its group's `spriteIds`; an emptied group record disappears.
    removeFromGroups([id])
  }

  function setVisible(id: SpriteId, visible: boolean): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (sprite) sprite.visible = visible
  }

  /** Clamped through the shared opacity clamp (see `clampOpacity`). */
  function setOpacity(id: SpriteId, opacity: number): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (sprite) sprite.opacity = clampOpacity(opacity)
  }

  /**
   * One effect value, clamped into its range (see `clampEffect`). Plain
   * mutation like `setOpacity`: the rasters are never touched — effects
   * apply at render and bake time.
   */
  function setEffect(id: SpriteId, key: SpriteEffectKey, value: number): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (sprite) sprite.effects[key] = clampEffect(key, value)
  }

  /**
   * Replace a sprite's whole effects record (copied, each value clamped) —
   * the restore path for commands that snapshot full records.
   */
  function setEffects(id: SpriteId, effects: SpriteEffects): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (!sprite) return
    for (const key of EFFECT_KEYS) sprite.effects[key] = clampEffect(key, effects[key])
  }

  /**
   * Set a sprite's display name; `null` clears it (UI falls back to the id
   * slice). Plain mutation like `setVisible`/`setOpacity` — deliberately not
   * undoable. Silent no-op when the id doesn't resolve.
   */
  function rename(id: SpriteId, name: string | null): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (sprite) sprite.name = name
  }

  // -------------------------------------------------------------------------
  // Groups — contiguous z-blocks. Every mutation of document.groups or of a
  // group's membership routes through these actions so the invariants
  // documented on `CanvasSpriteGroup` hold by construction.
  // -------------------------------------------------------------------------

  /** The group a sprite belongs to, or undefined for a loose sprite. */
  function findGroupOf(spriteId: SpriteId): CanvasSpriteGroup | undefined {
    return state.document.groups.find((group) => group.spriteIds.includes(spriteId))
  }

  /** Drop ids from every group's `spriteIds`; an emptied group disappears. */
  function removeFromGroups(spriteIds: SpriteId[]): void {
    const gone = new Set(spriteIds)
    const groups = state.document.groups
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i]
      if (!group) continue
      const remaining = group.spriteIds.filter((id) => !gone.has(id))
      if (remaining.length === group.spriteIds.length) continue
      if (remaining.length === 0) groups.splice(i, 1)
      else group.spriteIds = remaining
    }
  }

  /**
   * Group the given sprites: they are spliced into one contiguous block at
   * the topmost member's position (everything between formerly separate
   * members ends up below the block) and a new group record is appended.
   * When the call comes from a command's redo, `preset` re-registers the
   * same record (id/name/visibility preserved, membership recomputed from the
   * splice) so replay is deterministic. Returns the group id.
   */
  function createGroups(spriteIds: SpriteId[], name?: string, preset?: CanvasSpriteGroup): GroupId {
    const list = state.document.sprites
    const members = spriteIds
      .map((id) => ({ id, index: list.findIndex((o) => o.id === id) }))
      .filter((m) => m.index >= 0)
      .sort((a, b) => a.index - b.index)
    if (members.length === 0) throw new Error('createGroups: no sprites resolved')

    // Single membership: the members leave any groups they already belong
    // to (an emptied record disappears) before the new block is built.
    removeFromGroups(spriteIds)

    // Remove members high→low, then insert the block so its top edge sits
    // where the topmost member was: insertAt = topIndex − (members − 1).
    const topIndex = members[members.length - 1]?.index ?? 0
    const block: CanvasSprite[] = []
    for (let i = members.length - 1; i >= 0; i--) {
      const index = members[i]?.index
      if (index === undefined) continue
      const [removed] = list.splice(index, 1)
      if (removed) block.unshift(removed)
    }
    list.splice(topIndex - (members.length - 1), 0, ...block)

    const record: CanvasSpriteGroup = {
      id: preset?.id ?? (randomUuid() as GroupId),
      name: preset?.name ?? name ?? `Group ${state.document.groups.length + 1}`,
      spriteIds: block.map((sprite) => sprite.id),
      visible: preset?.visible ?? true,
      collapsed: preset?.collapsed ?? false,
    }
    state.document.groups.push(record)
    return record.id
  }

  /** Remove a group record; its members stay in place as loose sprites. */
  function dissolveGroup(groupId: GroupId): void {
    const groups = state.document.groups
    const index = groups.findIndex((group) => group.id === groupId)
    if (index >= 0) groups.splice(index, 1)
  }

  /**
   * Move sprites into the target group's block: they are spliced out of
   * their current position(s) and inserted at `targetIndex` (an index in
   * the pre-move array — "before the sprite currently at that index"),
   * clamped into the target block's range so the block stays contiguous.
   * Both `spriteIds` lists are updated; the moved sprites' relative z-order
   * is preserved.
   */
  function moveSpritesToGroup(spriteIds: SpriteId[], groupId: GroupId, targetIndex: number): void {
    const group = state.document.groups.find((g) => g.id === groupId)
    if (!group) return
    const list = state.document.sprites
    // Resolve against the live array and normalize to ascending index order
    // so the moved sprites keep their current relative z-order regardless of
    // the caller's id order.
    const entries = spriteIds
      .map((id) => {
        const index = list.findIndex((o) => o.id === id)
        return index >= 0 ? { sprite: list[index], index } : null
      })
      .filter((entry) => entry !== null)
      .sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))
    if (entries.length === 0) return
    const moved = entries.map((entry) => entry.sprite).filter((o) => o !== undefined)
    const originalIndices = entries.map((entry) => entry.index)

    // They leave whatever block they were in first (this may dissolve that
    // group if they were its last members — if the dissolved group IS the
    // target, re-register it below so the move can proceed).
    removeFromGroups(spriteIds)
    if (!state.document.groups.includes(group)) state.document.groups.push(group)

    // Insertion point: `targetIndex` names an index in the pre-move array,
    // adjusted by how many moved sprites sat before it.
    const removedBeforeCount = originalIndices.filter((index) => index < targetIndex).length
    for (let i = originalIndices.length - 1; i >= 0; i--) {
      const index = originalIndices[i]
      if (index !== undefined) list.splice(index, 1)
    }

    // Target block range after the removal (its members were untouched).
    const blockStart = list.findIndex((o) => o.id === group.spriteIds[0])
    if (blockStart < 0) return
    const memberCount = group.spriteIds.length
    const blockEnd = blockStart + memberCount // exclusive, pre-insert
    const insertAt = Math.min(Math.max(targetIndex - removedBeforeCount, blockStart), blockEnd)
    list.splice(insertAt, 0, ...moved)

    // Membership = the block's ids in ascending array order — the block now
    // also contains the moved sprites, so it spans memberCount + moved.
    group.spriteIds = list
      .slice(blockStart, blockStart + memberCount + moved.length)
      .map((sprite) => sprite.id)
  }

  /**
   * Move a group's whole contiguous block as a unit. The block splice is
   * the shared `reorderGroupBlock` primitive (same behavior as the reorder
   * planner); blocks stay contiguous through both directions and other
   * groups are never split — by the single-membership invariant their
   * members are entirely outside this block, so membership never changes.
   */
  function reorderGroup(groupId: GroupId, targetIndex: number): void {
    const group = state.document.groups.find((g) => g.id === groupId)
    if (!group) return
    const others = state.document.groups
      .filter((other) => other.id !== groupId)
      .map((other) => other.spriteIds)
    reorderGroupBlock(
      state.document.sprites,
      (sprite) => sprite.id,
      group.spriteIds,
      targetIndex,
      others,
    )
  }

  /** Plain state op, like `rename`. */
  function renameGroup(groupId: GroupId, name: string): void {
    const group = state.document.groups.find((g) => g.id === groupId)
    if (group) group.name = name
  }

  /** Plain state op, like `setVisible` — member visibility flags are never written. */
  function setGroupVisible(groupId: GroupId, visible: boolean): void {
    const group = state.document.groups.find((g) => g.id === groupId)
    if (group) group.visible = visible
  }

  /**
   * Sprites Panel collapse state — a deliberate non-command document
   * transition like `setPanZoom`: persisted and autosaved, no history entry.
   */
  function setGroupCollapsed(groupId: GroupId, collapsed: boolean): void {
    const group = state.document.groups.find((g) => g.id === groupId)
    if (!group || group.collapsed === collapsed) return
    group.collapsed = collapsed
    recordDocumentTransition('group-collapse', `group ${groupId} collapsed=${collapsed}`)
  }

  /**
   * Replace one group's membership order — membership only, name and
   * visibility untouched (a command undo must not clobber a later non-command
   * rename; whole-record restores are `restoreGroupRecord`'s business).
   * Used by the reorderSprites command's exec/undo with its membership-only
   * snapshots.
   */
  function setGroupMembership(groupId: GroupId, spriteIds: readonly SpriteId[]): void {
    const group = state.document.groups.find((g) => g.id === groupId)
    if (group) group.spriteIds = [...spriteIds]
  }

  /**
   * Rewrite the sprite array to the given id order (unknown ids skipped;
   * sprites missing from `order` keep their relative order at the end).
   * Membership blocks stay contiguous — this only permutes the array, and
   * whole blocks travel together when the order came from a valid state.
   * Used by command undo/redo that snapshot full z-orders.
   */
  function applySpriteOrder(order: SpriteId[]): void {
    const list = state.document.sprites
    const position = new Map<SpriteId, number>()
    order.forEach((id, index) => position.set(id, index))
    const ordered = list
      .filter((sprite) => position.has(sprite.id))
      .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0))
    const extras = list.filter((sprite) => !position.has(sprite.id))
    list.splice(0, list.length, ...ordered, ...extras)
  }

  /**
   * Restore one group record after an undo snapshot: replaces an existing
   * record with the same id in place, or re-registers the record when it
   * disappeared (e.g. it was dissolved when its last member was deleted).
   * Command constructors snapshot copies and call this in their undo.
   */
  function restoreGroupRecord(record: CanvasSpriteGroup): void {
    const groups = state.document.groups
    const index = groups.findIndex((group) => group.id === record.id)
    // Collapse is outside the undo history: a record still present keeps
    // its current collapse state; a re-registered one gets the snapshot's.
    const copy: CanvasSpriteGroup = {
      id: record.id,
      name: record.name,
      spriteIds: [...record.spriteIds],
      visible: record.visible,
      collapsed: index >= 0 ? (groups[index]?.collapsed ?? false) : record.collapsed,
    }
    if (index >= 0) groups.splice(index, 1, copy)
    else groups.push(copy)
  }

  /**
   * The single viewport write funnel — wheel/drag in CanvasStage and the
   * fit actions all land here. A deliberate non-command document
   * transition, journaled like rename (no history entry); no-op detection
   * is left to the callers (e.g. the fit actions skip on empty bounds).
   */
  function setPanZoom(panX: number, panY: number, zoom: number): void {
    state.document.canvasSettings.panX = panX
    state.document.canvasSettings.panY = panY
    state.document.canvasSettings.zoom = zoom
    recordDocumentTransition('viewport-pan-zoom', `pan=(${panX}, ${panY}) zoom=${zoom}`)
  }

  function setStatusIdle(id: SpriteId): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (sprite && sprite.status.kind === 'pending') sprite.status = { kind: 'idle' }
  }

  /**
   * Apply a list of transforms to the matching sprites, in order. Used by the
   * TransformSpritesCommand exec/undo closures — the only legal caller, so
   * mid-drag reactive re-renders don't fight the Transformer's in-flight
   * mutation. Konva writes its own version of the gesture's transform into
   * the live node, and the reactive binding only carries values that changed
   * in the document, so the node is set explicitly.
   */
  function applyTransforms(transforms: { spriteId: SpriteId; transform: Transform }[]): void {
    for (const { spriteId, transform } of transforms) {
      const sprite = state.document.sprites.find((o) => o.id === spriteId)
      if (!sprite) continue
      sprite.transform.x = transform.x
      sprite.transform.y = transform.y
      sprite.transform.scaleX = transform.scaleX
      sprite.transform.scaleY = transform.scaleY
      sprite.transform.rotation = transform.rotation
      syncSpriteNodeTransform(useStageBridge().activeStage(), spriteId, transform)
    }
  }

  /**
   * Turn all three rasters of a sprite clockwise by quarter turns. The new
   * surfaces, the composite included, replace the old ones by identity: a
   * sideways turn swaps their width and height. The caller applies the
   * transform that goes with the turn.
   */
  function turnSpriteRasters(id: SpriteId, turns: QuarterTurns): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (!sprite) return
    sprite.content = turnRaster(sprite.content, turns)
    sprite.mask = turnRaster(sprite.mask, turns)
    sprite.composite = turnRaster(sprite.composite, turns)
    clearSpriteImageCache(useStageBridge().activeStage(), id)
    for (const listener of rastersTurnedListeners) listener(id, turns)
  }

  /**
   * Replace a sprite's content and mask with rasters of another size and
   * build a new composite for them; all three replace the old surfaces by
   * identity. The caller applies the transform that goes with the new size.
   */
  function replaceSpriteRasters(id: SpriteId, content: RasterSurface, mask: RasterSurface): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (!sprite) return
    sprite.content = content
    sprite.mask = mask
    sprite.composite = compositeThroughMask(content, mask)
    clearSpriteImageCache(useStageBridge().activeStage(), id)
    for (const listener of rastersReplacedListeners) listener(id)
  }

  /**
   * The single recomposite path. Rebuilds `sprite.composite` from
   * `sprite.content` filtered through `sprite.mask`'s alpha via the shared
   * compositing primitive (canvas/raster `compositeThroughMask`). Mutates
   * `sprite.composite` in place — its identity is stable so reactivity
   * doesn't fire — and explicitly invalidates the Konva.Image cache on
   * the live group via `clearSpriteImageCache`. The cache invalidation
   * is mandatory because `composite` is the same RasterSurface instance
   * across mutations, so the Vue binding in WorldSpriteNode never sees a
   * change to react to.
   */
  function recomposite(sprite: CanvasSprite): void {
    compositeThroughMask(sprite.content, sprite.mask, sprite.composite)
    clearSpriteImageCache(useStageBridge().activeStage(), sprite.id)
  }

  /**
   * Replace `sprite.content` with `surface` and recomposite. Silent no-op
   * when the id doesn't resolve — callers in undo paths use this without
   * a separate existence check.
   */
  function setSpriteContent(id: SpriteId, surface: RasterSurface): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (!sprite) return
    sprite.content = surface
    recomposite(sprite)
  }

  /**
   * Set a sprite's text record together with the content raster rendered
   * from it, and recomposite. `null` clears the record (rasterize): the
   * content stays exactly as it is. The surface replaces the content by
   * identity, as every content swap does, so commands can keep the old
   * surface as their undo snapshot (@doc docs/frontend/text-boxes.md#editing).
   */
  function setSpriteText(id: SpriteId, text: SpriteText | null, content: RasterSurface): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (!sprite) return
    sprite.text = text ? { ...text } : null
    if (sprite.content !== content) {
      sprite.content = content
      recomposite(sprite)
    }
  }

  /**
   * Replace `sprite.mask` with `surface` and recomposite.
   */
  function setSpriteMask(id: SpriteId, surface: RasterSurface): void {
    const sprite = state.document.sprites.find((o) => o.id === id)
    if (!sprite) return
    sprite.mask = surface
    recomposite(sprite)
  }

  /**
   * Same composite pass as the flatten render, but the surface is sized to
   * the union bounding box of the visible, non-pending sprites — the export
   * picture fits its content instead of the configured canvas frame.
   */
  function flattenFitted(): RasterSurface {
    return flattenDocumentFitted(state.document)
  }

  /**
   * Swap the entire reactive document — the single load path shared by
   * startup restore (IDB blob) and the adoption handlers.
   * Plain reassignment: the `document` computed re-evaluates, deep watchers
   * (autosave) see the new sprite and schedule a save of it, and the
   * v-for-driven Konva layer re-renders from the fresh sprite list.
   * Callers own session-state consequences (selection etc.) — the
   * adoption path in src/application/adoption.ts centralizes them.
   */
  function replaceDocument(next: Document): void {
    state.document = next
  }

  /** The document's display name (also its file name in the projects folder). Plain state op, like `rename`. */
  function setDocumentName(name: string): void {
    state.document.name = name
  }

  return {
    document: computed(() => state.document),
    sprites: computed(() => state.document.sprites),
    groups: computed(() => state.document.groups),
    canvasSettings: computed(() => state.document.canvasSettings),
    identityTransform,
    addSprite,
    insertSpriteAbove,
    removeSprite,
    setVisible,
    setOpacity,
    setEffect,
    setEffects,
    rename,
    findGroupOf,
    createGroups,
    dissolveGroup,
    moveSpritesToGroup,
    reorderGroup,
    removeFromGroups,
    ungroupSprites,
    renameGroup,
    setGroupVisible,
    setGroupCollapsed,
    setGroupMembership,
    applySpriteOrder,
    restoreGroupRecord,
    setPanZoom,
    setStatusIdle,
    applyTransforms,
    turnSpriteRasters,
    replaceSpriteRasters,
    setSpriteContent,
    setSpriteText,
    setSpriteMask,
    flattenFitted,
    replaceDocument,
    setDocumentName,
  }
}
