// types/canvas.ts
//
// Core data types for MLX Draw's document/canvas model.
// Scope: single-document, single-user, Vue + Konva rendering.
//
// Types only — the pure operations over them live in the focused modules
// under `src/canvas/` (raster, document, sprite, geometry, bounds, render)
// and in `src/backend/sizes.ts` (generation sizes).

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Branded string ids so a SpriteId can't be passed where a JobId is expected. */
type Brand<T, B extends string> = T & { readonly __brand: B }

export type DocumentId = Brand<string, 'DocumentId'>
export type SpriteId = Brand<string, 'SpriteId'>
export type GroupId = Brand<string, 'GroupId'>
export type JobId = Brand<string, 'JobId'>

/**
 * Position/scale/rotation in canvas (world) space. Field names deliberately
 * mirror Konva.Node's own attrs (x, y, scaleX, scaleY, rotation) so a
 * Transform can be spread directly onto a Konva.Image / Konva.Group config
 * without a translation layer.
 */
export interface Transform {
  x: number
  y: number
  scaleX: number
  scaleY: number
  rotation: number // degrees, Konva convention
}

// ---------------------------------------------------------------------------
// Raster storage
// ---------------------------------------------------------------------------

/**
 * The one raster abstraction shared by a Sprite's per-layer surfaces
 * (`content`, `mask`, `composite`). All are painted through the same brush
 * code path (@doc docs/requirements.md#manual-editing: "paint sprite content, paint sprite alpha — same underlying
 * local-raster-plus-transform mechanism"), so all are backed by this same
 * canvas-plus-transform structure.
 *
 * "Native resolution" is just `width`/`height` here — there's no separate
 * stored field, so it can't drift from the actual pixel buffer. A sprite is
 * never resized (@doc docs/requirements.md#domain-model): generation results and
 * imports are new sprites at their own size. Only a quarter turn swaps the
 * two (@doc docs/frontend/canvas-operations.md#geometry-and-spaces).
 */
export interface RasterSurface {
  readonly width: number
  readonly height: number
  /** Client-side only. Backs a Konva.Image's `image` prop directly. */
  readonly canvas: HTMLCanvasElement
  readonly ctx: CanvasRenderingContext2D
  /**
   * Call after any direct pixel mutation, then layer.batchDraw(). Also the
   * type used for each throwaway backend preview frame while a job is
   * pending: a plain `raster = createRasterSurface(...)` per frame, drawn
   * into and assigned, with the previous one left for GC. No object-URL or
   * ImageBitmap lifetime to track — everything here is a canvas, not a blob.
   */
  markDirty(): void
}

// ---------------------------------------------------------------------------
// Generation / provenance
// ---------------------------------------------------------------------------

type GenerationMode = 'text-to-image' | 'redraw'
type SeedMode = 'fixed' | 'increment' | 'random'

/**
 * The four redraws of one sprite: Refine keeps the content and improves
 * it, Replace draws the area anew with the scene as context, Blend redraws
 * only the edge band of the sprite's mask, Expand makes the sprite larger
 * and draws the area past its edges anew.
 */
export type RedrawVariant = 'refine' | 'replace' | 'blend' | 'expand'

/**
 * Margins in a sprite's own pixels, one per side, around its rect: a
 * positive margin grows the rect past that side, a negative one moves the
 * side inward. A redraw extended to fit its band grows the rect; the crop
 * of a Replace or Blend redraw may lie partly or wholly inside it; an
 * Expand frame grows it on the sides the user extends and shrinks it on
 * those the user crops.
 */
export interface SpriteMargins {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * Whatever string is in the model picker dropdown. Left as a plain string
 * rather than a union so the model list is data (backend-side config)
 * instead of a type that has to be edited whenever a checkpoint is
 * added/removed.
 */
type ModelId = string

/**
 * `model` is the only selectable axis; the step schedule is fixed (the one
 * tuned value in backend/quality.ts, not part of this domain model).
 */
export interface GenerationProvenance {
  mode: GenerationMode
  prompt: string
  model: ModelId
  seed: number
  seedMode: SeedMode
  /** Sprite-scoped source for redraw. Null for text-to-image. */
  parentSpriteId: SpriteId | null
  /** Redraw, relative %. Absent for the other modes. */
  padding?: number
  /** Redraw: share of the base image's signal kept at the denoise start,
   *  in %. Absent for the other modes. */
  retainPercent?: number
  /** Refine that held the layout: its Layout guide, the share of the steps
   *  the ControlNet ran in, in % (`retainPercent` is then the fixed start).
   *  Absent otherwise. */
  holdLayoutPercent?: number
  /** Redraw: resolved step count (auto or user-chosen). Absent for the
   *  other modes. */
  effort?: number
  /** Single-sprite redraw: the change-mask band it was submitted with.
   *  Absent for the other modes and for a multi-sprite redraw. */
  band?: RedrawBand
  /** Redraw: which redraw ran; absent reads as Refine.
   *  Absent for the other modes. */
  variant?: RedrawVariant
  /** Expand: the frame's extension past each side of the source's rect,
   *  in the source's own pixels, negative where it crops. Absent for the other modes. */
  expand?: SpriteMargins
}

/**
 * Provenance of a Magic Mask cut-out: the flattened entity the session
 * masked out of the scope composite. The lineage worth recording is the
 * frame rect the entity was selected in — the frame sprite itself is
 * transient and consumed by the cut-out command, so no id survives.
 */
export interface EntityMaskProvenance {
  mode: 'entityMask'
  frame: WorldBounds
}

/**
 * Provenance of a Magic Mask removal patch: the picture's own continuation
 * filled into the selection (@doc docs/backend/inpainting.md). It records
 * the frame rect the object was selected in and the band the hole was
 * widened by (grow and fade, % of the object's longer side).
 */
export interface ObjectRemovalProvenance {
  mode: 'objectRemoval'
  frame: WorldBounds
  grow: number
  fade: number
}

/**
 * Everything a sprite's provenance can be: a generation record, a cut-out
 * record, a removal-patch record, or hand-authored (null).
 */
export type SpriteProvenance = GenerationProvenance | EntityMaskProvenance | ObjectRemovalProvenance

// ---------------------------------------------------------------------------
// Canvas Sprite
// ---------------------------------------------------------------------------

export type SpriteStatus =
  | { kind: 'idle' }
  /** Transform-only editing per @doc docs/requirements.md#generation-behavior; jobId lets the UI cancel/track it. */
  | { kind: 'pending'; jobId: JobId }
  /**
   * Transient Magic Mask frame: a fully-transparent rect sprite at the top
   * of the stack while a session is live. Never on the command stack,
   * excluded from persistence (`isPersistable`) and from every
   * flatten/bounds pass (the scene-source selector in canvas/document.ts),
   * removed directly when the session ends.
   */
  | { kind: 'frame' }

/**
 * A per-sprite layer triplet:
 *  - `content` carries the RGBA pixels the user can paint with the
 *    sprite-content brush and that filters/imports populate.
 *  - `mask` is a real-alpha canvas (RGB can be anything; white is the
 *    natural choice). The sprite-alpha brush reveals into mask alpha;
 *    the same brush with erase mode paints with destination-out.
 *  - `composite` is the result of compositing `content` through `mask`,
 *    recomputed in place by the document store whenever either source
 *    layer changes. WorldSpriteNode binds its Konva.Image to
 *    `composite.canvas`; export reads from `composite.canvas` too.
 *
 * All three share the same width/height. See
 * `createCanvasSpriteTriplet(width, height)` for the single factory.
 */
export interface CanvasSpriteTriplet {
  content: RasterSurface
  mask: RasterSurface
  composite: RasterSurface
}

/**
 * Full pending lifecycle, all under one CanvasSprite.id from start to finish:
 *  1. Job is submitted. A CanvasSprite is created immediately, status
 *     'pending', on top of the stack for text-to-image, directly above its
 *     source for a redraw.
 *  2. `content` is filled right away with a placeholder derived from the
 *     generation input via the blur+desaturate filter path
 *     (@doc docs/requirements.md#generation-behavior) — the source content for generate, the flattened extract for
 *     redraw; a transparent input has a transparent placeholder, so a blank
 *     frame before the first real preview is possible in that case.
 *  3. As the backend streams preview frames, `content` is reassigned to
 *     progressively updated RasterSurfaces (or repainted into the same one —
 *     an implementation choice, not a type-level one).
 *  4. On completion, `content` is reassigned once more to the final-resolution
 *     result and `status` flips to 'idle'. The sprite's id never changes, so
 *     anything holding a reference to it (selection, the sprites array
 *     entry) keeps working across the whole transition.
 */
/**
 * A sprite's non-destructive effects. Neutral values: exposure 0 (stops),
 * contrast 1, saturation 1, hue 0 (degrees), blur 0 (sprite-local pixels)
 * (@doc docs/frontend/sprite-effects.md#model).
 */
export interface SpriteEffects {
  exposure: number
  contrast: number
  saturation: number
  hue: number
  blur: number
}

export type SpriteEffectKey = keyof SpriteEffects

export type TextAlign = 'left' | 'center' | 'right'
export type TextVerticalAlign = 'top' | 'middle' | 'bottom'

/**
 * The editable text of a text box: the source its content raster is
 * rendered from (@doc docs/frontend/text-boxes.md#model). Sizes are in the
 * sprite's own raster pixels.
 */
export interface SpriteText {
  /** The text; a `\n` is a line break. */
  content: string
  /** A font id from the bundled catalogue (canvas/fonts.ts). */
  fontId: string
  /** Font size in the sprite's raster pixels. */
  fontSize: number
  /** Opaque `#rrggbb` text colour. */
  color: string
  bold: boolean
  italic: boolean
  align: TextAlign
  verticalAlign: TextVerticalAlign
}

export interface CanvasSprite {
  id: SpriteId
  /**
   * User-editable display name. `null` = unnamed; the UI falls back to
   * `id.slice(0, 6)`. VLM auto-captions only fill a null name (never clobber
   * a manual rename); a manual ✨ request always overwrites.
   */
  name: string | null
  content: RasterSurface
  mask: RasterSurface
  composite: RasterSurface
  transform: Transform
  /** Multiplies with per-pixel alpha at render/export time; independent of `visible` (@doc docs/requirements.md#domain-model). */
  opacity: number
  /**
   * Non-destructive colour and blur effects, applied at render and bake
   * time over the composite; the rasters stay untouched
   * (@doc docs/frontend/sprite-effects.md).
   */
  effects: SpriteEffects
  /**
   * Present on a text box: the text its content raster is rendered from.
   * Null on every other sprite, and once the text is rasterized
   * (@doc docs/frontend/text-boxes.md).
   */
  text: SpriteText | null
  visible: boolean
  status: SpriteStatus
  /** Null = hand-painted or imported, never generated or cut out. */
  provenance: SpriteProvenance | null
}

/**
 * Z-order is the array's own order — the spec's "per-sprite metadata:
 * z-order" is just position-in-list — which maps 1:1 onto Konva child
 * order, so there's no separate zIndex field to keep in sync.
 */
type SpriteList = CanvasSprite[]

// ---------------------------------------------------------------------------
// Groups — contiguous z-blocks
// ---------------------------------------------------------------------------

/**
 * A named group of sprites occupying ONE CONIGUOUS RANGE of
 * `document.sprites`. Groups add organization on top of the flat z-order —
 * they never replace it: Konva child order, the file-format frame pairing,
 * and every splice rule keep reading plain array order.
 *
 * Invariants (all mutations must go through the `useDocumentStore` group
 * actions, which maintain both):
 *  1. `group.spriteIds` are exactly the ids of one contiguous range in
 *     `document.sprites`, in ascending array order.
 *  2. A sprite belongs to at most one group; every id in `spriteIds`
 *     exists in `sprites`.
 * `groups` array order is NOT semantic — the block's position in `sprites`
 * defines render order.
 */
export interface CanvasSpriteGroup {
  id: GroupId
  /** User-editable display name. Default "Group N", inline-renameable. */
  name: string
  /** Members in z-order within the block (ascending array index). */
  spriteIds: SpriteId[]
  /**
   * Group visibility: a hidden group hides every member at render and bake
   * time while the members' own `visible` flags stay untouched.
   */
  visible: boolean
  /**
   * Sprites Panel presentation: the header row hides its member rows, and a
   * canvas click on a member selects the whole group. Persisted with the
   * document, changed outside the undo history.
   */
  collapsed: boolean
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

interface CanvasSettings {
  panX: number
  panY: number
  zoom: number
  snapEnabled: boolean
  /** Output canvas dimensions for `flatten()` (blank-frame fallback and the
   *  documented export target size). Content-fitted export uses
   *  `flattenDocumentFitted` instead, which derives its own bounds. */
  canvasWidth: number
  canvasHeight: number
}

export interface Document {
  id: DocumentId
  name: string
  sprites: SpriteList // order === z-order
  /**
   * Contiguous z-block groups — see `CanvasSpriteGroup` for the invariants
   * every mutation must preserve. Array order is not semantic.
   */
  groups: CanvasSpriteGroup[]
  canvasSettings: CanvasSettings
}

// ---------------------------------------------------------------------------
// Serialized form (@doc docs/project-file-format.md)
// ---------------------------------------------------------------------------

/**
 * Everything about a CanvasSprite except its pixels. Also drops `status`:
 * transient sprites (pending, the Magic Mask frame) are filtered out before
 * serialization (see `isPersistable`), so every sprite that reaches this
 * point is implicitly idle — no field needed to say so.
 */
export type SerializedCanvasSprite = Omit<
  CanvasSprite,
  'content' | 'mask' | 'composite' | 'status' | 'effects' | 'text'
> & {
  /** Sparse: only non-neutral effect values are written; a missing value decodes as neutral. */
  effects?: Partial<SpriteEffects>
  /** Present only on text boxes; a missing key decodes as a plain sprite. */
  text?: SpriteText
}

/** The persisted shape of a `CanvasSpriteGroup` in the project-file JSON metadata. */
export interface SerializedCanvasSpriteGroup {
  id: GroupId
  name: string
  spriteIds: SpriteId[]
  visible: boolean
  /** Additive key: files that lack it decode as expanded. */
  collapsed?: boolean
}

/**
 * The JSON half of the file format. `sprites[i]` pairs with the i-th
 * content/mask pair of raster chunks
 * (@doc docs/project-file-format.md#rasters) — array position is the only
 * link between the two, so insertion/removal on either side must keep both
 * in lockstep.
 */
export interface SerializedDocument {
  id: DocumentId
  name: string
  canvasSettings: CanvasSettings
  sprites: SerializedCanvasSprite[]
  /**
   * Additive optional key (same format version): files saved before it
   * existed simply lack it, and readers that predate it ignore it. Entries
   * must satisfy the contiguity invariant against `sprites`; the decoder
   * drops any that don't (defensive — a stale record saved after a
   * within-block reorder can violate it).
   */
  groups?: SerializedCanvasSpriteGroup[]
}

// ---------------------------------------------------------------------------
// Generation job — app-wide, at most one in flight (@doc docs/requirements.md#generation-behavior: no queue, no retry)
// ---------------------------------------------------------------------------

export interface GenerationParams {
  prompt: string
  seed: number
  seedMode: SeedMode
  model: ModelId
  /** Redraw only. */
  paddingPercent?: number | undefined
  /** Redraw only: share of the source's signal kept at the denoise start, in %;
   *  higher retains more of the source. */
  retainPercent?: number | undefined
  /** Denoise step count; undefined = `DEFAULT_EFFORT`. */
  effort?: number | undefined
  /** Redraw only: restore the source's smooth light and colour after the
   *  decode; undefined = on. */
  autoColor?: boolean | undefined
  /** Refine only: hold the source's layout with the ControlNet; undefined =
   *  off. While on, `holdLayoutPercent` applies and `retainPercent` does not
   *  (@doc docs/frontend/redraw-modes.md#hold-layout). */
  holdLayout?: boolean | undefined
  /** Refine only: the Layout guide (ControlNet, `end_at`) while the layout is
   *  held, the share of the steps the ControlNet runs in, from the first one
   *  on, in %. A share, so it survives a change of effort; undefined =
   *  `DEFAULT_HOLD_LAYOUT_PERCENT`. */
  holdLayoutPercent?: number | undefined
  /** Single-sprite redraw only: the change mask's band around the edge of
   *  the source's fully set mask; undefined = `DEFAULT_REDRAW_BAND`. */
  band?: RedrawBand | undefined
}

/**
 * The band of a single-sprite redraw's change mask, measured from the edge
 * of the region where the source's mask is fully set. Widths are % of that
 * region's longer side (@doc docs/frontend/redraw-change-mask.md#the-band).
 */
export interface RedrawBand {
  /** Full-strength strip outside the edge. */
  grow: number
  /** Outward feather: a ramp from 1 down to 0, starting where grow ends. */
  fade: number
  /** Keep the interior: only the edge band may change. */
  protect: boolean
  /** Inward feather (protected interior only): a ramp from 0 deep inside
   *  up to 1 at the edge. */
  edge: number
}

/** UI default band: no grow, no fade, interior included — a plain redraw. */
export const DEFAULT_REDRAW_BAND: Readonly<RedrawBand> = Object.freeze({
  grow: 0,
  fade: 0,
  protect: false,
  edge: 5,
})

/** Upper bound of each band width slider, in %. */
export const REDRAW_BAND_MAX_PERCENT = 25

/** UI default for `paddingPercent` (redraw), in %. */
export const DEFAULT_PADDING_PERCENT = 10

/** UI default for `retainPercent` (redraw); bounds live with the schedule
 *  math in backend/quality. */
export const DEFAULT_RETAIN_PERCENT = 70

/** UI default for `holdLayoutPercent`. */
export const DEFAULT_HOLD_LAYOUT_PERCENT = 70

/** Default for `effort` (denoise steps), in every mode. */
export const DEFAULT_EFFORT = 4

export interface GenerationJob {
  id: JobId
  mode: GenerationMode
  /**
   * Every mode creates a new pending sprite and leaves its source untouched.
   * This id is always that new sprite: top of stack for text-to-image;
   * directly above the source for redraw (inside its group block when it has
   * one).
   */
  targetSpriteId: SpriteId
  params: GenerationParams
  /** Redraw only: which redraw runs. Absent for text-to-image. */
  variant?: RedrawVariant
}

export interface Vector2 {
  x: number
  y: number
}

// ---------------------------------------------------------------------------
// World space
// ---------------------------------------------------------------------------

/**
 * Axis-aligned rectangle in canvas (world) space — the common currency of
 * the geometry/bounds/renders modules (src/canvas/geometry.ts,
 * src/canvas/bounds.ts, src/canvas/render.ts), Magic Mask frames and
 * provenance, and the viewport fit actions.
 */
export interface WorldBounds {
  x: number
  y: number
  width: number
  height: number
}
