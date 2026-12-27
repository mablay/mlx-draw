// types/command.ts
//
// The undo/redo unit. The base `Command` interface carries the fields every
// command has (id, kind, exec, undo); each individual kind extends it with
// the data fields specific to that kind and narrows `kind` to its own
// literal. The discriminated `AnyCommand` union is the type used by the
// stack and by any caller that handles commands generically.
//
// See @doc docs/commands.md for what is and isn't a command and why.

import {
  type CanvasSprite,
  type CanvasSpriteGroup,
  type Document,
  type GenerationParams,
  type GroupId,
  type SpriteEffectKey,
  type SpriteEffects,
  type SpriteId,
  type SpriteText,
  type RasterSurface,
  type Transform,
} from './canvas.js'
import { type BrushTarget } from './brush.js'
import type { QuarterTurns } from '@/canvas/orientation'
import { randomUuid } from '@/lib/uuid'

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

type Brand<T, B extends string> = T & { readonly __brand: B }
export type CommandId = Brand<string, 'CommandId'>

export function createCommandId(): CommandId {
  return randomUuid() as CommandId
}

// ---------------------------------------------------------------------------
// Committed-command metadata
// ---------------------------------------------------------------------------

/**
 * Serializable summary of one command transition the stack completed —
 * returned by `push`/`undo`/`redo` and carried into the application journal
 * (see src/application/journal.ts) so callers and the agent bridge can
 * report affected sprite ids without re-deriving them from stack state.
 * Metadata only — never the command's closures or rasters.
 */
export interface CommittedCommand {
  id: CommandId
  kind: CommandKind
  createdSpriteIds: SpriteId[]
  deletedSpriteIds: SpriteId[]
  modifiedSpriteIds: SpriteId[]
}

/** Extract the committed-transition metadata from a command (metadata only). */
export function committedMetadata(command: AnyCommand): CommittedCommand {
  return {
    id: command.id,
    kind: command.kind,
    createdSpriteIds: [...command.createdSpriteIds],
    deletedSpriteIds: [...command.deletedSpriteIds],
    modifiedSpriteIds: [...command.modifiedSpriteIds],
  }
}

// ---------------------------------------------------------------------------
// Selection policy + undo outcome
// ---------------------------------------------------------------------------

/**
 * Declared selection outcome of one command transition, applied centrally
 * by the command stack (never inside `exec`/`undo` closures). `undefined`
 * — the field omitted — preserves the current selection; an explicit
 * policy replaces, clears, or trims it:
 *
 * - `{ replace: ids }` — the selection becomes exactly `ids` (creation,
 *   generation-submission undo, …).
 * - `{ clear: true }` — the selection is emptied (Magic Mask Copy undo without a source).
 * - `{ remove: ids, fallback }` — exactly those ids are dropped from the
 *   selection, everything else stays (delete commands, which remove only
 *   the ids that actually went away). When that empties the selection,
 *   `fallback` is selected instead; `null` leaves it empty.
 */
export type SelectionPolicy =
  | { replace: readonly SpriteId[] }
  | { clear: true }
  | { remove: readonly SpriteId[]; fallback: SpriteId | null }

/**
 * Result of a command's `undo`. Every command defaults to `'redoable'` —
 * undo moves it onto the redo branch. A `'nonRedoable'` outcome marks the
 * transition irreversible: the command is consumed by the undo (it never
 * reaches the redo branch) and the whole existing redo branch is discarded
 * so history stays linear. Used by generation-submission undo (the
 * asynchronous job cannot be re-run by redo — see @doc docs/commands.md).
 */
export type UndoOutcome = 'redoable' | 'nonRedoable'

// ---------------------------------------------------------------------------
// Filter spec
// ---------------------------------------------------------------------------

/**
 * Filters are a closed set (blur/noise). Modelled as a discriminated
 * union so each filter's parameters are typed exactly. Adding a new filter
 * means extending this union — the alternative `Record<string, number>`
 * would defer that error to runtime.
 */
type FilterSpec = { kind: 'blur'; radius: number } | { kind: 'noise'; amount: number }

// ---------------------------------------------------------------------------
// CommandKind — closed set of every command the app supports
// ---------------------------------------------------------------------------

/**
 * Adding a new command means extending this union AND defining a new
 * interface below that extends `Command` with the kind's specific data.
 */
type CommandKind =
  | 'paintStroke'
  | 'fillSprite'
  | 'applyFilter'
  | 'cropSprite'
  | 'transformSprites'
  | 'setSpriteOpacity'
  | 'setSpriteEffect'
  | 'toggleSpriteVisibility'
  | 'setGroupVisibility'
  | 'reorderSprites'
  | 'deleteSprites'
  | 'duplicateSprites'
  | 'flattenSprite'
  | 'mergeSprites'
  | 'turnSprite3d'
  | 'liquifySprite'
  | 'liquifyRect'
  | 'invertSpriteMask'
  | 'pasteFromClipboard'
  | 'createEmptySprite'
  | 'createTextSprite'
  | 'setSpriteText'
  | 'copyWithinMask'
  | 'removeWithinMask'
  | 'isolateWithinMask'
  | 'importImage'
  | 'submitTextToImage'
  | 'submitRedraw'
  | 'createGroup'
  | 'deleteGroup'
  | 'moveSpritesBetweenGroups'
  | 'reorderGroup'

// ---------------------------------------------------------------------------
// Command — base interface that every kind extends
// ---------------------------------------------------------------------------

/**
 * The fields every command carries. Individual kinds extend this with the
 * data specific to that kind and narrow `kind` to their own literal so the
 * discriminated `AnyCommand` union narrows correctly.
 *
 * `exec` and `undo` are closures captured at construction time rather than
 * dispatched via a central `switch (kind)`:
 *  - The construction site already has every value needed to express both
 *    directions inline, so capturing it there is the simplest place to do it.
 *  - Adding a new command kind is local — no central registry to update.
 *  - The undo of a destructive op (delete, paste) can be a different `kind`
 *    than the forward op (re-create, delete-pasted), without a single
 *    dispatcher needing to know about both ends.
 *  - created, deleted and modified sprite IDs can be used to update the canvas
 *    automatically instead of a command implementation detail.
 *
 * Selection is NOT written inside the closures: each kind declares its
 * selection outcome through `selectionOnExec`/`selectionOnUndo`
 * (see `SelectionPolicy`) and the command stack applies it after every
 * exec, undo, and redo. An omitted field preserves the selection.
 */
interface Command {
  id: CommandId
  kind: CommandKind
  /** sprites created during this commands execution. Treat as deletedSpriteIds on _undo_. */
  createdSpriteIds: SpriteId[]
  /** sprites deleted during this commands execution. Treat as createdSpriteIds on _undo_. */
  deletedSpriteIds: SpriteId[]
  /** sprites modified during this commands execution. */
  modifiedSpriteIds: SpriteId[]
  /** Selection outcome applied after the initial exec and after redo. */
  selectionOnExec?: SelectionPolicy
  /** Selection outcome applied after undo. */
  selectionOnUndo?: SelectionPolicy
  /** Forward effect — also the redo. */
  exec: (doc: Document) => void
  /** Reverse effect; may return `'nonRedoable'` for an irreversible transition. */
  undo: (doc: Document) => UndoOutcome | void
}

// ---------------------------------------------------------------------------
// Per-command kinds
// ---------------------------------------------------------------------------

/**
 * A full brush stroke, captured at pointerup. Stamps were accumulated in a
 * scratch buffer at full strength; the stroke opacity was applied exactly
 * once when this command was constructed. The `before`/`after` rasters are
 * snapshots of the touched layer (`content` or `mask`) in the target's
 * local space and have identical dimensions — strokes never change native
 * resolution.
 *
 * `layer` separates which of the two per-sprite layers the stroke wrote
 * into — needed for undo because each layer has its own raster, and the
 * composite is rebuilt from both. Sprite-content strokes write `content`;
 * sprite-alpha strokes write `mask`.
 *
 * The target shape is `BrushTarget` rather than re-declared here, so the
 * brush code path and the undo code path can never disagree about what a
 * stroke is "on". Note that `BrushTarget` does not currently include an
 * empty-sprite-content variant — an empty sprite, once `createEmptySprite`
 * has run, is just a regular CanvasSprite and is painted via `sprite-content`
 * with its new id.
 */
export interface PaintStrokeCommand extends Command {
  kind: 'paintStroke'
  target: BrushTarget
  layer: 'content' | 'mask'
  before: RasterSurface
  after: RasterSurface
}

/**
 * One semantic fill: the target sprite's entire content replaced with one
 * opaque `#RRGGBB` color at the sprite's own native resolution (no
 * resample — same dimensions as the pre-fill content). Everything else
 * about the sprite is untouched — the alpha mask keeps filtering the new
 * solid content in the recomposite, and opacity, transform, visibility,
 * group membership, status and provenance are never written. Detached
 * before/after content snapshots captured at construction time give
 * byte-exact undo/redo. An already-solid content raster (every pixel
 * already the exact target color, fully opaque) builds nothing — the
 * factory returns null and no history entry exists.
 */
export interface FillSpriteCommand extends Command {
  kind: 'fillSprite'
  spriteId: SpriteId
  contentBefore: RasterSurface
  contentAfter: RasterSurface
}

/**
 * One filter confirmation, applied to one or more selected sprites in a
 * single operation. Per-sprite rasters are stored parallel to `spriteIds`
 * so undo restores each sprite to its own pre-filter raster, even if the
 * filter has different visual effects at different sizes.
 */
interface ApplyFilterCommand extends Command {
  kind: 'applyFilter'
  spriteIds: SpriteId[]
  filter: FilterSpec
  rasterBefore: RasterSurface[]
  rasterAfter: RasterSurface[]
}

/**
 * One applied crop: the kept rect of the sprite's content and mask replaces
 * both rasters. The new rasters differ in size, and possibly in density, so
 * the transform and the blur (held in raster pixels) change with them to
 * keep the picture where and as it was. Undo restores all four exactly;
 * selection is preserved.
 */
export interface CropSpriteCommand extends Command {
  kind: 'cropSprite'
  spriteId: SpriteId
  contentBefore: RasterSurface
  maskBefore: RasterSurface
  contentAfter: RasterSurface
  maskAfter: RasterSurface
  transformBefore: Transform
  transformAfter: Transform
  blurBefore: number
  blurAfter: number
}

/**
 * One drag, one command — even when the gesture combined move + scale +
 * rotate. Carrying per-sprite transforms parallel to `spriteIds` means a
 * multi-selection drag (group transform) is a single undoable unit, not
 * one per sprite, with each sprite's own before/after preserved.
 */
export interface TransformSpritesCommand extends Command {
  kind: 'transformSprites'
  spriteIds: SpriteId[]
  transformBefore: Transform[]
  transformAfter: Transform[]
  /** Clockwise quarter turns of each sprite's rasters that `transformAfter` relies on. */
  quarterTurns: QuarterTurns[]
}

/**
 * One slider gesture or panel value set over one or more sprites: per-id
 * before/after opacity scalars in parallel arrays (multi-sprite sets are a
 * single undoable unit). Callers pass the pre-transition value as `before`,
 * so a slider draft session that previewed into the live document commits
 * its captured draft value, not the already-previewed store state.
 */
export interface SetSpriteOpacityCommand extends Command {
  kind: 'setSpriteOpacity'
  spriteIds: SpriteId[]
  opacityBefore: number[]
  opacityAfter: number[]
}

/**
 * One visibility press (panel row toggle or the `h` selection toggle): a
 * uniform target state for the whole set. Per-sprite before values are
 * captured parallel to `spriteIds`; sprites already at the target are
 * excluded at build time, so a press that changes nothing builds nothing.
 */
export interface ToggleSpriteVisibilityCommand extends Command {
  kind: 'toggleSpriteVisibility'
  spriteIds: SpriteId[]
  visibilityBefore: boolean[]
  visibilityAfter: boolean[]
}

/**
 * One effect slider gesture, reset, or value set over one or more sprites:
 * one effect key with per-id before/after values in parallel arrays
 * (multi-sprite sets are a single undoable unit). Like the opacity command,
 * callers pass the pre-transition value as `before`. Rasters are never
 * written — effects apply at render and bake time.
 */
export interface SetSpriteEffectCommand extends Command {
  kind: 'setSpriteEffect'
  spriteIds: SpriteId[]
  effect: SpriteEffectKey
  effectBefore: number[]
  effectAfter: number[]
}

/**
 * One visibility press on a group header: the group's own flag before and
 * after. Members' own flags are never written, so showing the group again
 * restores exactly the members that were shown before.
 */
export interface SetGroupVisibilityCommand extends Command {
  kind: 'setGroupVisibility'
  groupId: GroupId
  visibleBefore: boolean
  visibleAfter: boolean
}

/** Membership-only snapshot of one group record (spriteIds in array order). */
interface GroupMembershipSnapshot {
  groupId: GroupId
  spriteIds: SpriteId[]
}

/**
 * One z-order permutation of the sprite array — one nudge of a mixed
 * selection, one within-block drag. Carries the full sprite-id list in
 * z-order rather than just the moved ids (z-order is the array's own order,
 * per canvas.ts; storing the full list avoids reconstructing the
 * intermediate state on undo), plus membership-only snapshots
 * (`spriteIds` lists — name and opacity untouched) of the affected groups:
 * a within-block move reorders members inside the block, so the group's
 * `spriteIds` must follow the array order. Undo restores order and
 * membership but never whole group records — a full-record restore would
 * clobber a later non-command rename.
 */
export interface ReorderSpritesCommand extends Command {
  kind: 'reorderSprites'
  orderBefore: SpriteId[]
  orderAfter: SpriteId[]
  /** Affected groups' membership before exec, in the same order as `groupsAfter`. */
  groupsBefore: GroupMembershipSnapshot[]
  /** Affected groups' membership after exec — applied by exec, restored by undo. */
  groupsAfter: GroupMembershipSnapshot[]
}

/**
 * Stores the full deleted CanvasSprites (raster included) in their
 * pre-delete z-order so undo can re-insert them all atomically, including
 * pending sprites that were deleted — though pending sprites aren't
 * persistable, they can still exist in the in-memory document and be
 * deleted, and undo should restore that too.
 *
 * `indices` is parallel to `deleted` — each sprite's original position in
 * the sprites list — so undo splices sprites back at their exact pre-delete
 * z-order (ascending) instead of appending to the top.
 */
export interface DeleteSpritesCommand extends Command {
  kind: 'deleteSprites'
  deleted: CanvasSprite[]
  indices: number[]
}

/**
 * Full copies of the source sprites: new ids, deep-cloned rasters, the
 * source's exact name/transform/opacity/visible/provenance, status idle. Sources
 * in z-order with `created` parallel to them; exec splices each copy
 * directly above its source so duplicates appear in place, not on top of
 * the stack. Redo re-runs exec — deterministic because this command never
 * removes its sources.
 */
export interface DuplicateSpritesCommand extends Command {
  kind: 'duplicateSprites'
  /** Source ids in z-order; parallel to created. */
  sources: SpriteId[]
  /** The copies, in the same order as `sources`. */
  created: CanvasSprite[]
}

/**
 * One F-press with exactly one visible, non-pending sprite selected: the
 * sprite's content is replaced with the flattened canvas composite within
 * the sprite's bounds, rendered at its own native resolution (no
 * resample) — everything currently visible in its footprint, overlapping
 * neighbors and their opacities and effects included, is baked in. The
 * alpha mask is reset to fully opaque, the own opacity scalar to 1, and the
 * effects to neutral; all three are already baked into the extract, so the
 * footprint renders identically at press time. Group membership is kept —
 * a group contributes no appearance beyond visibility, and a flattenable
 * sprite's group is visible. Undo restores content, mask, own opacity and
 * effects byte-exactly from the before-snapshots.
 */
export interface FlattenSpriteCommand extends Command {
  kind: 'flattenSprite'
  spriteId: SpriteId
  contentBefore: RasterSurface
  maskBefore: RasterSurface
  opacityBefore: number
  effectsBefore: SpriteEffects
  /** A flattened text box becomes a plain sprite; undo restores its text. */
  textBefore: SpriteText | null
  contentAfter: RasterSurface
  maskAfter: RasterSurface
  opacityAfter: number
}

/**
 * One ⌘E / ⌘⇧E press with two or more visible, non-pending sprites
 * selected: the selection's merged sprite is rasterized (only the merged
 * sprites, at their effective opacities) into one new idle sprite covering
 * the smallest world rect that contains them all, at the size contract's
 * ~1MP resolution. exec inserts it directly above the topmost source and,
 * unless the sources are kept, deletes them (a nested delete command
 * carrying their original indices and group records); undo removes the
 * merged sprite and restores the sources byte-exactly. Selection becomes
 * the merged sprite on exec; undo restores the sources.
 */
export interface MergeSpritesCommand extends Command {
  kind: 'mergeSprites'
  merged: CanvasSprite
  /** Merged source ids in z-order. */
  sources: SpriteId[]
  /** True when the sources stay (shift variant). */
  keepSources: boolean
}

/**
 * One applied 3D Turn session: the sprite's mesh turned in depth and
 * rendered back to pixels. exec inserts the new sprite (fitted to the turned
 * object's projected footprint, nothing clipped) directly above the source —
 * inside the source's group when it has one — and deletes the source
 * through a nested delete command carrying its index and group records;
 * undo removes the new sprite and restores the source byte-exactly, with
 * its order, group and selection.
 */
export interface TurnSprite3dCommand extends Command {
  kind: 'turnSprite3d'
  source: SpriteId
  turned: CanvasSprite
}

/**
 * One applied Liquify session on a sprite: its content and alpha mask,
 * warped by the same grid, replace the old rasters in place. Id, rect,
 * name, group, opacity and provenance stay. Undo restores both rasters
 * byte-exactly from the before-snapshots; selection is preserved.
 */
export interface LiquifySpriteCommand extends Command {
  kind: 'liquifySprite'
  spriteId: SpriteId
  contentBefore: RasterSurface
  maskBefore: RasterSurface
  contentAfter: RasterSurface
  maskAfter: RasterSurface
}

/**
 * One applied Liquify session on a dragged rect: the flattened picture
 * inside the rect, warped, lands as one new sprite on top of the stack.
 * exec consumes the transient frame sprite first (presence-guarded, so redo
 * replays after undo) and selects the new sprite; undo removes it. The
 * sprites underneath are never touched.
 */
export interface LiquifyRectCommand extends Command {
  kind: 'liquifyRect'
  created: CanvasSprite
  frameSpriteId: SpriteId
}

/**
 * One ⌘I-press with one or more non-pending sprites selected: each selected
 * sprite's alpha mask has its per-pixel alpha inverted (255 − a, RGB
 * preserved — the mask's RGB carries no meaning, only its alpha filters the
 * content). Stored parallel to `spriteIds` like ApplyFilterCommand so one
 * press over a multi-selection is a single undoable unit, with before/after
 * rasters captured at push time for byte-exact undo/redo replay.
 */
export interface InvertSpriteMaskCommand extends Command {
  kind: 'invertSpriteMask'
  spriteIds: SpriteId[]
  maskBefore: RasterSurface[]
  maskAfter: RasterSurface[]
}

/**
 * Sprites restored from the clipboard cache
 * (@doc docs/frontend/clipboard.md#pasting): fresh ids, the copied rasters,
 * metadata and transforms, in their copied z-order. Exec puts them on top
 * of the stack, ungrouped, and selects them; undo removes them all and
 * restores the selection from before the paste. One command however many
 * sprites were copied.
 */
export interface PasteFromClipboardCommand extends Command {
  kind: 'pasteFromClipboard'
  pasted: CanvasSprite[]
}

/**
 * The new blank sprite — at a bbox placement transform (on top of the
 * stack), or over an existing sprite's rect (`aboveSpriteId`: inserted
 * directly above that sprite, inside its group). Provenance is null and the
 * sprite is idle immediately — no generation job. Stored as a full
 * CanvasSprite so undo/redo are symmetric (remove / re-insert).
 */
export interface CreateEmptySpriteCommand extends Command {
  kind: 'createEmptySprite'
  sprite: CanvasSprite
  aboveSpriteId: SpriteId | null
}

/**
 * A new text box placed on top of the stack
 * (@doc docs/frontend/text-boxes.md#creating-a-text-box). Stored as a full
 * CanvasSprite so undo/redo are symmetric (remove / re-insert); exec
 * selects it.
 */
export interface CreateTextSpriteCommand extends Command {
  kind: 'createTextSprite'
  sprite: CanvasSprite
}

/**
 * One change of a text box's text record together with the content raster
 * rendered from it (@doc docs/frontend/text-boxes.md#editing). Rasterize is
 * the same transition with `textAfter` null and the content unchanged. The
 * surfaces are replaced by identity and never written in place, so the
 * before surface is the exact pre-edit raster.
 */
export interface SetSpriteTextCommand extends Command {
  kind: 'setSpriteText'
  spriteId: SpriteId
  textBefore: SpriteText | null
  textAfter: SpriteText | null
  contentBefore: RasterSurface
  contentAfter: RasterSurface
}

/**
 * A new sprite imported by dropping an image file onto the canvas. The
 * raster is the decoded image, scaled down to the sprite size when larger;
 * the stored transform is the drop placement — the image center at the
 * cursor's world position, scaled (aspect preserved) so it spans half the viewport at the
 * current zoom. Provenance is null: imported content is hand-authored
 * (@doc docs/requirements.md#domain-model). Stored as a full CanvasSprite so undo/redo are
 * symmetric (remove / re-insert), like CreateEmptySpriteCommand.
 */
export interface ImportImageCommand extends Command {
  kind: 'importImage'
  sprite: CanvasSprite
}

/**
 * The shape every Magic Mask apply command shares: an ordered list of new
 * sprites (bottom to top). With a source (the adopted sprite) they are
 * spliced directly above it in that order, joining its group; without one
 * (a dragged frame) they land on top of the stack. No other sprite is
 * touched. exec consumes the transient frame sprite first
 * (presence-guarded: after undo the frame is deliberately gone and redo
 * must still replay) and selects the command's result. Undo removes the
 * new sprites and reselects the source (or empties the selection when
 * there is none).
 */
interface WithinMaskCommand extends Command {
  created: CanvasSprite[]
  sourceSpriteId: SpriteId | null
  /** Null for a patch made without a Magic Mask session (@doc docs/frontend/replace-area.md#patch). */
  frameSpriteId: SpriteId | null
}

/** Magic Mask **Copy**: one cut-out of the flattened picture inside the mask, selected. */
export interface CopyWithinMaskCommand extends WithinMaskCommand {
  kind: 'copyWithinMask'
}

/**
 * Magic Mask **Remove**: one patch sprite holding the picture's own
 * continuation filled into the selection, whose mask fades out past the
 * object (@doc docs/backend/inpainting.md). The patch is selected.
 */
export interface RemoveWithinMaskCommand extends WithinMaskCommand {
  kind: 'removeWithinMask'
  /** Earlier results of the same area: hidden by exec, shown again by undo. */
  hiddenSpriteIds: SpriteId[]
}

/**
 * Magic Mask **Isolate**: Remove's patch and, above it, Copy's cut-out —
 * the object lifted onto its own sprite with the picture filled in behind
 * it. The cut-out is selected.
 */
export interface IsolateWithinMaskCommand extends WithinMaskCommand {
  kind: 'isolateWithinMask'
}

/**
 * Generation submissions. Every mode creates a new pending Sprite (@doc docs/requirements.md#generation-behavior);
 * undo drops the sprite from the stack — and detaches the live effect
 * (`application/jobEffects`) with transport cancellation while the
 * submission is still active, which also makes that undo non-redoable. The
 * sprite stored here is the pending one, NOT the eventual idle result —
 * its id is stable across the placeholder → previews → final transition,
 * so anything holding a reference to it stays valid for the whole
 * lifetime.
 *
 * These commands are **pure document transitions**: `exec` inserts the
 * sprite and nothing else — network submission, previews, and terminal
 * handling live in the effect runtime (`application/jobEffects.ts`) and
 * start exactly once outside `exec`, so a settled redo replays the idle
 * sprite with zero transport calls.
 *
 * Pending sprites are excluded from save (@doc docs/requirements.md#persistence) and export (@doc docs/requirements.md#export); undo
 * restoring them into the in-memory document is unaffected by that.
 */
export interface SubmitTextToImageCommand extends Command {
  kind: 'submitTextToImage'
  sprite: CanvasSprite
  params: GenerationParams
}

/**
 * Redraw submission. Extraction is the flattened canvas composite clipped to
 * the selected sprite's local rect at ~1MP (`extractFlattenedClip`) — not the
 * source's native raster alone. The new pending Sprite sits at the source's
 * transform, inherits a scaled clone of the source's alpha mask, and is
 * appended to the top of the stack while the source stays untouched.
 * `params.paddingPercent` drives the feathered border mask: the backend
 * builds that mask from it.
 *
 * `sourceIds` discriminates the placement rule and doubles as the undo
 * selection policy: exactly one id is the single-source redraw (exec splices
 * the result directly above its source), two or more are the selection-bbox
 * redraw (exec joins the sources' shared block above its topmost member, or
 * lands on top ungrouped).
 */
export interface SubmitRedrawCommand extends Command {
  kind: 'submitRedraw'
  sprite: CanvasSprite
  params: GenerationParams
  sourceIds: SpriteId[]
  /**
   * Earlier results of the same Replace area, visible at submission: hidden
   * by exec, shown again by undo and when the job is retracted or fails.
   */
  hiddenSpriteIds: SpriteId[]
}

/**
 * Groups the given sprites into one new contiguous z-block. exec splices
 * the members into one block at the topmost member's position and appends
 * the group record; undo restores the exact pre-group z-order and dissolves
 * the record. The created record is captured on first exec and re-used on
 * redo (same id/name/opacity), so replay is deterministic.
 */
export interface CreateGroupCommand extends Command {
  kind: 'createGroup'
  /** Sprite ids to group, in array order. */
  spriteIds: SpriteId[]
}

/**
 * Deletes one group and ALL of its member sprites — one command, one undo.
 * Snapshots the full member sprites (rasters included) with their exact
 * indices plus the group record; undo splices the sprites back at their
 * pre-delete z-order and re-registers the record. Individual member deletes
 * stay on `deleteSprites`, which maintains membership through the store.
 */
export interface DeleteGroupCommand extends Command {
  kind: 'deleteGroup'
  /** Snapshot of the group record at push time. */
  group: CanvasSpriteGroup
  /** Member sprites in array order, parallel to `indices`. */
  deleted: CanvasSprite[]
  /** Each member's index in the pre-delete sprites array. */
  indices: number[]
}

/**
 * Moves sprites between groups (or out of every group = ungroup): exec
 * runs the store's `moveSpritesToGroup` / `removeFromGroups`, undo restores
 * the exact pre-move z-order plus the affected groups' membership records.
 * One drag-drop of a member row onto another group is one command.
 */
export interface MoveSpritesBetweenGroupsCommand extends Command {
  kind: 'moveSpritesBetweenGroups'
  /** Sprite ids to move, in array order. */
  spriteIds: SpriteId[]
  /** Target group, or null to ungroup (members become loose in place). */
  targetGroupId: GroupId | null
  /** Insertion index in the pre-move array (move case only). */
  targetIndex: number | null
  /** Affected groups' records before exec — target group plus every group
   *  containing a moved sprite. Restored wholesale by undo. */
  groupsBefore: CanvasSpriteGroup[]
  /** Full pre-move sprite id order, restored by undo. */
  orderBefore: SpriteId[]
}

/**
 * Moves one group's whole contiguous block as a unit — the block splice is
 * a plain z permutation, so undo restores the full pre-move order (blocks
 * stay contiguous through both directions; other groups are never split).
 */
export interface ReorderGroupCommand extends Command {
  kind: 'reorderGroup'
  groupId: GroupId
  /** Pre-move array index the block's TOP member should land at. */
  targetIndex: number
  /** Full pre-move sprite id order, restored by undo. */
  orderBefore: SpriteId[]
}

// ---------------------------------------------------------------------------
// AnyCommand — discriminated union over every kind
// ---------------------------------------------------------------------------

/**
 * The type used by the stack and by any caller that handles commands
 * generically (switch on `kind`, query helpers, etc.). Constructors return
 * a specific interface from above; the union is for downstream consumers.
 */
export type AnyCommand =
  | PaintStrokeCommand
  | FillSpriteCommand
  | ApplyFilterCommand
  | CropSpriteCommand
  | TransformSpritesCommand
  | SetSpriteOpacityCommand
  | ToggleSpriteVisibilityCommand
  | SetSpriteEffectCommand
  | SetGroupVisibilityCommand
  | ReorderSpritesCommand
  | DeleteSpritesCommand
  | DuplicateSpritesCommand
  | FlattenSpriteCommand
  | MergeSpritesCommand
  | TurnSprite3dCommand
  | LiquifySpriteCommand
  | LiquifyRectCommand
  | InvertSpriteMaskCommand
  | PasteFromClipboardCommand
  | CreateEmptySpriteCommand
  | CreateTextSpriteCommand
  | SetSpriteTextCommand
  | CopyWithinMaskCommand
  | RemoveWithinMaskCommand
  | IsolateWithinMaskCommand
  | ImportImageCommand
  | SubmitTextToImageCommand
  | SubmitRedrawCommand
  | CreateGroupCommand
  | DeleteGroupCommand
  | MoveSpritesBetweenGroupsCommand
  | ReorderGroupCommand

// ---------------------------------------------------------------------------
// Stack
// ---------------------------------------------------------------------------

/**
 * Linear undo: pushing a new command clears `redoable`. Branching history
 * (undo, then make a fresh edit without losing the redo path) is not
 * supported at this grade — the moment the user does anything after an
 * undo, the redo branch is gone. An `undo` that returns `'nonRedoable'`
 * additionally discards the whole redo branch and consumes the command
 * (see `UndoOutcome`).
 */
export interface CommandStack {
  undoable: AnyCommand[]
  redoable: AnyCommand[]
}

export function emptyCommandStack(): CommandStack {
  return { undoable: [], redoable: [] }
}
