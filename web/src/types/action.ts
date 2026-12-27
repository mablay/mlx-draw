// types/action.ts
//
// Application intents. An action is a serializable, discriminated
// plain-data description of one user (or future agent) intent — ids,
// numbers, transforms, generation parameters — never functions, DOM
// objects, canvases, blobs, sprites, or raster surfaces. Actions are the
// one semantic entry point shared by hotkeys, panels, and the pointer
// commit paths that carry plain-data inputs; they are resolved by the
// registry in src/application/actions.ts into document transitions
// (commands, pushed through the single command stack) and non-command
// application transitions.
//
// Deliberately NOT actions: raster-backed gestures whose inputs are live
// interaction state — decoded image imports, Magic Mask cut-outs, and the
// pointer brush paths (those commit through `commitPreparedCommand`, see
// src/application/commit.ts). Their semantic counterparts with explicit
// plain-data inputs exist: `sprite-paint-stroke` and `sprite-fill` below.
// Also not actions: pure preference/chrome handlers (tool switching,
// brush settings, panel visibility), and transient Magic Mask session
// operations (points, frame drags). Selection changes are a semantic
// action (`selection-set`) but a session transition, not history.

import type {
  GenerationParams,
  GroupId,
  JobId,
  RedrawVariant,
  SpriteEffectKey,
  SpriteId,
  SpriteMargins,
  SpriteText,
  Transform,
  WorldBounds,
} from './canvas.js'
import type { LiquifyStroke } from './liquify.js'

// ---------------------------------------------------------------------------
// Semantic brush payload shapes
// ---------------------------------------------------------------------------

/**
 * The explicit stroke target of a `sprite-paint-stroke` action. Mirrors
 * the pointer path's `BrushTarget` (types/brush.ts) — content paint
 * strokes write the sprite's content and carry the opaque `#RRGGBB` paint
 * color (`mode` optional, `paint`); content erase strokes subtract the
 * content's own alpha and carry no color; sprite-alpha strokes write the
 * sprite's mask in the given direction (`erase` is the UI's mask "hide").
 * Plain data only: ids are plain strings at the schema layer.
 */
type SemanticStrokeTarget =
  | { kind: 'sprite-content'; spriteId: SpriteId; color: string; mode?: 'paint' | undefined }
  | { kind: 'sprite-content'; spriteId: SpriteId; mode: 'erase' }
  | { kind: 'sprite-alpha'; spriteId: SpriteId; mode: 'reveal' | 'erase' }

/** Explicit brush settings — same shape and units as `BrushSettings`. */
interface SemanticStrokeSettings {
  sizeRatio: number
  hardness: number
  opacity: number
}

/** One stroke point, in the target sprite's local raster space. */
interface SemanticStrokePoint {
  x: number
  y: number
}

/**
 * The plain-data pose of a 3D Turn: the object's rotation about its pivot in
 * degrees, composed as a camera orbit (yaw about the object's own vertical
 * axis, then pitch about the view's horizontal axis, then roll in the picture
 * plane), an in-plane move and a depth offset as
 * fractions of the pivot's depth (positive `dz` is toward the camera), the
 * focal-length multiplier, and the pivot as a pixel of the sprite's own
 * raster (null = the surface's median point).
 */
export interface TurnPosePayload {
  yaw: number
  pitch: number
  roll: number
  dx: number
  dy: number
  dz: number
  focalScale: number
  pivot: { x: number; y: number } | null
}

/** Some fields of a text record; the ones given replace the current values. */
export type SpriteTextPatch = { [K in keyof SpriteText]?: SpriteText[K] | undefined }

// ---------------------------------------------------------------------------
// Action payloads
// ---------------------------------------------------------------------------

/** One sprite's transform transition inside a `sprite-transform` action: gesture-start → gesture-end snapshots, plain data. */
interface TransformUpdate {
  spriteId: SpriteId
  before: Transform
  after: Transform
}

/** One edit of a Replace area; points are in the sprite's own pixels. */
type ReplaceAreaEdit =
  | { op: 'clear' | 'invert' | 'sprite-shape' | 'undo' | 'redo' }
  | { op: 'stroke'; mode: 'add' | 'erase'; sizeRatio: number; points: SemanticStrokePoint[] }
  | { op: 'object'; mode: 'add' | 'subtract'; point: SemanticStrokePoint }

/** The shared payload of `object-remove` and `object-isolate`. */
interface ObjectRemovalActionPayload<T extends 'object-remove' | 'object-isolate'> {
  type: T
  spriteId?: SpriteId | undefined
  rect?: WorldBounds | undefined
  points: { x: number; y: number; label: 0 | 1 }[]
  grow?: number | undefined
  fade?: number | undefined
}

/**
 * The action union — every semantic intent the application dispatches.
 * `type` is the stable discriminator (also the registry key); every other
 * field is JSON-safe. Adding an intent means extending this union AND
 * registering its availability + handler in src/application/actions.ts.
 */
export type Action =
  // -- undoable document edits (resolved into commands) --------------------
  | { type: 'sprite-delete'; spriteIds: SpriteId[] }
  | { type: 'sprite-duplicate'; spriteIds: SpriteId[] }
  /** Copy the named sprites: a PNG to the system clipboard, the sprites to the clipboard cache. */
  | { type: 'sprites-copy'; spriteIds: SpriteId[] }
  /** Copy the named sprites, then delete them as one undoable command. */
  | { type: 'sprites-cut'; spriteIds: SpriteId[] }
  | { type: 'sprite-flatten'; spriteId: SpriteId }
  /** Flatten gated to empty sprites — composites the clip canvas space into the target. */
  | { type: 'sprite-bake-clip'; spriteId: SpriteId }
  /** Merge the named sprites into one new ~1MP sprite over their smallest containing rect; sources are deleted unless `keepSources`. */
  | { type: 'sprite-merge'; spriteIds: SpriteId[]; keepSources: boolean }
  | { type: 'sprite-invert-mask'; spriteIds: SpriteId[] }
  | { type: 'sprite-toggle-visibility'; spriteIds: SpriteId[]; visible: boolean }
  | { type: 'sprite-transform'; updates: TransformUpdate[] }
  /**
   * Turn one sprite in depth (3D Turn): infer its geometry, render the
   * posed mesh and replace the sprite with a new one fitted to the turned
   * object. `mode` defaults to the persisted stretch/holes preference.
   */
  | {
      type: 'turn-sprite-3d'
      spriteId: SpriteId
      pose: TurnPosePayload
      mode?: 'stretch' | 'holes' | undefined
    }
  /** Cut whole sprite pixels away per side; the rest looks unchanged. */
  | ({ type: 'sprite-crop'; spriteId: SpriteId } & SpriteMargins)
  /**
   * Liquify one sprite in place, or the flattened picture inside a world
   * rect into one new sprite on top. Stroke coordinates are the sprite's
   * local raster pixels, or world units from the rect's origin.
   */
  | {
      type: 'liquify'
      scope: { kind: 'sprite'; spriteId: SpriteId } | { kind: 'rect'; rect: WorldBounds }
      strokes: LiquifyStroke[]
    }
  /**
   * Magic Mask's Remove (`object-remove`: the patch) or Isolate
   * (`object-isolate`: the patch plus the cut-out above it) without a
   * session: the scope is one sprite's world rect (that sprite is the
   * source) or a world rect, exactly one of the two. The points are world
   * coordinates with SAM's labels; Grow and Fade default to the persisted
   * grow-step values.
   */
  | ObjectRemovalActionPayload<'object-remove'>
  | ObjectRemovalActionPayload<'object-isolate'>
  /** A new blank sprite at the bbox placement transform (native raster dims `width`×`height`). */
  | { type: 'sprite-create-empty'; x: number; y: number; width: number; height: number }
  /**
   * A new text box covering a world rect; `text` fields override the
   * defaults (@doc docs/frontend/text-boxes.md#creating-a-text-box).
   */
  | {
      type: 'text-create'
      x: number
      y: number
      width: number
      height: number
      text?: SpriteTextPatch | undefined
    }
  /** Change a text box's text: the given fields replace the current ones. */
  | { type: 'text-edit'; spriteId: SpriteId; text: SpriteTextPatch }
  /** Turn a text box into a plain sprite with the same pixels. */
  | { type: 'text-rasterize'; spriteId: SpriteId }
  /** A blank sprite over one sprite's exact rect, inserted directly above it. */
  | { type: 'sprite-create-empty-above'; spriteId: SpriteId }
  /** Move one sprite to a z slot within (or across the loose rows of) the current order — the panel's within-block drops. */
  | { type: 'zorder-move-sprite'; spriteId: SpriteId; targetIndex: number }
  /** One nudge press of any selection shape — resolved through the block-aware planner. */
  | { type: 'zorder-nudge'; step: -1 | 1 }
  | { type: 'group-create'; spriteIds: SpriteId[] }
  | { type: 'group-delete'; groupId: GroupId }
  /** Move sprites into a target group's block, or out of every group when `targetGroupId` is null (ungroup). */
  | {
      type: 'group-move-sprites'
      spriteIds: SpriteId[]
      targetGroupId: GroupId | null
      targetIndex: number | null
    }
  | { type: 'group-reorder-block'; groupId: GroupId; targetIndex: number }
  /** One sprite's opacity set, committed through the shared appearance command. */
  | { type: 'sprite-set-opacity'; spriteId: SpriteId; opacity: number }
  /** One sprite's effect value set, committed through the shared appearance command. */
  | { type: 'sprite-set-effect'; spriteId: SpriteId; effect: SpriteEffectKey; value: number }
  /** One group's own visibility set; members' own flags are never written. */
  | { type: 'group-set-visibility'; groupId: GroupId; visible: boolean }
  /**
   * Semantic fill: one idle sprite's entire content replaced with an
   * opaque `#RRGGBB` color (mask untouched). Already-solid content is a
   * no-op.
   */
  | { type: 'sprite-fill'; spriteId: SpriteId; color: string }
  /**
   * Semantic brush stroke with explicit target, settings, and 1–4096
   * local-raster points, committed through the same rasterizer + paint
   * command the pointer path uses. Out-of-bounds points are clipped, not
   * rejected; a stroke that changes no bytes is a no-op.
   */
  | {
      type: 'sprite-paint-stroke'
      target: SemanticStrokeTarget
      settings: SemanticStrokeSettings
      points: SemanticStrokePoint[]
    }

  // -- non-command document transitions (never undoable) --------------------
  /**
   * Replace the whole selection (empty list clears it). A non-undoable
   * session transition like rename — no command, no history. An identical
   * set is a no-op.
   */
  | { type: 'selection-set'; spriteIds: SpriteId[] }
  | { type: 'sprite-rename'; spriteId: SpriteId; name: string | null }
  | { type: 'group-rename'; groupId: GroupId; name: string }
  | { type: 'viewport-pan-zoom'; panX: number; panY: number; zoom: number }
  | { type: 'viewport-zoom-fit' }
  | { type: 'viewport-zoom-fit-selection'; spriteIds: SpriteId[] }

  // -- preferences -------------------------------------------------------------
  /** SFW mode on or off (persisted UI preference); applies to the next submission. */
  | { type: 'sfw-mode-set'; enabled: boolean }

  // -- project lifecycle -----------------------------------------------------
  | { type: 'project-new' }
  /** `name` names a first save into the projects folder (instead of the name dialog). */
  | { type: 'project-save'; name?: string | undefined }
  /** A top-level file of the connected projects folder. */
  | { type: 'project-open'; fileName: string }

  // -- generation lifecycle --------------------------------------------------
  | { type: 'job-generate'; spriteId: SpriteId; params: GenerationParams }
  /** One selected id redraws the sprite; 2+ redraw the selection bbox. */
  | {
      type: 'job-redraw'
      spriteIds: SpriteId[]
      params: GenerationParams
      /** One id only: redraw the rect grown so the band fits; omitted = the panel's Extend toggle. */
      extend?: boolean | undefined
      /** Which redraw runs; omitted = Refine. Replace, Blend and Expand take one id and no `extend`. */
      variant?: RedrawVariant | undefined
      /** Expand only: the frame past each side of the sprite's rect, in its own pixels (negative crops); omitted = the session frame. */
      expand?: SpriteMargins | undefined
    }
  /**
   * Edits the Replace area of one sprite (session state, not undoable through
   * the document's history; @doc docs/frontend/replace-area.md#automation).
   */
  | { type: 'replace-area-edit'; spriteId: SpriteId; edit: ReplaceAreaEdit }
  /** Fills the sprite's Replace area with the picture's own continuation. */
  | { type: 'replace-area-patch'; spriteId: SpriteId }
  /** Cancel the active submission: its unfinished sprite and history entry are removed. */
  | { type: 'job-cancel-active' }

  // -- history operations ------------------------------------------------------
  | { type: 'history-undo' }
  | { type: 'history-redo' }

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/**
 * Structured outcome of one generation job's effect settlement, carried on
 * the applied result of the generation lifecycle actions. The job/sprite
 * ids and the terminal/detached flags come from the effect's own metadata,
 * never from aggregating journal events. A still-running job that a caller
 * stopped waiting for keeps its job inspectable and cancellable — a
 * caller-side timeout never fabricates a terminal outcome.
 */
export interface JobOutcome {
  jobId: JobId
  spriteId: SpriteId
  /** The terminal latch outcome — an inference failure is `failed`, not a rejection. */
  terminal: 'completed' | 'failed' | 'cancelled' | 'blocked'
  /** The user-facing message of a `blocked` job (SFW mode stopped it). */
  message?: string
  /** True when the job was detached mid-flight (cancelled, submission undone, sprite deleted). */
  detached: boolean
}

/**
 * Structured auto-caption outcome — always separate from the job outcome:
 * a caption failure never turns a successfully generated image into a
 * failed job. `name` carries the applied caption; `reason` explains a
 * skip/failure.
 */
export interface CaptionOutcome {
  outcome: 'applied' | 'skipped' | 'failed'
  name?: string
  reason?: string
}

/**
 * Structured dispatch result. `applied` — the intent ran and produced its
 * transition; `no-op` — the intent was valid but changed nothing (an edge
 * clamped nudge, a no-op visibility press, an identical `selection-set`)
 * and no history entry exists; `rejected` — availability failed at dispatch
 * (revalidated against live state) or the handler failed; `reason` carries
 * the user-facing cause. Dispatch never throws — expected failures come
 * back as results.
 *
 * `applied`/`no-op` results may carry the ids the transition affected,
 * taken from the command's own committed metadata (or the non-command
 * transition's own target) — never re-derived by scanning journal events.
 * Absent arrays mean "none reported" (e.g. viewport moves).
 *
 * Generation lifecycle actions additionally carry `job` (the effect's
 * terminal settlement) and, for an attached auto-caption, `caption` — both
 * additive and absent on every other action.
 */
export interface ActionAffected {
  affectedSpriteIds?: SpriteId[] | undefined
  affectedGroupIds?: GroupId[] | undefined
  /** The generation effect's terminal settlement (generation actions only). */
  job?: JobOutcome
  /** The attached auto-caption's separate outcome (attached completion only). */
  caption?: CaptionOutcome
}

export type ActionResult =
  | ({ status: 'applied' } & ActionAffected)
  | ({ status: 'no-op' } & ActionAffected)
  | { status: 'rejected'; reason: string }

export function actionRejected(reason: string): ActionResult {
  return { status: 'rejected', reason }
}

/** An `applied` result carrying the transition's affected ids (both optional). */
export function actionApplied(affected?: ActionAffected): ActionResult {
  return affected ? { status: 'applied', ...affected } : { status: 'applied' }
}

export const ACTION_APPLIED: ActionResult = actionApplied()
export const ACTION_NO_OP: ActionResult = { status: 'no-op' }
