// application/actions.ts
//
// The action registry — the single semantic entry point the UI shares.
// `dispatchAction(action)` resolves a serializable intent (types/action.ts)
// against per-action availability and its registered handler; every
// handler commits through the same command stack and the same application
// transitions the rest of the app uses, so a hotkey, a panel affordance,
// and a future agent call produce identical document state.
//
// Contracts:
//
//  - Dispatch revalidates availability against live state; an unavailable
//    intent returns a structured `rejected` result instead of throwing.
//  - Synchronous document actions commit before their returned promise
//    settles — a handler that returns void (or a plain result) runs
//    synchronously inside the dispatch call.
//  - Expected failures come back as `ActionResult` values (handlers own
//    their user-facing toasts); dispatch never rejects.
//  - `applied`/`no-op` results carry the transition's affected sprite/group
//    ids, taken from the command's own committed metadata or the
//    non-command transition's target — never re-derived by scanning the
//    journal during an await.
//  - Handlers are separately callable application functions where
//    asynchronous effects need non-command transitions (rename after
//    captioning, document adoption) — see src/application/rename.ts and
//    src/application/adoption.ts — so those effects reuse the handler
//    without a dispatch/import cycle.
//  - Every entry carries a compact `summary`, a detailed `describe`, and a
//    strict Zod `schema` for its payload — the structured, validated
//    surface the agent bridge's discovery and dispatch read
//    (src/application/agentBridge.ts). The schemas are structural only:
//    availability stays the one home for an intent's semantic gates, and
//    the bridge never re-implements it.
//
// Generation handlers resolve through the effect runtime via the
// `useJobsStore` facade (src/application/jobEffects.ts owns submission,
// cancellation, terminal handling, and settlement); their payloads stay
// stable. A generation dispatch resolves only after the effect's terminal
// handling and any attached auto-caption settle — preparation/busy/source
// refusals reject before any job exists. The `job-cancel-active` action is
// registered for undo/delete/tests and agent use — no panel button or
// hotkey exists for it.

import { z } from 'zod'
import type { Action, ActionResult, JobOutcome } from '@/types/action'
import { actionApplied, ACTION_APPLIED, ACTION_NO_OP, actionRejected } from '@/types/action'
import type { AgentActionDescription, AgentActionIssue } from '@/types/agent'
import { isCompositeEmpty } from '@/canvas/bounds'
import { isEffectivelyVisible, isTextSprite } from '@/canvas/document'
import { createEmptySprite, createEmptySpriteOver, createTextSprite } from '@/canvas/sprite'
import { ensureFontLoaded, FONT_CATALOGUE } from '@/canvas/fonts'
import {
  applyTextPatch,
  defaultSpriteText,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  renderTextSurface,
  spriteTextEquals,
} from '@/canvas/text'
import {
  REDRAW_BAND_MAX_PERCENT,
  type CanvasSprite,
  type GroupId,
  type SpriteId,
  type SpriteMargins,
} from '@/types/canvas'
import { NO_MARGINS } from '@/canvas/changeMask'
import type { CommittedCommand } from '@/types/command'
import type { ReorderSpritesCommand } from '@/types/command'
import type { BrushSettings, BrushTarget } from '@/types/brush'
import { clampBrushSettings } from '@/types/brush'
import { beginLocalStroke, rasterSurfacesEqual } from '@/tools/brush-stroke'
import { createFillSpriteCommand } from '@/composables/useFillSpriteCommand'
import { createPaintStrokeCommand } from '@/composables/usePaintStrokeCommand'
import { useBrushEngine } from '@/composables/useBrushEngine'
import { createDeleteSpritesCommand } from '@/composables/useDeleteSpritesCommand'
import { createDuplicateSpritesCommand } from '@/composables/useDuplicateSpritesCommand'
import { createCropSpriteCommand } from '@/composables/useCropSpriteCommand'
import { useCrop } from '@/composables/useCrop'
import { isCutPossible } from '@/canvas/crop'
import { createFlattenSpriteCommand } from '@/composables/useFlattenSpriteCommand'
import { createMergeSpritesCommand, mergeableSpriteIds } from '@/composables/useMergeSpritesCommand'
import { createInvertSpriteMaskCommand } from '@/composables/useInvertSpriteMaskCommand'
import {
  createSetGroupVisibilityCommand,
  createSetSpriteEffectCommand,
  createSetSpriteOpacityCommand,
  createToggleSpriteVisibilityCommand,
} from '@/composables/useAppearanceCommands'
import {
  createCreateGroupCommand,
  createDeleteGroupCommand,
  createMoveSpritesBetweenGroupsCommand,
  createReorderGroupCommand,
} from '@/composables/useGroupCommands'
import { createTransformSpritesCommand } from '@/composables/useTransformCommand'
import { createEmptySpriteCommand } from '@/composables/useCreateEmptySpriteCommand'
import { createSetSpriteTextCommand, createTextSpriteCommand } from '@/composables/useTextCommands'
import { commitTextDraft } from '@/composables/useTextDraft'
import { newSpriteDims } from '@/backend/sizes'
import { moveSpriteToSlot, nudgeSelectedZOrder } from '@/composables/useReorderSpritesCommand'
import { applySpriteRename, applyGroupRename } from './rename'
import { newProject, openFolderProject } from './adoption'
import { commitPreparedCommand } from './commit'
import { copySprites, cutSprites } from './clipboard'
import {
  settlementOfLiveEffect,
  type GenerationSettlement,
  type GenerationSubmission,
} from './jobEffects'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import {
  objectRemovalActionIsAvailable,
  runObjectRemovalAction,
  useMagicMask,
} from '@/composables/useMagicMask'
import { runTurnAction, turnActionIsAvailable, useTurn3d } from '@/composables/useTurn3d'
import { liquifyActionIsAvailable, runLiquifyAction, useLiquify } from '@/composables/useLiquify'
import { LIQUIFY_STROKE_MODES } from '@/types/liquify'
import { useSessionState } from '@/composables/useSessionState'
import { useViewport } from '@/composables/useViewport'
import { saveProject } from '@/composables/useProjectActions'
import { useProjectsFolder } from '@/composables/useProjectsFolder'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useRedrawExtension } from '@/composables/useRedrawExtension'
import { useCheckpoints } from '@/composables/useCheckpoints'
import {
  MAX_HOLD_LAYOUT_PERCENT,
  MIN_HOLD_LAYOUT_PERCENT,
  redrawVariantForMode,
} from './generationModes'
import { expandUnavailableReason, replaceUnavailableReason } from './replaceAvailability'
import { useAreaBrush } from '@/composables/useAreaBrush'
import { useAreaPatch } from '@/composables/useAreaPatch'
import { useObjectPick } from '@/composables/useObjectPick'
import { useReplaceArea, type ReplaceTarget } from '@/composables/useReplaceArea'
import { useExpandPreview } from '@/composables/useExpandPreview'
import { useExpandFrame } from '@/composables/useExpandFrame'

// ---------------------------------------------------------------------------
// Shared availability predicates — the one home for an intent's gates, so
// hotkeys, panels, and dispatch all consult (and stay in sync with) the
// same conditions instead of duplicating per-surface predicates.
// ---------------------------------------------------------------------------

function spriteById(id: SpriteId): CanvasSprite | undefined {
  return useDocumentStore().sprites.value.find((sprite) => sprite.id === id)
}

/** The shared effective-visibility rule (own flag and group flag) against live state. */
function isShown(sprite: CanvasSprite): boolean {
  return isEffectivelyVisible(useDocumentStore().document.value, sprite)
}

function groupById(
  id: GroupId,
): ReturnType<typeof useDocumentStore>['groups']['value'][number] | undefined {
  return useDocumentStore().groups.value.find((group) => group.id === id)
}

/**
 * Every named id resolves in the live document, and at least one of them
 * is non-pending — the payload-side shape of the selection gates the
 * list-valued intents have always applied. Pending members are left to
 * their command factories' designed skip behavior (duplicate toasts and
 * skips them; invert and visibility exclude or flip them individually).
 */
function payloadHasOperableSprite(ids: readonly SpriteId[]): boolean {
  if (ids.length === 0) return false
  let operable = false
  for (const id of ids) {
    const sprite = spriteById(id)
    if (!sprite) return false
    if (sprite.status.kind !== 'pending') operable = true
  }
  return operable
}

/**
 * Whether a live pointer paint stroke is in flight on the named sprite
 * (content or mask). A concurrent semantic write on the same sprite would
 * desync the pointer stroke's detached after-snapshot from the live layer
 * it was resolved against — so fill and stroke availability reject while
 * such a session holds the sprite. A session on a different sprite does
 * not conflict; gestures target no sprite at all.
 */
function pointerStrokeInFlightOn(spriteId: SpriteId): boolean {
  const engine = useBrushEngine()
  return engine.isActive && engine.target?.spriteId === spriteId
}

/**
 * The fill/stroke target gate shared by both raster actions: the sprite
 * must exist and be idle — pending sprites are mid-generation and the
 * transient Magic Mask frame sprite belongs to a live session. No
 * selection, visibility, or active-tool is consulted (hidden idle sprites
 * are valid stroke/fill targets).
 */
function rasterTargetIsAvailable(spriteId: SpriteId): boolean {
  const sprite = spriteById(spriteId)
  return sprite !== undefined && sprite.status.kind === 'idle' && !pointerStrokeInFlightOn(spriteId)
}

/**
 * Whether a sprite's content pixels may be written: a text box's content
 * is rendered from its text, so content writers wait until it is
 * rasterized; its mask stays editable
 * (@doc docs/frontend/text-boxes.md#what-a-text-box-allows).
 */
function contentIsEditable(spriteId: SpriteId): boolean {
  const sprite = spriteById(spriteId)
  return sprite !== undefined && !isTextSprite(sprite)
}

/** An idle text box no pointer stroke holds — the gate of the text edits. */
function textTargetIsAvailable(spriteId: SpriteId): boolean {
  const sprite = spriteById(spriteId)
  return sprite !== undefined && isTextSprite(sprite) && rasterTargetIsAvailable(spriteId)
}

// ---------------------------------------------------------------------------
// Payload schemas — strict, structural descriptions of every action's JSON
// payload (the discriminated union member including its `type` literal).
// Schemas validate JSON: ids are plain strings here; the branded aliases
// are asserted by the types the parsed values feed into.
// ---------------------------------------------------------------------------

const zSpriteId = z.string() as unknown as z.ZodType<SpriteId>
const zGroupId = z.string() as unknown as z.ZodType<GroupId>

const zTransform = z.strictObject({
  x: z.number(),
  y: z.number(),
  scaleX: z.number(),
  scaleY: z.number(),
  rotation: z.number(),
})

const zTransformUpdate = z.strictObject({
  spriteId: zSpriteId,
  before: zTransform,
  after: zTransform,
})

const zGenerationParams = z.strictObject({
  prompt: z.string(),
  seed: z.number(),
  seedMode: z.enum(['fixed', 'increment', 'random']),
  model: z.string(),
  paddingPercent: z.number().optional(),
  retainPercent: z.number().optional(),
  effort: z.number().optional(),
  autoColor: z.boolean().optional(),
  // Refine only (@doc docs/frontend/redraw-modes.md#hold-layout).
  holdLayout: z.boolean().optional(),
  holdLayoutPercent: z
    .number()
    .min(MIN_HOLD_LAYOUT_PERCENT)
    .max(MAX_HOLD_LAYOUT_PERCENT)
    .optional(),
  // Single-sprite redraw only (@doc docs/frontend/redraw-change-mask.md#the-band).
  band: z
    .strictObject({
      grow: z.number().min(0).max(REDRAW_BAND_MAX_PERCENT),
      fade: z.number().min(0).max(REDRAW_BAND_MAX_PERCENT),
      protect: z.boolean(),
      edge: z.number().min(0).max(REDRAW_BAND_MAX_PERCENT),
    })
    .optional(),
})

// Opaque `#RRGGBB` paint/fill color.
const zColor = z.string().regex(/^#[0-9a-fA-F]{6}$/)

// Zod 4's z.number() rejects NaN and ±Infinity by default, so plain
// z.number() already enforces finite numbers for non-JSON callers too.
const zPoint = z.strictObject({ x: z.number(), y: z.number() })

const zLiquifyStroke = z.strictObject({
  mode: z.enum(LIQUIFY_STROKE_MODES),
  radius: z.number().positive(),
  force: z.number().min(0).max(1),
  stamps: z.array(z.strictObject({ x: z.number(), y: z.number(), dx: z.number(), dy: z.number() })),
})

// Magic Mask's Remove and Isolate without a session: exactly one scope,
// world points with SAM's labels, the grow step's Grow and Fade.
function objectRemovalSchema<T extends 'object-remove' | 'object-isolate'>(type: T) {
  return z
    .strictObject({
      type: z.literal(type),
      spriteId: zSpriteId.optional(),
      rect: z
        .strictObject({
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
        })
        .optional(),
      points: z
        .array(
          z.strictObject({
            x: z.number(),
            y: z.number(),
            label: z.union([z.literal(0), z.literal(1)]),
          }),
        )
        .min(1)
        .max(64),
      grow: z.number().min(0).max(REDRAW_BAND_MAX_PERCENT).optional(),
      fade: z.number().min(0).max(REDRAW_BAND_MAX_PERCENT).optional(),
    })
    .refine((action) => (action.spriteId === undefined) !== (action.rect === undefined), {
      message: 'give exactly one of spriteId or rect',
    })
}

/**
 * The gates `object-remove` and `object-isolate` share: the LaMa weights
 * are ready, no Magic Mask, 3D Turn, Liquify or Crop session is live, no other
 * removal runs, no generation is busy (as for a dragged frame), and a
 * sprite scope names a visible idle sprite.
 */
function objectRemovalIsAvailable(action: { spriteId?: SpriteId | undefined }): boolean {
  if (!objectRemovalActionIsAvailable()) return false
  if (useTurn3d().active.value || useLiquify().active.value || useCrop().active.value) return false
  if (workIsBusy()) return false
  if (action.spriteId === undefined) return true
  const sprite = spriteById(action.spriteId)
  return sprite !== undefined && isShown(sprite) && sprite.status.kind === 'idle'
}

const OBJECT_REMOVAL_SCOPE =
  "The scope is `spriteId` (that sprite's world rect; it is the source, and new sprites land directly above it in its group) or `rect` (world bounds, both sides positive; new sprites land on top of the stack), exactly one of the two. " +
  "`points` are world coordinates with SAM's labels (1 include, 0 exclude); at least one include point must lie on painted pixels of the flattened picture in the scope, as a click must. They are segmented once with the soft matte, and the default candidate is used. " +
  `\`grow\` and \`fade\` (0–${REDRAW_BAND_MAX_PERCENT} % of the object's longer side) shape the removal band, as the grow step's sliders do, and default to their persisted values. ` +
  "The fill is LaMa's continuation of the picture around the object, computed by the backend on a crop around it; the patch sprite holds it, masked by the band's fade. "
const OBJECT_REMOVAL_GATES =
  'Availability requires the LaMa support asset to be ready, no Magic Mask, 3D Turn, Liquify or Crop session to be live, no other removal to be running and no generation to be busy; a `spriteId` must name a visible idle sprite. ' +
  'Rejected when no include point lies on painted pixels, when nothing painted lies inside the mask, or when segmentation or the fill fails. Resolves after the command is committed; one undo removes the new sprites. '

const zStrokeTarget = z.union([
  z.strictObject({
    kind: z.literal('sprite-content'),
    spriteId: zSpriteId,
    color: zColor,
    mode: z.literal('paint').optional(),
  }),
  z.strictObject({
    kind: z.literal('sprite-content'),
    spriteId: zSpriteId,
    mode: z.literal('erase'),
  }),
  z.strictObject({
    kind: z.literal('sprite-alpha'),
    spriteId: zSpriteId,
    mode: z.enum(['reveal', 'erase']),
  }),
])

const zSpriteTextPatch = z.strictObject({
  content: z.string().optional(),
  fontId: z.string().optional(),
  fontSize: z.number().optional(),
  color: zColor.optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  align: z.enum(['left', 'center', 'right']).optional(),
  verticalAlign: z.enum(['top', 'middle', 'bottom']).optional(),
})

const zStrokeSettings = z.strictObject({
  sizeRatio: z.number(),
  hardness: z.number(),
  opacity: z.number(),
})

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

type RegistryEntry<K extends Action['type']> = {
  /** One compact sentence, as shown by the bridge's `listActions`. */
  summary: string
  /** Detailed description: semantics, gates, no-op conditions, affected ids, completion behavior. */
  describe: string
  /** Strict structural schema for the full action payload (including `type`). */
  schema: z.ZodType<Extract<Action, { type: K }>>
  available: (action: Extract<Action, { type: K }>) => boolean
  /**
   * Optional user-facing reason an unavailable action gives: a refused
   * dispatch reports it, and so does `describeAction`. Without it, the
   * refusal names the action only.
   */
  unavailableReason?: (action: Extract<Action, { type: K }>) => string | null
  handle: (action: Extract<Action, { type: K }>) => ActionResult | Promise<ActionResult> | void
}

type RedrawAction = Extract<Action, { type: 'job-redraw' }>

/** The redraw a job-redraw runs: its `variant`, or the Generation Panel's mode when omitted. */
function redrawVariantOf(action: RedrawAction) {
  return action.variant ?? redrawVariantForMode(useUiPrefs().lastGenerationMode.value)
}

/**
 * The frame an Expand job-redraw runs with: its `expand`, or the session
 * frame of its one sprite (zero for any other sprite).
 */
function expandExtensionOf(action: RedrawAction): SpriteMargins {
  if (action.expand) return action.expand
  const [only] = action.spriteIds
  return only === undefined ? { ...NO_MARGINS } : useExpandFrame().extensionFor(only)
}

/**
 * The variant-specific reason a job-redraw cannot run: `extend` with more
 * than one id or outside Refine, `expand` outside Expand, and every
 * Replace / Blend / Expand reason (application/replaceAvailability). Null
 * when only the shared checks (known ids, not busy) remain.
 */
function redrawRefusal(action: RedrawAction): string | null {
  const variant = redrawVariantOf(action)
  if (action.extend !== undefined) {
    if (action.spriteIds.length !== 1) return 'Extend to fit band takes exactly one sprite'
    if (variant !== 'refine') return 'Extend to fit band applies to Refine only'
  }
  if (action.expand !== undefined && variant !== 'expand') {
    return 'A frame applies to Expand only'
  }
  if (variant === 'refine') return null
  const controlnet = useCheckpoints().modelsInfo.value?.support_assets.controlnet
  if (variant === 'expand') {
    return (
      expandUnavailableReason(
        action.spriteIds,
        useDocumentStore().document.value,
        controlnet,
        expandExtensionOf(action),
        useExpandPreview().reducedHole,
      )?.message ?? null
    )
  }
  return (
    replaceUnavailableReason(
      variant,
      action.spriteIds,
      useDocumentStore().document.value,
      controlnet,
      variant === 'replace' ? replaceTargetOf(action) : undefined,
    )?.message ?? null
  )
}

/** What a Replace job-redraw works on; null while its sprite has no area. */
function replaceTargetOf(action: RedrawAction): ReplaceTarget | null {
  const [only] = action.spriteIds
  return only === undefined ? null : useReplaceArea().targetFor(only)
}

/** Whether heavy work runs that a new generation or patch must wait for. */
function workIsBusy(): boolean {
  return useJobsStore().generationBusy.value || useAreaPatch().busy.value
}

type Registry = {
  [K in Action['type']]: RegistryEntry<K>
}

const registry: Registry = {
  // -- undoable document edits --------------------------------------------

  'sprite-delete': {
    summary: 'Delete the named sprites as one undoable command.',
    describe:
      'Deletes every named sprite, raster included, as one undoable command; a deleted pending sprite detaches its live generation effect, and the result stays pending until that detached effect settles, reporting its `job` terminal outcome. ' +
      'Availability requires a non-empty id list; ids that no longer resolve are skipped at commit (an all-unknown list is a no-op). ' +
      'Reports the deleted sprite ids. Completion: the command is committed and journaled before the returned promise settles; a detached job settles without writing, toasting, or captioning.',
    schema: z.strictObject({ type: z.literal('sprite-delete'), spriteIds: z.array(zSpriteId) }),
    available: (action) => action.spriteIds.length > 0,
    handle(action) {
      const command = createDeleteSpritesCommand(action.spriteIds)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      const applied = actionApplied({ affectedSpriteIds: committed?.deletedSpriteIds })
      if (!committed) return applied
      return settleDetachedJobs(applied, committed.deletedSpriteIds)
    },
  },

  'sprite-duplicate': {
    summary: 'Duplicate the named sprites (copies inserted directly above each source).',
    describe:
      'Duplicates every named non-pending sprite in place — new ids, deep-cloned rasters, identical metadata — splicing each copy directly above its source, as one undoable command. ' +
      'Availability requires every named id to exist and at least one to be non-pending; pending sources are skipped with a toast, never copied. ' +
      'Reports the created copy ids. Selection switches to the copies on exec and back to the sources on undo.',
    schema: z.strictObject({ type: z.literal('sprite-duplicate'), spriteIds: z.array(zSpriteId) }),
    available: (action) => payloadHasOperableSprite(action.spriteIds),
    handle(action) {
      const command = createDuplicateSpritesCommand(action.spriteIds)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.createdSpriteIds })
    },
  },

  'sprites-copy': {
    summary: 'Copy the named sprites to the clipboard.',
    describe:
      'Copies every named non-pending sprite: an image of them as the canvas shows them goes to the system clipboard as a PNG, which other applications paste, and the sprites themselves (rasters, mask, effects, text, name, transform) go to the clipboard cache. ' +
      'A later paste of that same image restores the sprites in place. Pending sprites are skipped with a toast. ' +
      'Availability requires every named id to exist and at least one to be non-pending. Changes nothing in the document; the result settles once both writes are done. ' +
      'Writing to the system clipboard needs a focused page.',
    schema: z.strictObject({ type: z.literal('sprites-copy'), spriteIds: z.array(zSpriteId) }),
    available: (action) => payloadHasOperableSprite(action.spriteIds),
    handle(action) {
      const copied = copySprites(action.spriteIds)
      if (!copied) return ACTION_NO_OP
      return copied.written.then(() => ACTION_APPLIED)
    },
  },

  'sprites-cut': {
    summary: 'Cut the named sprites: copy them, then delete them.',
    describe:
      'Copies the named non-pending sprites exactly like `sprites-copy`, then deletes the copied sprites as one undoable command; undo brings them back, the clipboard keeps the copy. ' +
      'Availability as for `sprites-copy`. Reports the deleted sprite ids; the result settles once the clipboard writes are done.',
    schema: z.strictObject({ type: z.literal('sprites-cut'), spriteIds: z.array(zSpriteId) }),
    available: (action) => payloadHasOperableSprite(action.spriteIds),
    handle(action) {
      const cut = cutSprites(action.spriteIds)
      if (!cut) return ACTION_NO_OP
      return cut.written.then(() => actionApplied({ affectedSpriteIds: cut.deletedIds }))
    },
  },

  'sprite-flatten': {
    summary: 'Flatten one sprite: bake everything visible in its footprint into its pixels.',
    describe:
      "Replaces the named sprite's content with the flattened canvas composite within its bounds at its own native resolution — everything currently visible in its footprint, overlapping neighbors and their opacities and effects included, is baked in. " +
      'The mask resets fully opaque, the own opacity resets to 1 and the effects reset to neutral in the same undoable command, so the rendered appearance is invariant; a text box becomes a plain sprite; group membership is kept. ' +
      'Availability validates the named spriteId directly against live state: it must exist, be visible (its own flag and its group), and be non-pending — no selection is consulted. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({ type: z.literal('sprite-flatten'), spriteId: zSpriteId }),
    available: (action) => {
      const sprite = spriteById(action.spriteId)
      return sprite !== undefined && isShown(sprite) && sprite.status.kind !== 'pending'
    },
    handle(action) {
      const command = createFlattenSpriteCommand(action.spriteId)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-bake-clip': {
    summary:
      'Composite the clip canvas space into one empty sprite (flatten gated to empty targets).',
    describe:
      'Same flatten command, gated to an EMPTY target: an empty sprite is one whose composite is fully transparent, so flattening composites the clip canvas space into it while the sprite itself contributes nothing. ' +
      'Availability validates the named spriteId directly: it must exist, be visible, be non-pending, and pass the same empty-composite test the bake gate always used — no selection is consulted. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({ type: z.literal('sprite-bake-clip'), spriteId: zSpriteId }),
    available: (action) => {
      const sprite = spriteById(action.spriteId)
      if (!sprite || !isShown(sprite) || sprite.status.kind === 'pending') return false
      // The bake gate is the empty-composite test: a painted sprite — even
      // a barely-painted one — is not eligible.
      return isCompositeEmpty(sprite.composite)
    },
    handle(action) {
      const command = createFlattenSpriteCommand(action.spriteId)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-merge': {
    summary:
      'Merge the named sprites into one new ~1MP sprite covering their smallest containing rect.',
    describe:
      'Rasterizes only the named visible, non-pending sprites (at their effective opacities, z-order preserved) into one new idle sprite whose rect is the smallest world rectangle containing all of them, at the size contract resolution (~1MP, /64-aligned). ' +
      'The new sprite is inserted directly above the topmost merged sprite and becomes the only selected sprite. Unless `keepSources` is true the merged sprites are deleted in the same undoable command; hidden and pending named sprites are neither merged nor deleted. ' +
      'Availability requires every named id to exist and at least two of them to be visible and non-pending. ' +
      'Reports the created merged sprite id and, when sources are deleted, the deleted ids.',
    schema: z.strictObject({
      type: z.literal('sprite-merge'),
      spriteIds: z.array(zSpriteId),
      keepSources: z.boolean(),
    }),
    available: (action) =>
      action.spriteIds.every((id) => spriteById(id) !== undefined) &&
      mergeableSpriteIds(action.spriteIds).length >= 2,
    handle(action) {
      const command = createMergeSpritesCommand(action.spriteIds, action.keepSources)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({
        affectedSpriteIds: committed
          ? [...committed.createdSpriteIds, ...committed.deletedSpriteIds]
          : undefined,
      })
    },
  },

  'sprite-invert-mask': {
    summary: 'Invert the alpha mask of the named sprites (one undoable command).',
    describe:
      "Inverts each named non-pending sprite's alpha mask per pixel (alpha → 255 − alpha, RGB preserved; the mask RGB carries no meaning) as one undoable command, recompositing through the store write funnel. " +
      'Availability requires every named id to exist and at least one to be non-pending; pending ids are skipped. ' +
      'Reports the modified sprite ids.',
    schema: z.strictObject({
      type: z.literal('sprite-invert-mask'),
      spriteIds: z.array(zSpriteId),
    }),
    available: (action) => payloadHasOperableSprite(action.spriteIds),
    handle(action) {
      const command = createInvertSpriteMaskCommand(action.spriteIds)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-toggle-visibility': {
    summary: 'Set one uniform visibility target for the named sprites.',
    describe:
      'Sets every named sprite to the single `visible` state as one undoable command; sprites already at the target are excluded at build time, so a press that changes nothing is a no-op (no history entry). ' +
      'Availability requires every named id to exist and at least one to be non-pending; pending members flip with the rest (a plain flag). ' +
      'Reports the modified sprite ids.',
    schema: z.strictObject({
      type: z.literal('sprite-toggle-visibility'),
      spriteIds: z.array(zSpriteId),
      visible: z.boolean(),
    }),
    available: (action) => payloadHasOperableSprite(action.spriteIds),
    handle(action) {
      const command = createToggleSpriteVisibilityCommand(action.spriteIds, action.visible)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-set-opacity': {
    summary: "Set one sprite's opacity scalar (one undoable command).",
    describe:
      "Sets the named sprite's own opacity (multiplies with per-pixel alpha at render time, independent of visibility) through the shared appearance command: the value is clamped into 0..1 and an unchanged clamped value builds nothing — a no-op with no history entry and no revision advance. " +
      'Availability validates the named spriteId against live state: it must exist and be non-pending — no selection is consulted. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({
      type: z.literal('sprite-set-opacity'),
      spriteId: zSpriteId,
      opacity: z.number(),
    }),
    available: (action) => {
      const sprite = spriteById(action.spriteId)
      return sprite !== undefined && sprite.status.kind !== 'pending'
    },
    handle(action) {
      const sprite = spriteById(action.spriteId)
      if (!sprite) return ACTION_NO_OP
      const command = createSetSpriteOpacityCommand([
        { spriteId: action.spriteId, before: sprite.opacity, after: action.opacity },
      ])
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-set-effect': {
    summary:
      "Set one of a sprite's effects: exposure, contrast, saturation, hue, or blur (one undoable command).",
    describe:
      'Sets one non-destructive effect on the named sprite through the shared appearance command; the rasters are never written — effects apply at render and bake time, and the project file stores the values. ' +
      'Effects and ranges (neutral in brackets): `exposure` −3..3 stops [0], `contrast` 0..2 [1], `saturation` 0..2 [1], `hue` −180..180 degrees around the colour wheel [0], `blur` 0..64 sprite-local pixels [0]. ' +
      'The value is clamped into its range and an unchanged clamped value builds nothing — a no-op with no history entry and no revision advance. ' +
      'Availability validates the named spriteId against live state: it must exist and be non-pending — no selection is consulted. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({
      type: z.literal('sprite-set-effect'),
      spriteId: zSpriteId,
      effect: z.enum(['exposure', 'contrast', 'saturation', 'hue', 'blur']),
      value: z.number(),
    }),
    available: (action) => {
      const sprite = spriteById(action.spriteId)
      return sprite !== undefined && sprite.status.kind !== 'pending'
    },
    handle(action) {
      const sprite = spriteById(action.spriteId)
      if (!sprite) return ACTION_NO_OP
      const command = createSetSpriteEffectCommand(action.effect, [
        { spriteId: action.spriteId, before: sprite.effects[action.effect], after: action.value },
      ])
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'group-set-visibility': {
    summary: "Show or hide one group (one undoable command; members' own flags untouched).",
    describe:
      "Sets the named group's own visibility flag. A hidden group hides every member on the stage and in every bake, export, and visible-sprite availability gate, while the members' own visibility flags are never written — showing the group again restores exactly the members that were shown before. " +
      'A group already at the target is a no-op (no history entry, no revision advance). ' +
      'Availability validates the named groupId against live state. ' +
      'Reports the affected group id.',
    schema: z.strictObject({
      type: z.literal('group-set-visibility'),
      groupId: zGroupId,
      visible: z.boolean(),
    }),
    available: (action) => groupById(action.groupId) !== undefined,
    handle(action) {
      const command = createSetGroupVisibilityCommand(action.groupId, action.visible)
      if (!command) return ACTION_NO_OP
      commitPreparedCommand(command)
      return actionApplied({ affectedGroupIds: [action.groupId] })
    },
  },

  'sprite-fill': {
    summary: "Replace one idle sprite's entire content with an opaque #RRGGBB color.",
    describe:
      "Replaces the named sprite's entire content raster with the solid opaque color at its own native resolution (no resample) as one undoable command; the alpha mask keeps filtering the new solid content, and opacity, transform, visibility, group membership, status and provenance are untouched. " +
      'Availability validates the named spriteId against live state: it must exist and be idle (pending sprites and the transient Magic Mask frame sprite reject), must not be a text box (rasterize it first), and no live pointer stroke may hold the sprite. No selection or active tool is consulted. ' +
      'A content raster that is already exactly the target color at full opacity is a no-op (no history entry, no revision advance). ' +
      'Reports the modified sprite id. Semantic-only — there is no fill-tool UX.',
    schema: z.strictObject({
      type: z.literal('sprite-fill'),
      spriteId: zSpriteId,
      color: zColor,
    }),
    available: (action) =>
      rasterTargetIsAvailable(action.spriteId) && contentIsEditable(action.spriteId),
    handle(action) {
      const command = createFillSpriteCommand(action.spriteId, action.color)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'turn-sprite-3d': {
    summary: 'Turn one sprite in depth (3D Turn) and replace it with the rendered result.',
    describe:
      'Infers per-pixel geometry for the sprite (its own raster, or for an empty sprite the flattened canvas inside its rect) on the backend, poses the mesh and renders it back to pixels, then replaces the sprite with a new one fitted to the turned object, directly above the source and in its group, as one undoable command; one undo restores the source. ' +
      "The camera is the sprite's own, so every value moves the object relative to it. `yaw`, `pitch` and `roll` turn it about the pivot, in degrees, like a camera orbit: first `yaw` about the object's own vertical axis, then `pitch` about the view's horizontal axis, then `roll` within the picture plane. `dx` and `dy` move in the picture plane and `dz` toward the camera (positive) or away, as fractions of the pivot's depth. `focalScale` multiplies the focal length while the object is dollied so the pivot keeps its size (below 1 is stronger perspective, above 1 flatter). `pivot` is a pixel of the sprite's own raster, or null for the surface's median point. " +
      '`mode` chooses how depth jumps render: `stretch` bridges them with a stretched sheet, `holes` leaves them open; it defaults to the persisted preference. ' +
      'Availability requires the sprite to exist, be visible and idle, and no 3D Turn session on another sprite (a live session on the same sprite supplies its geometry). The geometry request can take several seconds, and the first one loads the model. ' +
      'Reports the created sprite id and the removed source id; selection becomes the new sprite.',
    schema: z.strictObject({
      type: z.literal('turn-sprite-3d'),
      spriteId: zSpriteId,
      pose: z.strictObject({
        yaw: z.number().min(-180).max(180),
        pitch: z.number().min(-180).max(180),
        roll: z.number().min(-180).max(180),
        dx: z.number().min(-2).max(2),
        dy: z.number().min(-2).max(2),
        dz: z.number().min(-1).max(0.8),
        focalScale: z.number().min(0.4).max(4),
        pivot: zPoint.nullable(),
      }),
      mode: z.enum(['stretch', 'holes']).optional(),
    }),
    available: (action) => {
      const sprite = spriteById(action.spriteId)
      return (
        sprite !== undefined &&
        isShown(sprite) &&
        sprite.status.kind === 'idle' &&
        !pointerStrokeInFlightOn(action.spriteId) &&
        turnActionIsAvailable(action.spriteId)
      )
    },
    handle: (action) => runTurnAction(action),
  },

  'sprite-crop': {
    summary: 'Cut whole pixels off the sides of one sprite; the rest looks unchanged.',
    describe:
      "Cuts `left`, `top`, `right` and `bottom` whole pixels (in the sprite's own raster, each 0 or more) off the sprite, content and mask alike, as one undoable command. " +
      'What is kept stays exactly where and as it was on the canvas; id, name, z-order, group, opacity, effects and provenance stay. ' +
      'A result of at least 0.8 MP keeps its exact pixels; a smaller one is stored in a finer raster of about one megapixel shaped to its area on the canvas, so its native size can grow. ' +
      'Availability requires the sprite to exist, be visible and idle, not be a text box (rasterize it first), and at least 64 sprite pixels (or all of a smaller side) to stay on each axis. ' +
      'Cutting nothing is a no-op. Reports the modified sprite id.',
    schema: z.strictObject({
      type: z.literal('sprite-crop'),
      spriteId: zSpriteId,
      left: z.number().int().min(0),
      top: z.number().int().min(0),
      right: z.number().int().min(0),
      bottom: z.number().int().min(0),
    }),
    available: ({ spriteId, left, top, right, bottom }) => {
      const sprite = spriteById(spriteId)
      return (
        sprite !== undefined &&
        isShown(sprite) &&
        sprite.status.kind === 'idle' &&
        !isTextSprite(sprite) &&
        !pointerStrokeInFlightOn(spriteId) &&
        isCutPossible(sprite, { left, top, right, bottom })
      )
    },
    handle({ spriteId, left, top, right, bottom }) {
      const command = createCropSpriteCommand(spriteId, { left, top, right, bottom })
      if (!command) return ACTION_NO_OP
      const crop = useCrop()
      const session = crop.sprite.value?.id === spriteId
      const committed = commitPreparedCommand(command)
      if (session) crop.cancel()
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  liquify: {
    summary: 'Liquify one sprite in place, or the picture inside a rect into a new sprite on top.',
    describe:
      'Replays brush strokes on a vertex grid over the target raster and warps its pixels along the moved mesh (the border stays pinned, so the warp never leaves the raster). ' +
      "With a `sprite` scope the sprite's content and alpha mask are warped together in place (id, rect, name, group and provenance stay); stroke coordinates and radius are in the sprite's local raster pixels. " +
      'With a `rect` scope (world bounds, both sides positive) the visible picture inside the rect is flattened, warped, and added as one new sprite on top of the stack, selected; coordinates and radius are world units from the rect origin. ' +
      "Each stroke has a `mode` (`warp` moves by each stamp's `dx`/`dy`; `bloat`/`pucker` push from / pull toward the stamp centre; `twirl-cw`/`twirl-ccw` rotate about it; `smooth` relaxes the distortion; `restore` pulls it back toward the original), a `radius`, a `force` 0–1 and its ordered stamps. " +
      'Rejected when the strokes leave the picture unchanged. Availability requires the sprite to exist, be visible and idle and not be a text box (rasterize it first), and no Liquify session on another scope (a live session on the same scope supplies its grid). One undo restores the sprite, or removes the new sprite.',
    schema: z.strictObject({
      type: z.literal('liquify'),
      scope: z.union([
        z.strictObject({ kind: z.literal('sprite'), spriteId: zSpriteId }),
        z.strictObject({
          kind: z.literal('rect'),
          rect: z.strictObject({
            x: z.number(),
            y: z.number(),
            width: z.number().positive(),
            height: z.number().positive(),
          }),
        }),
      ]),
      strokes: z.array(zLiquifyStroke).min(1),
    }),
    available: (action) => {
      if (!liquifyActionIsAvailable(action)) return false
      if (action.scope.kind === 'rect') return true
      const sprite = spriteById(action.scope.spriteId)
      return (
        sprite !== undefined &&
        isShown(sprite) &&
        sprite.status.kind === 'idle' &&
        !isTextSprite(sprite) &&
        !pointerStrokeInFlightOn(action.scope.spriteId)
      )
    },
    handle: (action) => runLiquifyAction(action),
  },

  'object-remove': {
    summary:
      'Remove the object the points select: fill it with the surrounding picture in a new patch sprite.',
    describe:
      "Magic Mask's Remove without a session: one new patch sprite whose content continues the picture across the object and whose mask is the removal band's fade, so the source stays untouched below it. " +
      OBJECT_REMOVAL_SCOPE +
      OBJECT_REMOVAL_GATES +
      'Reports the created patch id; selection becomes the patch.',
    schema: objectRemovalSchema('object-remove'),
    available: (action) => objectRemovalIsAvailable(action),
    handle: (action) => runObjectRemovalAction(action),
  },

  'object-isolate': {
    summary:
      'Isolate the object the points select: a patch filling its place, and its cut-out above it.',
    describe:
      "Magic Mask's Isolate without a session: the same patch as `object-remove`, and above it Copy's cut-out of the object (the flattened picture inside the mask), so the object can be moved off the filled background. The stack reads source, patch, cut-out from the bottom. " +
      OBJECT_REMOVAL_SCOPE +
      OBJECT_REMOVAL_GATES +
      'Reports the created patch and cut-out ids, bottom first; selection becomes the cut-out.',
    schema: objectRemovalSchema('object-isolate'),
    available: (action) => objectRemovalIsAvailable(action),
    handle: (action) => runObjectRemovalAction(action),
  },

  'sprite-paint-stroke': {
    summary:
      'Paint an explicit brush stroke onto a sprite (content color or content erase, or mask reveal/erase).',
    describe:
      'Rasterizes the given local-space points as one brush stroke through the same stroke rasterizer and paint command the pointer path uses, and commits it as one undoable command. ' +
      'The target mirrors the pointer brush targets: a `sprite-content` target paints the given opaque #RRGGBB color into the sprite content, or with `mode: "erase"` (and no color) erases the content itself, subtracting its alpha while the mask stays untouched; a `sprite-alpha` target reveals or erases the sprite mask (soft alpha writes with the stroke opacity as ceiling). ' +
      'Settings are clamped into the brush ranges (sizeRatio 0.02–1, hardness/opacity 0–1). Points count 1–4096, finite coordinates; out-of-bounds points are clipped at the raster edges, not rejected. Hidden idle sprites are valid; the active tool and selection are irrelevant. ' +
      'Availability validates the target spriteId: it must exist and be idle (pending sprites and the transient Magic Mask frame sprite reject), and no live pointer stroke may hold the same sprite. A text box takes `sprite-alpha` strokes only; rasterize it first to paint its content. ' +
      'A stroke that changes no bytes (e.g. erasing an empty mask region) is a no-op — no history entry, no revision advance. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({
      type: z.literal('sprite-paint-stroke'),
      target: zStrokeTarget,
      settings: zStrokeSettings,
      points: z.array(zPoint).min(1).max(4096),
    }),
    available: (action) =>
      rasterTargetIsAvailable(action.target.spriteId) &&
      (action.target.kind === 'sprite-alpha' || contentIsEditable(action.target.spriteId)),
    handle(action) {
      const sprite = spriteById(action.target.spriteId)
      if (!sprite) return ACTION_NO_OP
      const target: BrushTarget =
        action.target.kind === 'sprite-content'
          ? {
              kind: 'sprite-content',
              spriteId: action.target.spriteId,
              mode: action.target.mode === 'erase' ? 'erase' : 'paint',
            }
          : { kind: 'sprite-alpha', spriteId: action.target.spriteId, mode: action.target.mode }
      const settings: BrushSettings = clampBrushSettings(action.settings)
      const targetRaster = target.kind === 'sprite-content' ? sprite.content : sprite.mask
      const contentColor = 'color' in action.target ? action.target.color : ''
      const first = action.points[0]!
      const rasterizer = beginLocalStroke(target, settings, contentColor, targetRaster, first)
      rasterizer.addPoints(action.points.slice(1))
      const { before, after } = rasterizer.finish()
      if (rasterSurfacesEqual(before, after)) return ACTION_NO_OP
      const committed = commitPreparedCommand(createPaintStrokeCommand(target, before, after))
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-transform': {
    summary:
      'Apply per-sprite transform transitions (gesture start → end snapshots) as one undoable command.',
    describe:
      "Applies every named sprite's before/after transform (position, scale, rotation in world space) as one undoable command; unknown ids are skipped at build time, and an update set with nothing to change is a no-op. " +
      "A settled sprite whose own top edge would no longer be the topmost one (tilted by more than 45°, or upside down) has its rasters turned by quarter turns and its transform rewritten to match, so the picture is the one asked for but the stored transform, and the raster's width and height, may differ. " +
      'Reports the modified sprite ids.',
    schema: z.strictObject({
      type: z.literal('sprite-transform'),
      updates: z.array(zTransformUpdate),
    }),
    available: () => true,
    handle(action) {
      const command = createTransformSpritesCommand(action.updates)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'sprite-create-empty': {
    summary: 'Create a new blank sprite covering a world-space rectangle.',
    describe:
      'Creates one new blank sprite covering the world rectangle at `x`,`y` (top-left) with world `width`×`height`, both positive. ' +
      'The native raster size is derived from the rectangle: about one megapixel, aspect preserved, exactly as for the empty-sprite tool. ' +
      'Provenance is null and the sprite is idle immediately. Reports the created sprite id; selection switches to it.',
    schema: z.strictObject({
      type: z.literal('sprite-create-empty'),
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    }),
    available: () => true,
    handle(action) {
      const native = newSpriteDims(action.width, action.height)
      const sprite = createEmptySprite(native.width, native.height, {
        x: action.x,
        y: action.y,
        scaleX: action.width / native.width,
        scaleY: action.height / native.height,
        rotation: 0,
      })
      const committed = commitPreparedCommand(createEmptySpriteCommand(sprite))
      return actionApplied({ affectedSpriteIds: committed?.createdSpriteIds })
    },
  },

  'sprite-create-empty-above': {
    summary: "Create a new blank sprite exactly over one sprite's rect, directly above it.",
    describe:
      "Creates one new blank sprite covering the named sprite's rect on the canvas exactly (same position, size, rotation and flip), inserted directly above it in z-order and inside its group. " +
      "The native raster size is about one megapixel for the sprite's world aspect, as for the empty-sprite tool, so it can differ from the source's native size. " +
      'Use it to sketch over an image without touching it, then redraw the blank sprite: the redraw sees the flattened canvas (image + sketch) inside its rect. ' +
      'Availability requires the named spriteId to exist and not be pending. Provenance is null and the sprite is idle immediately. Reports the created sprite id; selection switches to it, and undo restores the selection to the source.',
    schema: z.strictObject({ type: z.literal('sprite-create-empty-above'), spriteId: zSpriteId }),
    available: (action) => {
      const sprite = spriteById(action.spriteId)
      return sprite !== undefined && sprite.status.kind !== 'pending'
    },
    handle(action) {
      const source = spriteById(action.spriteId)
      if (!source) return ACTION_NO_OP
      const native = newSpriteDims(
        source.content.width * Math.abs(source.transform.scaleX),
        source.content.height * Math.abs(source.transform.scaleY),
      )
      const sprite = createEmptySpriteOver(source, native.width, native.height)
      const committed = commitPreparedCommand(createEmptySpriteCommand(sprite, source.id))
      return actionApplied({ affectedSpriteIds: committed?.createdSpriteIds })
    },
  },

  'text-create': {
    summary: 'Create a new text box covering a world-space rectangle.',
    describe:
      'Creates one new text box on top of the stack covering the world rectangle at `x`,`y` (top-left) with world `width`×`height`, both positive. ' +
      'A text box is a sprite whose content is rendered from its text: it moves, rotates and stretches like any sprite, the text wraps at the box width and lines past its height are cut off. ' +
      'The native raster size is derived from the rectangle exactly as for the empty-sprite tool; text sizes are in those raster pixels. ' +
      `\`text\` sets any of: \`content\` (\\n is a line break), \`fontId\` (${FONT_CATALOGUE.map((font) => font.id).join(', ')}), \`fontSize\` (${FONT_SIZE_MIN}–${FONT_SIZE_MAX} raster pixels), \`color\` (#rrggbb), \`bold\`, \`italic\`, \`align\` (left, center, right), \`verticalAlign\` (top, middle, bottom); omitted fields take the defaults ("Text", Inter, a size fitted to the box, white, centred). ` +
      'Resolves after the font has loaded and the box is committed. Reports the created sprite id; selection switches to it.',
    schema: z.strictObject({
      type: z.literal('text-create'),
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
      text: zSpriteTextPatch.optional(),
    }),
    available: () => true,
    async handle(action) {
      const native = newSpriteDims(action.width, action.height)
      const text = applyTextPatch(defaultSpriteText(native.width, native.height), action.text ?? {})
      await ensureFontLoaded(text)
      const sprite = createTextSprite(
        native.width,
        native.height,
        {
          x: action.x,
          y: action.y,
          scaleX: action.width / native.width,
          scaleY: action.height / native.height,
          rotation: 0,
        },
        text,
      )
      const committed = commitPreparedCommand(createTextSpriteCommand(sprite))
      return actionApplied({ affectedSpriteIds: committed?.createdSpriteIds })
    },
  },

  'text-edit': {
    summary:
      "Change a text box's text, font, size, colour, style or alignment (one undoable command).",
    describe:
      "Replaces the given fields of the named text box's text record and re-renders its content at the same raster size, as one undoable command; fields not given keep their values. Fields and ranges as for `text-create`; the size is in the box's raster pixels, and out-of-range values are clamped. " +
      'An edit that changes nothing is a no-op (no history entry). ' +
      'Availability requires the sprite to exist, be an idle text box, and no live pointer stroke may hold it. Resolves after the font has loaded and the edit is committed. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({
      type: z.literal('text-edit'),
      spriteId: zSpriteId,
      text: zSpriteTextPatch,
    }),
    available: (action) => textTargetIsAvailable(action.spriteId),
    async handle(action) {
      await commitTextDraft()
      const current = spriteById(action.spriteId)
      if (!current?.text) return actionRejected('the sprite is no longer a text box')
      const next = applyTextPatch(current.text, action.text)
      if (spriteTextEquals(next, current.text)) return ACTION_NO_OP
      await ensureFontLoaded(next)
      const sprite = spriteById(action.spriteId)
      if (!sprite?.text || !textTargetIsAvailable(action.spriteId)) {
        return actionRejected('the text box changed while its font loaded')
      }
      const content = renderTextSurface(sprite.content.width, sprite.content.height, next)
      const command = createSetSpriteTextCommand(
        action.spriteId,
        { text: sprite.text, content: sprite.content },
        { text: next, content },
      )
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'text-rasterize': {
    summary: 'Turn a text box into a plain sprite with the same pixels (one undoable command).',
    describe:
      "Drops the named text box's text record; its pixels stay byte-identical, and from then on it is a plain sprite that every brush and pixel operation can edit. One undo makes it a text box again. " +
      'Availability requires the sprite to exist, be an idle text box, and no live pointer stroke may hold it. ' +
      'Reports the modified sprite id.',
    schema: z.strictObject({ type: z.literal('text-rasterize'), spriteId: zSpriteId }),
    available: (action) => textTargetIsAvailable(action.spriteId),
    async handle(action) {
      await commitTextDraft()
      const sprite = spriteById(action.spriteId)
      if (!sprite?.text) return actionRejected('the sprite is no longer a text box')
      const command = createSetSpriteTextCommand(
        action.spriteId,
        { text: sprite.text, content: sprite.content },
        { text: null, content: sprite.content },
      )
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({ affectedSpriteIds: committed?.modifiedSpriteIds })
    },
  },

  'zorder-move-sprite': {
    summary: 'Move one sprite to a z slot within (or across the loose rows of) the current order.',
    describe:
      'Splices the named sprite to `targetIndex` in the live z-order as one undoable permutation command; group membership follows the array order. ' +
      "Availability requires the named spriteId to exist. An out-of-range target index or a drop onto the sprite's own row is a no-op (no history entry). " +
      'Reports the ids whose z slot actually changed.',
    schema: z.strictObject({
      type: z.literal('zorder-move-sprite'),
      spriteId: zSpriteId,
      targetIndex: z.number(),
    }),
    available: (action) => spriteById(action.spriteId) !== undefined,
    handle(action) {
      const order = useDocumentStore().sprites.value
      if (action.targetIndex < 0 || action.targetIndex >= order.length) return ACTION_NO_OP
      const command = moveSpriteToSlot(action.spriteId, action.targetIndex)
      if (!command) return ACTION_NO_OP
      return actionApplied({ affectedSpriteIds: reorderAffectedIds(command) })
    },
  },

  'zorder-nudge': {
    summary: 'Nudge the selected sprites one step backward/forward in z-order (block-aware).',
    describe:
      'One nudge press over any selection shape, resolved through the block-aware planner: a loose sprite swaps one slot, a member clamps at its block edge, a selection covering a whole group moves the block as one unit — committed as at most one undoable permutation command. ' +
      'Availability requires a non-empty selection (this intent is selection-based; use `selection-set` to choose targets first). ' +
      'A fully clamped nudge is a no-op (no history entry). Reports the ids whose z slot actually changed.',
    schema: z.strictObject({
      type: z.literal('zorder-nudge'),
      step: z.union([z.literal(-1), z.literal(1)]),
    }),
    available: () => useSessionState().selectedSpriteIds.value.size > 0,
    handle(action) {
      const command = nudgeSelectedZOrder(action.step)
      if (!command) return ACTION_NO_OP
      return actionApplied({ affectedSpriteIds: reorderAffectedIds(command) })
    },
  },

  'group-create': {
    summary: 'Group the named sprites into one new contiguous z-block.',
    describe:
      "Groups the named sprites into one new group record, splicing the members into one contiguous z-block at the topmost member's position, as one undoable command. " +
      'Availability requires at least two named ids (members leave any groups they already belong to; an emptied record disappears). ' +
      'Reports the affected sprite ids and the created group id.',
    schema: z.strictObject({ type: z.literal('group-create'), spriteIds: z.array(zSpriteId) }),
    available: (action) => action.spriteIds.length >= 2,
    handle(action) {
      const command = createCreateGroupCommand(action.spriteIds)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      const firstMember = committed?.modifiedSpriteIds[0]
      const group = firstMember ? useDocumentStore().findGroupOf(firstMember) : undefined
      return actionApplied({
        affectedSpriteIds: committed?.modifiedSpriteIds,
        affectedGroupIds: group ? [group.id] : undefined,
      })
    },
  },

  'group-delete': {
    summary: 'Delete one group and ALL of its member sprites (one undoable command).',
    describe:
      "Deletes the named group record and every member sprite as one undoable command; a pending member's live submission effect is detached and its undo restores the member idle, and the result stays pending until that detached effect settles, reporting its `job` terminal outcome. " +
      'Availability validates the named groupId against live state. ' +
      'Reports the deleted member sprite ids and the deleted group id.',
    schema: z.strictObject({ type: z.literal('group-delete'), groupId: zGroupId }),
    available: (action) => groupById(action.groupId) !== undefined,
    handle(action) {
      const command = createDeleteGroupCommand(action.groupId)
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      const applied = actionApplied({
        affectedSpriteIds: committed?.deletedSpriteIds,
        affectedGroupIds: [action.groupId],
      })
      if (!committed) return applied
      return settleDetachedJobs(applied, committed.deletedSpriteIds)
    },
  },

  'group-move-sprites': {
    summary: "Move sprites into a target group's block, or out of every group (ungroup).",
    describe:
      "Moves the named sprites into the target group's block at `targetIndex` (insertion clamped into the block range), or out of every group when `targetGroupId` is null — members become loose in place, a middle member relocating to the nearer block edge so blocks stay contiguous. One undoable command. " +
      'Availability requires a non-empty id list, and for ungroup at least one named sprite to currently belong to a group. ' +
      'Reports the moved sprite ids and every affected group id (the target plus each group a moved sprite left).',
    schema: z.strictObject({
      type: z.literal('group-move-sprites'),
      spriteIds: z.array(zSpriteId),
      targetGroupId: z.union([zGroupId, z.null()]),
      targetIndex: z.union([z.number(), z.null()]),
    }),
    available: (action) => {
      if (action.spriteIds.length === 0) return false
      // Ungroup (null target) needs at least one given sprite to currently
      // belong to a group — the same gate the ⌘⇧G binding always had.
      if (action.targetGroupId === null) {
        const groups = useDocumentStore().groups.value
        return groups.some((group) => group.spriteIds.some((id) => action.spriteIds.includes(id)))
      }
      return true
    },
    handle(action) {
      const command = createMoveSpritesBetweenGroupsCommand(
        action.spriteIds,
        action.targetGroupId,
        action.targetIndex ?? undefined,
      )
      if (!command) return ACTION_NO_OP
      const committed = commitPreparedCommand(command)
      return actionApplied({
        affectedSpriteIds: committed?.modifiedSpriteIds,
        affectedGroupIds: command.groupsBefore.map((group) => group.id),
      })
    },
  },

  'group-reorder-block': {
    summary: "Move one group's whole contiguous z-block as a unit.",
    describe:
      "Moves the named group's entire block so its top member lands at `targetIndex` in the pre-move array, as one undoable permutation command; blocks stay contiguous and other groups are never split. " +
      'Availability validates the named groupId against live state. ' +
      'Reports the affected group id.',
    schema: z.strictObject({
      type: z.literal('group-reorder-block'),
      groupId: zGroupId,
      targetIndex: z.number(),
    }),
    available: (action) => groupById(action.groupId) !== undefined,
    handle(action) {
      commitPreparedCommand(createReorderGroupCommand(action.groupId, action.targetIndex))
      return actionApplied({ affectedGroupIds: [action.groupId] })
    },
  },

  // -- non-command document transitions ------------------------------------

  'selection-set': {
    summary: 'Replace the whole selection with the named sprite ids (empty list clears it).',
    describe:
      'A non-undoable session transition — no command, no history entry, no revision advance. ' +
      'Availability validates every named id against the live document; the empty list is valid and clears the selection. ' +
      'An identical set is a no-op (no journal event either). No affected ids: selection is session state, not document content.',
    schema: z.strictObject({ type: z.literal('selection-set'), spriteIds: z.array(zSpriteId) }),
    available: (action) => action.spriteIds.every((id) => spriteById(id) !== undefined),
    handle(action) {
      const session = useSessionState()
      const current = session.selectedSpriteIds.value
      const next = new Set(action.spriteIds)
      const identical = current.size === next.size && [...next].every((id) => current.has(id))
      if (identical) return ACTION_NO_OP
      session.replaceSelection([...next])
      return actionApplied()
    },
  },

  'sprite-rename': {
    summary: 'Rename one sprite (null clears the name). Non-undoable.',
    describe:
      "Sets the named sprite's display name through the shared non-command rename transition — no history entry, but the committed document revision advances. " +
      'Availability validates the named spriteId against live state. ' +
      'Reports the renamed sprite id.',
    schema: z.strictObject({
      type: z.literal('sprite-rename'),
      spriteId: zSpriteId,
      name: z.union([z.string(), z.null()]),
    }),
    available: (action) => spriteById(action.spriteId) !== undefined,
    handle(action) {
      applySpriteRename(action.spriteId, action.name)
      return actionApplied({ affectedSpriteIds: [action.spriteId] })
    },
  },

  'group-rename': {
    summary: 'Rename one group. Non-undoable.',
    describe:
      "Sets the named group's display name through the shared non-command rename transition — no history entry, but the committed document revision advances. " +
      'Availability validates the named groupId against live state. ' +
      'Reports the renamed group id.',
    schema: z.strictObject({
      type: z.literal('group-rename'),
      groupId: zGroupId,
      name: z.string(),
    }),
    available: (action) => groupById(action.groupId) !== undefined,
    handle(action) {
      applyGroupRename(action.groupId, action.name)
      return actionApplied({ affectedGroupIds: [action.groupId] })
    },
  },

  'viewport-pan-zoom': {
    summary: 'Set the viewport pan and zoom directly.',
    describe:
      'Writes the canvas viewport (panX, panY, zoom) as a non-command document transition — no history entry, revision advances. ' +
      'Reports no affected ids (viewport state only).',
    schema: z.strictObject({
      type: z.literal('viewport-pan-zoom'),
      panX: z.number(),
      panY: z.number(),
      zoom: z.number(),
    }),
    available: () => true,
    handle(action) {
      useDocumentStore().setPanZoom(action.panX, action.panY, action.zoom)
      return actionApplied()
    },
  },

  'viewport-zoom-fit': {
    summary: 'Zoom to fit all visible content.',
    describe:
      'Fits the viewport to the visible content bounds (hidden/pending/frame sprites excluded) as a non-command transition — no history entry, revision advances. ' +
      'Reports no affected ids.',
    schema: z.strictObject({ type: z.literal('viewport-zoom-fit') }),
    available: () => true,
    handle() {
      useViewport().zoomToFit()
      return actionApplied()
    },
  },

  'viewport-zoom-fit-selection': {
    summary: 'Zoom to fit the selected sprites.',
    describe:
      "Fits the viewport to the named selection's visible footprint (hidden and pending members skipped, transparent raster margins excluded) as a non-command transition. " +
      'Availability requires a non-empty selection with at least one visible, non-pending member. ' +
      'Reports no affected ids.',
    schema: z.strictObject({
      type: z.literal('viewport-zoom-fit-selection'),
      spriteIds: z.array(zSpriteId),
    }),
    available: () => {
      const session = useSessionState()
      if (session.selectedSpriteIds.value.size === 0) return false
      // Same gate the bounds helper applies inside the fit: hidden and
      // pending selection members are skipped, so a selection consisting
      // only of those is not fittable.
      const selected = session.selectedSpriteIds.value
      for (const sprite of useDocumentStore().sprites.value) {
        if (selected.has(sprite.id) && isShown(sprite) && sprite.status.kind !== 'pending') {
          return true
        }
      }
      return false
    },
    handle(action) {
      useViewport().zoomToFitSelection(new Set(action.spriteIds))
      return actionApplied()
    },
  },

  // -- preferences -------------------------------------------------------------

  'sfw-mode-set': {
    summary: 'Turn SFW mode (NSFW screening of generations) on or off.',
    describe:
      'Sets the persisted SFW mode preference — the one write path shared by the menu switch, the Generation Panel chip, and the bridge. ' +
      'A change applies to the next submission; a running job keeps the mode it started with. ' +
      'Always available; setting the current value is a no-op. Reports no affected ids.',
    schema: z.strictObject({ type: z.literal('sfw-mode-set'), enabled: z.boolean() }),
    available: () => true,
    handle(action) {
      const { sfwMode } = useUiPrefs()
      if (sfwMode.value === action.enabled) return ACTION_NO_OP
      sfwMode.value = action.enabled
      return ACTION_APPLIED
    },
  },

  // -- project lifecycle ----------------------------------------------------

  'project-new': {
    summary: 'Start a new empty project (replaces the live document).',
    describe:
      'Adopts a fresh empty document through the shared adoption transition. The current document is discarded (autosave has already persisted it if enabled). ' +
      'Rejected while a generation is in flight or a Liquify or Magic Mask session has unapplied strokes or points. ' +
      'Reports no affected ids.',
    schema: z.strictObject({ type: z.literal('project-new') }),
    available: () => true,
    handle() {
      return newProject()
    },
  },

  'project-save': {
    summary:
      'Save the project: store it in IndexedDB and write its file in the projects folder, or download it.',
    describe:
      'Encodes the document to the project blob (the same fitted-cover image the PNG download renders) and saves it to IndexedDB. ' +
      "With a connected projects folder the blob is written to the document's file there: a document opened from or saved to the folder overwrites its own file; one without a file is saved under `name` (the document is renamed to it). " +
      'Without `name`, such a first save opens the Project name dialog and resolves only when a person answers it — automation passes `name`. ' +
      'A `name` whose file already holds another project rejects. `name` is ignored when the document already has its file. ' +
      'Without a connected folder the blob is downloaded as <name>.webp; success then means the store write and the download initiation — whether the OS-level download finished is not observable here. ' +
      'A failure resolves to `rejected` (the error toast is still shown) — never a false `applied`; a dismissed name dialog is a `no-op`. ' +
      "Does not advance the document revision (a first save's rename does) and reports no affected ids. `snapshot().projectsFolder` shows the linked file and the unsaved marker afterwards.",
    schema: z.strictObject({
      type: z.literal('project-save'),
      name: z.string().min(1).optional(),
    }),
    available: () => true,
    handle: async (action) => {
      const outcome = await saveProject(action.name === undefined ? {} : { name: action.name })
      if (outcome === 'cancelled') return ACTION_NO_OP
      return outcome === 'saved' ? ACTION_APPLIED : actionRejected('project save failed')
    },
  },

  'project-open': {
    summary: 'Open a project file from the connected projects folder (replaces the live document).',
    describe:
      'Reads `fileName` (a top-level file of the projects folder, e.g. "Sketch.webp") and adopts it through the shared adoption transition; the document name becomes the file name without its extension, and the file becomes the document\'s save target with no unsaved changes. ' +
      'Unsaved changes of the current document are discarded without asking (the browser dialog asks; this action does not). ' +
      'Available only while the projects folder is connected with access granted (`snapshot().projectsFolder.status` is `ready`). ' +
      'Rejected while a generation is in flight or a Liquify or Magic Mask session has unapplied strokes or points. ' +
      'A missing or non-project file rejects with the load-failure toast. Reports no affected ids.',
    schema: z.strictObject({ type: z.literal('project-open'), fileName: z.string().min(1) }),
    available: () => useProjectsFolder().status.value === 'ready',
    handle(action) {
      return openFolderProject(action.fileName)
    },
  },

  // -- generation lifecycle ---------------------------------------------------
  // Handlers resolve through the effect runtime (see jobEffects.ts): a
  // submitted job's result stays pending until the effect's terminal
  // handling and any attached auto-caption settle — no submission-only
  // mode. Preparation/busy/source refusals reject before any job exists
  // (their failure toasts still fire).

  'job-generate': {
    summary: 'Start a text-to-image generation job for one sprite.',
    describe:
      'Submits a text-to-image job for the named sprite with the given generation parameters; a new pending sprite is created on top of the stack. ' +
      'Availability validates the named spriteId against live state and refuses while a generation is busy (an active job or in-flight preparation). ' +
      'Completion: a refusal resolves `rejected` before any job exists. Once submitted, the result stays pending until the effect settles and reports `applied` with `job` — the job/sprite ids, `terminal` (`completed | failed | cancelled`; an inference failure is a terminal outcome, not a rejection), and the `detached` flag — plus the separate `caption` outcome (`applied | skipped | failed`, optional name/reason) for an attached auto-caption; a caption failure never fails the job. ' +
      'A caller that stops waiting neither cancels the job nor marks it failed: the still-running job stays inspectable via `snapshot()` and cancellable via `job-cancel-active`.',
    schema: z.strictObject({
      type: z.literal('job-generate'),
      spriteId: zSpriteId,
      params: zGenerationParams,
    }),
    available: (action) => spriteById(action.spriteId) !== undefined && !workIsBusy(),
    async handle(action) {
      const submission = useJobsStore().submitGenerate(action.spriteId, action.params)
      return generationActionResult(
        submission,
        submission.submitted ? [submission.spriteId] : undefined,
      )
    },
  },

  'job-redraw': {
    summary:
      'Redraw: Refine (one named sprite refines itself, 2+ refine the selection bounding box), or Replace / Blend / Expand of one sprite.',
    describe:
      "Submits a redraw job. `variant` picks the redraw: `refine` keeps the content and improves it; `replace` draws the sprite's Replace area anew with the scene as context (`replace-area-edit` selects it; an empty sprite starts with its whole rect, and a Patch or Replace result without an area of its own runs the area it came from again, hiding the earlier results); `blend` redraws only the edge band of the sprite's mask; `expand` makes the sprite larger: the sprite's rect plus `expand` (integer sprite pixels per side: positive adds area, negative crops into the sprite so the model does not see that part; at least one side positive; omitted, the Generation Panel's session frame for that sprite) is the target frame, the area past the picture is drawn anew with the scene as context, and the result covers the frame directly above the source, which is never changed. Omitted, `variant` follows the Generation Panel's mode (Refine while the panel shows Generate), as the redraw hotkey does. Replace, Blend and Expand take exactly one id and no `extend`; `expand` applies to Expand only. " +
      "Refine with exactly one id redraws that sprite's flattened local rect into a new pending sprite directly above its source; with 2+, the selection bbox is redrawn instead. " +
      "`extend` (one id only) redraws the sprite's rect grown by the transparent margins its change-mask band needs, so a band clipped at the rect fits: the extract, the change mask and the result cover the larger rect, the result's rect is that larger rect, and the source itself is never changed. Omitted, it follows the Generation Panel's Extend to fit band toggle for that sprite, which this redraw ends whatever its outcome. " +
      'Availability validates every named id against live state and refuses while a generation is busy (an active job or in-flight preparation, including the extract encode). ' +
      "Replace and Blend are also unavailable, with the reason reported by a refused dispatch and by `describeAction`, when: more than one sprite is named; the sprite is still rendering; the Union ControlNet support asset is downloading or not available; for Replace, no area is selected; for Blend, the sprite's mask is empty, has no edge (fully set everywhere) or no other visible sprite lies beneath the band. Expand shares the first three reasons, then refuses a frame that adds no area, one that keeps too little of the picture (under 64 sprite px on an axis, or under the whole side of a smaller sprite), one too narrow to render (a shorter render side under 256 px), and one whose new area is already covered by the picture. " +
      'Completion: preparation (encode failure, a source vanishing mid-encode) and refusals resolve `rejected` before any job exists. Once submitted, the result stays pending until the effect settles and reports `applied` with `job` — the job/sprite ids, `terminal` (`completed | failed | cancelled`), and the `detached` flag — plus the separate `caption` outcome for an attached auto-caption; a caption failure never fails the job.',
    schema: z.strictObject({
      type: z.literal('job-redraw'),
      spriteIds: z.array(zSpriteId),
      params: zGenerationParams,
      extend: z.boolean().optional(),
      variant: z.enum(['refine', 'replace', 'blend', 'expand']).optional(),
      expand: z
        .strictObject({
          left: z.number().int(),
          top: z.number().int(),
          right: z.number().int(),
          bottom: z.number().int(),
        })
        .optional(),
    }),
    available: (action) =>
      action.spriteIds.length >= 1 &&
      action.spriteIds.every((id) => spriteById(id) !== undefined) &&
      !workIsBusy() &&
      redrawRefusal(action) === null,
    unavailableReason: (action) => redrawRefusal(action),
    async handle(action) {
      const jobs = useJobsStore()
      const [only] = action.spriteIds
      const variant = redrawVariantOf(action)
      if (variant === 'expand' && only !== undefined) {
        return generationActionResult(
          await jobs.submitExpand(only, action.params, expandExtensionOf(action)),
        )
      }
      const target = variant === 'replace' ? replaceTargetOf(action) : null
      if (target && only !== undefined) {
        const { source, area, hide } = target
        const submission = await jobs.submitReplace(source.id, action.params, 'replace', {
          area,
          above: only,
          hide,
        })
        if (submission.submitted) {
          useReplaceArea().recordAttempt(submission.spriteId, target, 'replace')
        }
        return generationActionResult(submission)
      }
      if (variant !== 'refine' && variant !== 'expand' && only !== undefined) {
        return generationActionResult(await jobs.submitReplace(only, action.params, variant))
      }
      if (action.spriteIds.length !== 1 || only === undefined) {
        return generationActionResult(
          await jobs.submitSelectionBboxRedraw([...action.spriteIds], action.params),
        )
      }
      // The Extend to fit band session ends with the redraw it feeds.
      return useRedrawExtension().runRedraw(only, action.extend, async (extend) =>
        generationActionResult(await jobs.submitRedraw(only, action.params, { extend })),
      )
    },
  },

  'replace-area-edit': {
    summary: "Edit one sprite's Replace area: stroke, object at a point, clear, invert, undo.",
    describe:
      "Changes which part of the sprite Replace and Patch work on. The area is session state: it is not saved, never changes the sprite's mask, and has its own undo (`undo`, `redo`), apart from the document's. " +
      "`clear` empties it, `invert` flips it, `sprite-shape` selects what the sprite's mask shows. `stroke` adds or erases one hard-edged brush stroke through `points` in the sprite's own pixels, `sizeRatio` (0.02–1) being the brush diameter as a share of the shorter side. `object` segments the object at `point` (sprite pixels, on painted picture) and adds or subtracts it, grown by 2 % of its longer side. " +
      'An empty sprite starts with its whole rect, which the first addition replaces. Availability requires an idle sprite. An edit that changes nothing is a no-op; a failed segmentation is rejected with its reason. The snapshot reports the area as `replaceArea`.',
    schema: z.strictObject({
      type: z.literal('replace-area-edit'),
      spriteId: zSpriteId,
      edit: z.union([
        z.strictObject({ op: z.enum(['clear', 'invert', 'sprite-shape', 'undo', 'redo']) }),
        z.strictObject({
          op: z.literal('stroke'),
          mode: z.enum(['add', 'erase']),
          sizeRatio: z.number(),
          points: z.array(zPoint).min(1).max(4096),
        }),
        z.strictObject({
          op: z.literal('object'),
          mode: z.enum(['add', 'subtract']),
          point: zPoint,
        }),
      ]),
    }),
    available: (action) => spriteById(action.spriteId)?.status.kind === 'idle',
    async handle({ spriteId, edit }) {
      const sprite = spriteById(spriteId)
      if (!sprite) return ACTION_NO_OP
      const area = useReplaceArea()
      const before = area.ownArea(sprite)
      if (edit.op === 'object') {
        const reason = await useObjectPick().pick(sprite, edit.point, edit.mode)
        if (reason !== null) return actionRejected(reason)
      } else if (edit.op === 'stroke') {
        useAreaBrush().stroke(sprite, edit.points, edit.mode === 'erase', edit.sizeRatio)
      } else if (edit.op === 'clear') area.clear(spriteId)
      else if (edit.op === 'invert') area.invert(spriteId)
      else if (edit.op === 'sprite-shape') area.selectSpriteShape(spriteId)
      else if (edit.op === 'undo') area.undo(spriteId)
      else area.redo(spriteId)
      return area.ownArea(sprite) === before
        ? ACTION_NO_OP
        : actionApplied({ affectedSpriteIds: [spriteId] })
    },
  },

  'replace-area-patch': {
    summary: "Fill the sprite's Replace area with the surrounding picture, without a prompt.",
    describe:
      "The Generation Panel's Patch: continues the picture around the area across it, in a new patch sprite directly above the named sprite, visible only where it was filled. The fill reaches 1 % past the area and fades over 3 %. " +
      'Works on the same area as a Replace, including running the area of an earlier Replace result again. ' +
      'Availability requires one idle sprite with an area, the LaMa support asset, and no generation or other patch running; an unpainted Patch result is refused, because the fill would be identical. Rejected when no picture surrounds the area. Resolves after the command is committed; reports the created patch id, which becomes the selection.',
    schema: z.strictObject({ type: z.literal('replace-area-patch'), spriteId: zSpriteId }),
    available: (action) =>
      spriteById(action.spriteId) !== undefined &&
      !workIsBusy() &&
      useAreaPatch().unavailableReason([action.spriteId]) === null,
    unavailableReason: (action) => useAreaPatch().unavailableReason([action.spriteId]),
    handle: (action) => useAreaPatch().run(action.spriteId),
  },

  'job-cancel-active': {
    summary: 'Cancel the active generation job and settle with its terminal outcome.',
    describe:
      'Removes the unfinished sprite and its history entry at once, selects the sources again, requests cancellation of the one in-flight generation job and awaits the effect settlement: the result reports `job` with the terminal outcome (typically `terminal: "cancelled"`, or whatever terminal actually arrived first) and `detached: true`. ' +
      'Availability requires an active job or a redraw still preparing its input; dispatching without one is a structured rejection. A redraw cancelled while preparing never becomes a job, so the result has no `job`. ' +
      'A detached effect (submission undone or its sprite deleted mid-flight) still settles through its terminal callback without writing, toasting, or captioning. No caption outcome: a cancelled or detached job never captions.',
    schema: z.strictObject({ type: z.literal('job-cancel-active') }),
    available: () => useJobsStore().generationBusy.value,
    async handle() {
      const jobs = useJobsStore()
      const settled = jobs.activeJobSettlement()
      jobs.cancelActiveJob()
      if (!settled) return actionApplied()
      const settlement = await settled
      return actionApplied({ job: jobOutcomeOf(settlement) })
    },
  },

  // -- history operations ------------------------------------------------------

  'history-undo': {
    summary: 'Undo the top command.',
    describe:
      "Pops the most recent command and restores the document to its pre-exec state (selection follows the command's declared undo policy). " +
      'Blocked while a Magic Mask, 3D Turn, Liquify or Crop session is live (the session state is not on the command stack). ' +
      "Reports the undone transition's affected sprite ids; an empty stack is a structured rejection at availability, and a `null` undo is a no-op. " +
      'An active submission undo consumes the command (non-redoable) and detaches its live effect; the result stays pending until that detached effect settles, reporting its `job` terminal outcome.',
    schema: z.strictObject({ type: z.literal('history-undo') }),
    // Blocked while a Magic Mask session holds a frame sprite: the
    // session's own state is not on the command stack, and popping a
    // command underneath it would desync the scope composite.
    available: () =>
      useCommandStack().canUndo.value &&
      !useMagicMask().active.value &&
      !useTurn3d().active.value &&
      !useLiquify().active.value &&
      !useCrop().active.value,
    handle() {
      const committed = useCommandStack().undo()
      if (!committed) return ACTION_NO_OP
      const applied = actionApplied({ affectedSpriteIds: committedSpriteIds(committed) })
      return settleDetachedJobs(applied, committed.createdSpriteIds)
    },
  },

  'history-redo': {
    summary: 'Redo the most recently undone command.',
    describe:
      'Re-runs the top redoable command (deterministically — a settled generation redo replays the document with zero transport calls). ' +
      'Blocked while a Magic Mask, 3D Turn, Liquify or Crop session is live. ' +
      "Reports the redone transition's affected sprite ids; an empty redo branch is a structured rejection at availability, and a `null` redo is a no-op.",
    schema: z.strictObject({ type: z.literal('history-redo') }),
    available: () =>
      useCommandStack().canRedo.value &&
      !useMagicMask().active.value &&
      !useTurn3d().active.value &&
      !useLiquify().active.value &&
      !useCrop().active.value,
    handle() {
      const committed = useCommandStack().redo()
      if (!committed) return ACTION_NO_OP
      return actionApplied({ affectedSpriteIds: committedSpriteIds(committed) })
    },
  },
}

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

/** The union of a committed transition's affected sprite ids (deduplicated). */
function committedSpriteIds(committed: CommittedCommand): SpriteId[] {
  return [
    ...new Set([
      ...committed.createdSpriteIds,
      ...committed.deletedSpriteIds,
      ...committed.modifiedSpriteIds,
    ]),
  ]
}

/** Ids whose z slot changed across one reorder permutation, in the new order. */
function reorderAffectedIds(command: ReorderSpritesCommand): SpriteId[] {
  const affected: SpriteId[] = []
  for (let index = 0; index < command.orderAfter.length; index++) {
    const id = command.orderAfter[index]!
    if (command.orderBefore[index] !== id) affected.push(id)
  }
  return affected
}

// ---------------------------------------------------------------------------
// Generation settlement helpers — job outcomes come from the effect's own
// settlement, never from aggregating journal events during an await.
// ---------------------------------------------------------------------------

/** The plain job outcome projected from an effect settlement. */
function jobOutcomeOf(settlement: GenerationSettlement): JobOutcome {
  return {
    jobId: settlement.jobId,
    spriteId: settlement.spriteId,
    terminal: settlement.terminal,
    detached: settlement.detached,
    ...(settlement.message ? { message: settlement.message } : {}),
  }
}

/**
 * A generation submission → its fully settling action result: a refusal
 * (already toasted by the submit entry) rejects; a submission's result
 * stays pending until the effect's terminal handling and any attached
 * auto-caption settle, then reports the job outcome plus the separate
 * caption outcome. The active-job slot cleared at the terminal latch is
 * unchanged — settlement only adds caption completion on top.
 */
async function generationActionResult(
  submission: GenerationSubmission,
  affectedSpriteIds?: SpriteId[],
): Promise<ActionResult> {
  if (!submission.submitted) return actionRejected(submission.reason)
  const settlement = await submission.settled
  return actionApplied({
    ...(affectedSpriteIds ? { affectedSpriteIds } : {}),
    job: jobOutcomeOf(settlement),
    ...(settlement.caption ? { caption: settlement.caption } : {}),
  })
}

/**
 * Await the settlement of the one live generation effect detached among
 * `spriteIds` by a delete/undo transition, and attach its job outcome to
 * the result. The detach leaves the effect live until its terminal
 * callback (no write, no toast, no caption), so the promise is read right
 * after the synchronous command transition. No live effect → the result
 * passes through unchanged.
 */
function settleDetachedJobs(
  base: ActionResult,
  spriteIds: readonly SpriteId[],
): ActionResult | Promise<ActionResult> {
  const settlement = spriteIds
    .map((spriteId) => settlementOfLiveEffect(spriteId))
    .find((s) => s !== null)
  if (!settlement) return base
  return settlement.then((s) =>
    base.status === 'rejected' ? base : { ...base, job: jobOutcomeOf(s) },
  )
}

// ---------------------------------------------------------------------------
// Discovery — the validated, per-entry surface the agent bridge reads
// (src/application/agentBridge.ts). Availability logic lives ONLY here.
// ---------------------------------------------------------------------------

/** JSON-safe detached copy of one action's JSON Schema. */
type JsonSchemaObject = Record<string, unknown>

const jsonSchemaCache = new Map<Action['type'], JsonSchemaObject>()

/**
 * Generate (and cache) the JSON Schema for one action type through Zod.
 * A conversion failure is a programming error — it throws, and
 * `actionDescription` turns it into a structured error rather than
 * silently emitting a permissive schema.
 */
function jsonSchemaFor(type: Action['type']): JsonSchemaObject {
  const cached = jsonSchemaCache.get(type)
  if (cached) return cached
  const converted = z.toJSONSchema(registry[type].schema, { io: 'input' })
  const { '~standard': _standard, ...jsonSchema } = converted as JsonSchemaObject & {
    '~standard'?: unknown
  }
  const detached = JSON.parse(JSON.stringify(jsonSchema)) as JsonSchemaObject
  jsonSchemaCache.set(type, detached)
  return detached
}

function issuesOf(error: z.ZodError): AgentActionIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }))
}

/**
 * Sorted, compact catalog of every registered action type — the bridge's
 * `listActions()` reads exactly this.
 */
export function actionCatalog(): { type: Action['type']; summary: string }[] {
  const types = Object.keys(registry) as Action['type'][]
  return types.sort().map((type) => ({ type, summary: registry[type].summary }))
}

/**
 * Detailed description of one action type: summary, long description, and
 * its cached JSON Schema. With a candidate payload, the candidate is
 * validated with the entry's own schema — a malformed candidate returns
 * the structured validation error (with issues), a valid one additionally
 * reports current availability through the registry's own predicate.
 */
export function actionDescription(type: string, candidate?: unknown): AgentActionDescription {
  if (!(type in registry)) {
    return { ok: false, type, error: `unknown action type "${type}"` }
  }
  const actionType = type as Action['type']
  const entry = registry[actionType]
  let jsonSchema: JsonSchemaObject
  try {
    jsonSchema = jsonSchemaFor(actionType)
  } catch (error) {
    return {
      ok: false,
      type,
      error: `JSON Schema conversion failed for "${type}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    }
  }
  const base = { type, summary: entry.summary, description: entry.describe, jsonSchema }
  if (candidate === undefined) {
    return { ok: true, ...base }
  }
  const parsed = entry.schema.safeParse(candidate)
  if (!parsed.success) {
    return {
      ok: false,
      type,
      error: `candidate failed schema validation for "${type}"`,
      issues: issuesOf(parsed.error),
    }
  }
  const available = isAvailable(parsed.data)
  const reason = available ? null : unavailableReasonOf(parsed.data)
  return { ok: true, ...base, available, ...(reason ? { unavailableReason: reason } : {}) }
}

/** The schema-validated action, or a structured rejection carrying the issues. */
export type ActionValidation =
  | { ok: true; action: Action }
  | { ok: false; error: string; issues?: AgentActionIssue[] }

/**
 * Runtime-validate untrusted input against the per-type registry schema.
 * Malformed input (including an unknown or missing `type`) returns a
 * structured failure — no mutation, no availability check.
 */
export function validateAction(input: unknown): ActionValidation {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: 'action input is not an object' }
  }
  const type = (input as { type?: unknown }).type
  if (typeof type !== 'string') {
    return { ok: false, error: 'action input has no string "type"' }
  }
  if (!(type in registry)) {
    return { ok: false, error: `unknown action type "${type}"` }
  }
  const parsed = registry[type as Action['type']].schema.safeParse(input)
  if (!parsed.success) {
    return {
      ok: false,
      error: `payload failed schema validation for "${type}"`,
      issues: issuesOf(parsed.error),
    }
  }
  return { ok: true, action: parsed.data }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Whether `action` would currently dispatch — the per-action availability
 * re-evaluated against live state. Hotkey bindings consult this with their
 * resolved payload so a binding's availability is exactly the action's.
 */
export function isAvailable(action: Action): boolean {
  const entry = registry[action.type] as RegistryEntry<Action['type']>
  return entry.available(action)
}

/** The registry's user-facing reason for an unavailable `action`, if it gives one. */
function unavailableReasonOf(action: Action): string | null {
  const entry = registry[action.type] as RegistryEntry<Action['type']>
  return entry.unavailableReason?.(action) ?? null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve one semantic action. Availability is revalidated at dispatch;
 * synchronous handlers commit inside this call (before the returned
 * promise settles); expected failures resolve to a structured result and
 * never reject.
 */
export function dispatchAction(action: Action): Promise<ActionResult> {
  const entry = registry[action.type] as RegistryEntry<Action['type']>
  if (!entry.available(action)) {
    const reason = entry.unavailableReason?.(action) ?? null
    return Promise.resolve(actionRejected(reason ?? `"${action.type}" is unavailable`))
  }
  let out: ActionResult | Promise<ActionResult> | void
  try {
    out = entry.handle(action)
  } catch (error) {
    return Promise.resolve(actionRejected(errorMessage(error)))
  }
  if (out instanceof Promise) {
    return out.then(
      (result) => result ?? ACTION_APPLIED,
      (error) => actionRejected(errorMessage(error)),
    )
  }
  return Promise.resolve(out ?? ACTION_APPLIED)
}

// ---------------------------------------------------------------------------
// Payload helpers — resolve the current selection/prefs into an action.
// Shared by the hotkey registry (its entries resolve payloads and
// dispatch) and reusable by panels that submit the same intents.
// ---------------------------------------------------------------------------
/** The last-used generation parameters, as a detached plain object. */
export function currentGenerationParams(): ReturnType<
  typeof useUiPrefs
>['lastGenerationParams']['value'] {
  return { ...useUiPrefs().lastGenerationParams.value }
}
