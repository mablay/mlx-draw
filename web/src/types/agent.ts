// types/agent.ts
//
// Serializable contracts for the development-only agent bridge
// (src/application/agentBridge.ts, `apiVersion: 1`). Everything here is
// plain JSON-safe data: ids, numbers, booleans, strings — never closures,
// canvases, blobs, or raster surfaces. The bridge turns live application
// state into these shapes on demand; the shapes are the stable surface an
// in-page consumer reads.
//
// Snapshot and dispatch shapes stay raster-free. The capture and
// describe-capture sections below are the deliberate exceptions: their
// results carry raster-derived data (a hash, RGBA samples, and —
// optionally — a base64 PNG; plus the white-composite VLM-input hash),
// which belong only there and never in the snapshot shapes.
//
// Incompatible changes to these shapes require a bridge `apiVersion` bump.

import type {
  DocumentId,
  GenerationJob,
  GroupId,
  JobId,
  RedrawVariant,
  SpriteEffects,
  SpriteId,
  SpriteMargins,
  SpriteProvenance,
  SpriteStatus,
  SpriteText,
  Transform,
  WorldBounds,
} from './canvas.js'
import type { ExpandRefusal } from '@/canvas/expandPlan'
import type { ToolId } from './tool.js'
import type { CommittedCommand } from './command.js'
import type { CaptionOutcome, JobOutcome } from './action.js'

// ---------------------------------------------------------------------------
// Journal events
// ---------------------------------------------------------------------------

/**
 * Events that complete a document transition and advance the committed
 * revision (see src/application/journal.ts). Selection, active-tool, and
 * pointer activity are session metadata instead — they never move the
 * revision.
 */
export type DocumentEventKind =
  | 'command-exec'
  | 'command-undo'
  | 'command-redo'
  | 'sprite-rename'
  | 'group-rename'
  | 'document-rename'
  | 'group-collapse'
  | 'viewport-pan-zoom'
  | 'document-adopted'
  | 'startup-restored'

/** Session-level events: journal metadata only, no revision advance. */
export type SessionEventKind = 'selection' | 'active-tool' | 'pointer-session'

/**
 * One journal record: monotonic `sequence` (1-based, resets on reload),
 * the committed document revision at/after the event, and a compact
 * human-readable `detail`. Document transitions that came from a command
 * carry the command's committed metadata.
 */
export interface JournalEvent {
  sequence: number
  kind: DocumentEventKind | SessionEventKind
  revision: number
  detail: string
  command?: CommittedCommand
}

// ---------------------------------------------------------------------------
// Action discovery + dispatch (the bridge's methods read these shapes)
// ---------------------------------------------------------------------------

/** One catalog row: the action type plus its one-sentence summary. */
export interface AgentActionSummary {
  type: string
  summary: string
}

/** One flattened schema-validation issue (path joined with dots). */
export interface AgentActionIssue {
  path: string
  message: string
}

/** A plain, JSON-safe JSON Schema document. */
type AgentJsonSchema = Record<string, unknown>

/** Successful `describeAction` result; `available` is present only when a candidate was validated. */
interface AgentActionDescriptionOk {
  ok: true
  type: string
  summary: string
  description: string
  jsonSchema: AgentJsonSchema
  /** Current availability of the validated candidate (registry predicate). */
  available?: boolean
  /** Why the candidate is unavailable, when the action gives a reason (with `available: false`). */
  unavailableReason?: string
}

/** Failed `describeAction` result — unknown type, schema-conversion failure, or a malformed candidate. */
interface AgentActionDescriptionError {
  ok: false
  type?: string
  error: string
  issues?: AgentActionIssue[]
}

export type AgentActionDescription = AgentActionDescriptionOk | AgentActionDescriptionError

/**
 * The structured outcome of one bridge dispatch: the shared action result
 * fields, the schema-validation issues on a rejected payload, and the
 * committed-document revision read after the promise settled. Generation
 * lifecycle actions additionally carry `job` (the effect's terminal
 * settlement: job/sprite ids, `completed | failed | cancelled | blocked`, detached
 * flag) and, for an attached auto-caption, the separate `caption` outcome
 * (`applied | skipped | failed` with optional name/reason) — both additive
 * optional keys, so the contract stays `apiVersion: 1`.
 */
export interface AgentDispatchResult {
  apiVersion: number
  status: 'applied' | 'no-op' | 'rejected'
  /** User-facing cause — present on `rejected`. */
  reason?: string
  affectedSpriteIds?: SpriteId[]
  affectedGroupIds?: GroupId[]
  /** Schema-validation issues (malformed payload rejections only). */
  issues?: AgentActionIssue[]
  /** The generation effect's terminal settlement (generation actions only). */
  job?: JobOutcome
  /** The attached auto-caption's separate outcome (attached completion only). */
  caption?: CaptionOutcome
  /** The committed-document revision at dispatch settle time. */
  revision: number
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/** Document-level settings (canvas frame + viewport pan/zoom), plain data. */
export interface AgentSnapshotSettings {
  panX: number
  panY: number
  zoom: number
  snapEnabled: boolean
  canvasWidth: number
  canvasHeight: number
}

/** One sprite's semantic description — metadata only, never raster bytes. */
export interface AgentSnapshotSprite {
  id: SpriteId
  name: string | null
  transform: Transform
  /** Native raster dimensions (content/mask/composite are always equal). */
  nativeWidth: number
  nativeHeight: number
  opacity: number
  /** Non-destructive effect values (neutral: exposure 0, contrast 1, saturation 1, hue 0, blur 0). */
  effects: SpriteEffects
  /** A text box's editable text record (sizes in raster pixels); null for every other sprite. */
  text: SpriteText | null
  /** The sprite's own flag; a hidden group hides it too (see the group's `visible`). */
  visible: boolean
  status: SpriteStatus
  provenance: SpriteProvenance | null
  /** Position in the sprite array — the z-order (array order is z-order). */
  zIndex: number
  /** The group the sprite belongs to, or null when loose. */
  groupId: GroupId | null
}

export interface AgentSnapshotGroup {
  id: GroupId
  name: string
  /** Members in z-order within the contiguous block. */
  spriteIds: SpriteId[]
  /** Group visibility; members' own flags are independent of it. */
  visible: boolean
  /** Sprites Panel collapse state of the group header. */
  collapsed: boolean
}

/** Live pointer-session summary (brush stroke or modifier gesture), or null. */
export interface AgentSnapshotPointer {
  kind: 'stroke' | 'gesture'
  /** Stroke sessions: which sprite/layer is being painted. */
  targetSpriteId?: SpriteId
  targetLayer?: 'content' | 'mask'
  /** Content strokes: `paint` | `erase`; mask strokes: `reveal` | `erase` (the UI's "hide"). */
  targetMode?: 'paint' | 'reveal' | 'erase'
  /** Gesture sessions: the adjusted property. */
  property?: 'size' | 'hardness' | 'opacity'
}

/** The active generation job's semantic projection, or null. */
export interface AgentSnapshotJob {
  jobId: JobId
  mode: GenerationJob['mode']
  targetSpriteId: SpriteId
  prompt: string
  /** The redraw variant of a redraw job; absent for text-to-image. */
  variant?: RedrawVariant
}

/** Magic Mask session summary — state and pointers, never rasters. */
export interface AgentSnapshotMagicMask {
  state: 'idle' | 'framing' | 'aiming' | 'refining' | 'removing'
  /** A live session (frame placed). */
  active: boolean
  frameSpriteId: SpriteId | null
  pointCount: number
  requestInFlight: boolean
  /** Which candidate selection size is live (0-based), and how many the answer offers. */
  candidateIndex: number
  candidateCount: number
}

export interface AgentSnapshotLiquify {
  state: 'idle' | 'framing' | 'editing' | 'applying'
  /** What the session works on: a sprite in place, a dragged rect, or nothing yet. */
  scope: 'sprite' | 'rect' | null
  /** The sprite whose node shows the live warp (the source, or the rect's frame). */
  targetSpriteId: SpriteId | null
  /** Strokes that show (the stroke undo boundary) and the recorded total. */
  strokeCount: number
  canRedoStroke: boolean
}

/**
 * The Generation Panel's Expand frame for its sprite (session state) and
 * the render it plans: the render size, the scale in render pixels per
 * sprite pixel, and the window of render pixels the frame covers, which
 * the result keeps. `plan` is null when the frame is refused (`refusal`).
 */
export interface AgentSnapshotExpandFrame {
  spriteId: SpriteId
  /** The extension past each side of the sprite's rect, in its own pixels; negative where the frame crops. */
  extension: SpriteMargins
  plan: {
    render: { width: number; height: number }
    scale: number
    window: { x: number; y: number; width: number; height: number }
  } | null
  refusal: ExpandRefusal | null
}

/** What Patch and Replace would work on for the one selected sprite (session state). */
export interface AgentSnapshotReplaceArea {
  /** The sprite whose pixels the area is in: the selected one, or the source of a result that runs again. */
  sourceSpriteId: SpriteId
  /** The area's box in the source's pixels. */
  box: { x: number; y: number; width: number; height: number }
  /** The selected share of the source's rect, 0–1. */
  coverage: number
  /** How the selected result was made, when it would run its own area again. */
  rerunOf: 'patch' | 'replace' | null
}

export interface AgentSnapshotHistory {
  undoableCount: number
  redoableCount: number
  /** The most recent undoable command's metadata, or null on an empty stack. */
  topUndoable: CommittedCommand | null
  /** The most recent redoable command's metadata, or null on an empty branch. */
  topRedoable: CommittedCommand | null
}

/**
 * The full on-demand snapshot the bridge returns. A fresh, detached
 * description of live state — never persisted, never scheduled, and free
 * of any raster payload by construction.
 */
/** The projects folder and the live document's file in it. */
export interface AgentSnapshotProjectsFolder {
  status: 'unsupported' | 'none' | 'needs-permission' | 'ready'
  /** The folder's name, or null when none is connected. */
  folderName: string | null
  /** The file the live document saves to, or null when it has none yet. */
  linkedFileName: string | null
  /** The document changed since it was last saved to that file. */
  unsaved: boolean
}

export interface AgentSnapshot {
  apiVersion: number
  /** Monotonic committed-document revision (resets on reload). */
  revision: number
  /** Monotonic journal event sequence (resets on reload). */
  eventSequence: number
  documentId: DocumentId
  documentName: string
  settings: AgentSnapshotSettings
  sprites: AgentSnapshotSprite[]
  groups: AgentSnapshotGroup[]
  selection: SpriteId[]
  activeTool: ToolId
  pointerSession: AgentSnapshotPointer | null
  /** Stage-container pixel size (0 before the stage first reported). */
  viewport: { width: number; height: number }
  activeJob: AgentSnapshotJob | null
  generationBusy: boolean
  /** The Generation Panel's mode, which a job-redraw without `variant` follows. */
  generationMode: 'generate' | RedrawVariant
  /** The session Expand frame and its render plan; null while the frame changes nothing. */
  expandFrame: AgentSnapshotExpandFrame | null
  /** The selected sprite's Replace area; null while nothing is selected to work on. */
  replaceArea: AgentSnapshotReplaceArea | null
  /** A Patch is computing. */
  patchBusy: boolean
  magicMask: AgentSnapshotMagicMask
  liquify: AgentSnapshotLiquify
  history: AgentSnapshotHistory
  projectsFolder: AgentSnapshotProjectsFolder
  /** The most recent journal events, oldest first (bounded ring). */
  recentEvents: JournalEvent[]
  /** Structural invariant violations found at snapshot time (empty = clean). */
  invariantViolations: string[]
}

// ---------------------------------------------------------------------------
// Capture — the only bridge contracts that carry raster-derived data
// (hash bytes, RGBA samples, optional PNG base64). The snapshot shapes
// above stay raster-free by construction.
// ---------------------------------------------------------------------------

/** One answered sample: the requested output-pixel coordinate and its RGBA bytes. */
export interface AgentCaptureSample {
  x: number
  y: number
  rgba: [number, number, number, number]
}

/** The four capture forms the bridge supports (versioned with `apiVersion`). */
export type AgentCaptureKind = 'stage' | 'document-fitted' | 'sprite' | 'region'

/**
 * A capture request. `stage` captures the registered Konva stage as
 * rendered (overlays included, DOM panels excluded); `document-fitted`
 * captures the scene through the export flattening; `sprite` captures one
 * sprite's composite at effective opacity and native dimensions;
 * `region` captures an explicit world rectangle through the flattened-clip
 * extraction. Samples are `{ x, y }` output-pixel coordinates inside the
 * captured surface; `includePng` adds the captured raster as a base64 PNG.
 */
export type AgentCaptureSpec =
  | { kind: 'stage'; samples?: { x: number; y: number }[]; includePng?: boolean }
  | { kind: 'document-fitted'; samples?: { x: number; y: number }[]; includePng?: boolean }
  | {
      kind: 'sprite'
      spriteId: SpriteId
      samples?: { x: number; y: number }[]
      includePng?: boolean
    }
  | {
      kind: 'region'
      rect: WorldBounds
      samples?: { x: number; y: number }[]
      includePng?: boolean
    }

/** Successful capture: raw-RGBA dimensions, metadata, samples, optional PNG. */
export interface AgentCaptureResult {
  ok: true
  apiVersion: number
  kind: AgentCaptureKind
  width: number
  height: number
  /** The committed-document revision stamped at synchronous render time. */
  revision: number
  /** The journal event sequence stamped at synchronous render time. */
  eventSequence: number
  /** SHA-256 (hex) over the capture's raw RGBA bytes, row-major from (0,0). */
  sha256: string
  samples: AgentCaptureSample[]
  /** The captured raster as a base64 PNG, present only when requested. */
  pngBase64?: string
}

/** Structured capture rejection: never thrown, never silent, never mutating. */
interface AgentCaptureRejection {
  ok: false
  apiVersion: number
  /** The requested kind when it was recognizable, null for a malformed spec. */
  kind: AgentCaptureKind | null
  error: string
  /** Schema-validation issues for malformed specs. */
  issues?: AgentActionIssue[]
}

/** The on-demand capture outcome the bridge resolves to — never a throw. */
export type AgentCaptureOutcome = AgentCaptureResult | AgentCaptureRejection

// ---------------------------------------------------------------------------
// Describe-capture — the quality-gated VLM description of one offscreen
// capture. Like the capture section, it carries raster-derived data (the
// raw-capture and white-composite VLM-input hashes); everything else is
// the backend's answer and model identity passed through untouched.
// ---------------------------------------------------------------------------

/** The three offscreen capture forms a VLM description supports — no `stage`. */
export type AgentDescribeCaptureKind = Exclude<AgentCaptureKind, 'stage'>

/**
 * Successful `describeCapture`: the backend's raw answer and model identity
 * passed through untouched (no confidence, no correctness verdict is added)
 * plus the capture metadata and both hashes — the raw capture's SHA-256
 * (identical to `capture()`'s own result for the same spec) and the SHA-256
 * over the white-composited VLM input, because the composite is a real
 * pixel change (captured rasters are transparent where nothing is drawn).
 */
export interface AgentDescribeCaptureResult {
  ok: true
  apiVersion: number
  kind: AgentDescribeCaptureKind
  /** The caller's question, echoed verbatim. */
  question: string
  /** The backend's raw answer text. */
  answer: string
  /** Backend model identity: the model id and its immutable revision. */
  model: string
  modelRevision: string
  width: number
  height: number
  /** The committed-document revision stamped at synchronous capture time. */
  revision: number
  /** The journal event sequence stamped at synchronous capture time. */
  eventSequence: number
  /** SHA-256 (hex) over the raw capture's RGBA bytes, row-major from (0,0). */
  sha256: string
  /** SHA-256 (hex) over the capture composited over opaque white (VLM input). */
  vlmInputSha256: string
}

/** Structured describe-capture rejection: never thrown, never silent, never mutating. */
interface AgentDescribeCaptureRejection {
  ok: false
  apiVersion: number
  /** The requested kind when recognizable, null for a malformed spec. */
  kind: AgentDescribeCaptureKind | null
  error: string
  /** Schema-validation issues for malformed specs. */
  issues?: AgentActionIssue[]
}

/** The on-demand describe-capture outcome the bridge resolves to — never a throw. */
export type AgentDescribeCaptureOutcome = AgentDescribeCaptureResult | AgentDescribeCaptureRejection
