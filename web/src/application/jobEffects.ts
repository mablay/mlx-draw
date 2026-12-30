// application/jobEffects.ts
//
// The one generation-effect runtime — every generation/redraw lifecycle
// runs through here. It owns the asynchronous work; commands own the
// document transitions:
//
//  - A submission pushes a **pure** submission command (document insertion
//    only, via the shared commit path) and then starts the effect exactly
//    once, outside `exec`. The command's exec/redo replays captured
//    document/selection state and never touches the transport, so a
//    settled redo cannot submit again.
//  - The effect runtime owns the preparation reservation (a redraw's
//    extract encode blocks re-entry before any sprite exists), the
//    resolved seed and preference write (once per actual submission
//    attempt, never on redo), the transport handle, the client job
//    identity, cancellation, preview/final handling, the terminal latch,
//    toasts, and the prompt/token metadata.
//  - Undo of an active submission removes the sprite, requests
//    cancellation, and consumes the command (`'nonRedoable'` — the whole
//    redo branch is discarded; see `UndoOutcome` in types/command.ts).
//    The active-job slot clears only at the job's terminal callback.
//  - Cancelling removes the unfinished sprite and its submission command
//    at once, like an undo that leaves no history; the slot is held until
//    the transport confirms.
//  - Attached failure keeps the latest frame as an idle, redoable result.
//    Detached late events (after a cancel, undo or pending delete) write
//    nothing, toast nothing, caption nothing, and never clear a newer
//    active job.
//  - Every submission returns a `GenerationSubmission`: refused attempts
//    report `submitted: false` (their toast already fired), successful
//    ones carry the job identity and a `settled` promise that resolves
//    only at the effect's terminal latch — plus, for an attached
//    completion, only after the auto-caption finished. The active-job
//    slot (`activeJob → null`) stays the UI terminal signal; settlement
//    is a superset that additionally includes caption completion. A
//    caller that stops waiting neither cancels the work nor fabricates
//    an outcome.
//
// The submission commands are constructed here too: their undo must reach
// the effect state to detach a live submission, and keeping factory +
// runtime in one module avoids a cycle. Registered reads and entries are
// exposed through `useJobEffects` (the `useJobsStore` facade delegates to
// it so graphics-harness consumers keep their terminal signal).

import { computed, ref } from 'vue'
import {
  buildPendingSprite,
  buildExpandPendingSprite,
  buildRedrawPendingSprite,
  buildReplacePendingSprite,
  buildSelectionBboxPendingSprite,
} from '@/canvas/sprite'
import { selectedContentBounds } from '@/canvas/bounds'
import { extractFlattenedClip, extractFlattenedClipInRect } from '@/canvas/render'
import {
  DEFAULT_PADDING_PERCENT,
  DEFAULT_REDRAW_BAND,
  DEFAULT_RETAIN_PERCENT,
  type CanvasSprite,
  type CanvasSpriteGroup,
  type GenerationJob,
  type GenerationParams,
  type JobId,
  type RasterSurface,
  type RedrawVariant,
  type SpriteId,
  type SpriteMargins,
} from '@/types/canvas'
import { createRasterSurface } from '@/canvas/raster'
import {
  NO_MARGINS,
  bandFitMargins,
  changeMaskSurface,
  isPlainBand,
  paddingPx,
  spriteChangeMask,
  stripSurface,
} from '@/canvas/changeMask'
import { BackendError } from '@/backend/base'
import { submitJob, type JobHandle, type SubmitJobArgs } from '@/backend/jobs'
import {
  MAX_RETAIN_PERCENT,
  MIN_RETAIN_PERCENT,
  clampEffort,
  redrawSchedule,
  schedule,
} from '@/backend/quality'
import { computeDims, withinAspectBound } from '@/backend/sizes'
import { useSetupCheck } from '@/composables/useSetupCheck'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useToastStore } from '@/composables/useToastStore'
import { useSfwNotice } from '@/composables/useSfwNotice'
import { useCommandStack } from '@/composables/useCommandStack'
import { documentWithout } from '@/composables/useReplaceArea'
import { useSessionState } from '@/composables/useSessionState'
import { captionSpriteName } from '@/composables/useSpriteName'
import {
  type AnyCommand,
  createCommandId,
  type SubmitRedrawCommand,
  type SubmitTextToImageCommand,
  type UndoOutcome,
} from '@/types/command'
import { commitPreparedCommand } from './commit'
import { jobActivityLabel, refineControlnet, type GenerationProgress } from './generationModes'
import {
  clearChangeWhereEmpty,
  replaceRefusalMessage,
  replaceShape,
  sceneBoundsInSource,
  type ReplaceShapeKind,
} from '@/canvas/replaceMask'
import { expandRefusalMessage, planExpand } from '@/canvas/expandPlan'
import { expandExtract, expandHoleRefusalMessage } from '@/canvas/expandMask'
import { randomUuid } from '@/lib/uuid'
import type { CaptionOutcome, JobOutcome } from '@/types/action'

// ---------------------------------------------------------------------------
// Settlement + submission contracts
// ---------------------------------------------------------------------------

/**
 * The effect-level settlement of one generation job: preparation already
 * succeeded when this exists; it resolves once at the terminal latch, and
 * for an attached completion only after the auto-caption finished. Job and
 * sprite ids come from the effect's own record — never from journal events.
 */
export interface GenerationSettlement {
  jobId: JobId
  spriteId: SpriteId
  terminal: JobOutcome['terminal']
  detached: boolean
  /** Attached completion only — the separate auto-caption outcome. */
  caption?: CaptionOutcome
  /** A `blocked` terminal only — the SFW message the job ended with. */
  message?: string
}

/**
 * What a submission entry returns: a refusal before any job exists (its
 * failure toast already fired), or the submitted job's identity plus the
 * promise that settles at the effect's terminal handling.
 */
export type GenerationSubmission =
  | { submitted: false; reason: string }
  | {
      submitted: true
      jobId: JobId
      spriteId: SpriteId
      /** Settles only after terminal handling (+ attached caption) completes. */
      settled: Promise<GenerationSettlement>
    }

/** Deferred settlement pair for one started effect. */
function deferredSettlement(): {
  settled: Promise<GenerationSettlement>
  resolve: (settlement: GenerationSettlement) => void
} {
  let resolve!: (settlement: GenerationSettlement) => void
  const settled = new Promise<GenerationSettlement>((r) => {
    resolve = r
  })
  return { settled, resolve }
}

// ---------------------------------------------------------------------------
// Module-singleton state (same pattern as useDocumentStore)
// ---------------------------------------------------------------------------

/** The active job's public read projection — the GenerationPanel indicator,
 * the Magic Mask frame gate, the adoption refusal, and the graphics
 * harness's terminal signal (`activeJob → null`) all read it. Set when the
 * submission command has been pushed; cleared only at the job's terminal
 * callback. */
const currentJob = ref<GenerationJob | null>(null)

/** True while a redraw's extract encode is in flight — no command or sprite
 * exists yet, but no second submission may start (re-entry and the adoption
 * guard read `generationBusy`). */
const preparing = ref(false)

/** A cancel was requested and the work it stops has not ended yet: the
 * running step still finishes, and no new submission may start until then. */
const cancelling = ref(false)

/** The active job's denoise steps so far; null until its first step is done. */
const progress = ref<GenerationProgress | null>(null)

/** Prompt text and per-encoder token counts from the last completed job's
 * `done` meta, for the GenerationPanel token-count line. */
const lastPrompt = ref<string | null>(null)
const lastTokenCounts = ref<{ clipL: number; clipB: number } | null>(null)

/** The pending sprite whose latest preview SFW mode blurred (its progress
 * indicator says so); null when the current preview is shown as rendered. */
const hiddenPreviewSpriteId = ref<SpriteId | null>(null)

/**
 * The live effect record: everything the callbacks need to guard writes,
 * plus the cancellation seam. Set synchronously by `startGenerationEffect`
 * right after the submission command is pushed; dropped at the terminal
 * latch.
 */
interface Effect {
  jobId: JobId
  spriteId: SpriteId
  mode: GenerationJob['mode']
  params: GenerationParams
  handle: JobHandle | null
  /** Set by cancel, undo or pending delete: late events must not write/toast/caption. */
  detached: boolean
  /** Terminal latch — exactly one terminal callback acts. */
  terminal: boolean
  /** Resolves the submission's settlement promise exactly once, at the latch. */
  settle: (settlement: GenerationSettlement) => void
  /** The settlement promise the submit entry handed its caller. */
  settled: Promise<GenerationSettlement>
}

let effect: Effect | null = null

const activeJob = computed(() => currentJob.value)
const generationBusy = computed(() => currentJob.value !== null || preparing.value)

/** Reserve the submission before its encode await: no second one may start
 * while there is no command or sprite yet to block through `currentJob`. */
function beginPreparation(): void {
  preparing.value = true
  cancelling.value = false
}

/**
 * After the encode await: whether the preparation was cancelled meanwhile.
 * Ends the reservation then, so the caller only returns the refusal.
 */
function preparationCancelled(variant: RedrawVariant): boolean {
  if (!cancelling.value) return false
  cancelling.value = false
  preparing.value = false
  useToastStore().push(`${jobActivityLabel(variant)} cancelled`, 'info')
  return true
}

const CANCELLED_SUBMISSION: GenerationSubmission = { submitted: false, reason: 'Cancelled' }

/** The slot clears only for the job that owns it — a stale terminal event
 * must never clear a newer job's slot. */
function clearSlotIfCurrent(jobId: JobId): void {
  if (currentJob.value?.id === jobId) currentJob.value = null
  hiddenPreviewSpriteId.value = null
  progress.value = null
  cancelling.value = false
}

/**
 * The live (not yet terminal) effect's settlement promise for one sprite,
 * or null. The submission's undo and the pending-delete exec detach the
 * effect but leave it live until its terminal callback, so the delete/undo
 * action handlers read the promise right after the command transition and
 * await the same settlement their submissions would have.
 */
export function settlementOfLiveEffect(spriteId: SpriteId): Promise<GenerationSettlement> | null {
  if (!effect || effect.spriteId !== spriteId || effect.terminal) return null
  return effect.settled
}

// ---------------------------------------------------------------------------
// Helpers moved from the former useJobsStore lifecycles
// ---------------------------------------------------------------------------

function newJobId(): GenerationJob['id'] {
  return randomUuid() as GenerationJob['id']
}

/** A rect of render pixels a job keeps from each of its frames. */
interface KeptWindow {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Draws a streamed frame into a surface at the pending sprite's declared
 * dims. Frames arrive 1:1 at exactly those dims (/64-aligned size contract);
 * the scaled draw stays as a safety net for any mismatched frame. With a
 * kept window, only that rect of the frame (in render pixels) is drawn, into
 * a surface of the window's size.
 */
function frameToSurface(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  kept?: KeptWindow,
): RasterSurface {
  if (!kept) {
    const surface = createRasterSurface(width, height)
    surface.ctx.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    surface.markDirty()
    return surface
  }
  const surface = createRasterSurface(kept.width, kept.height)
  const kx = bitmap.width / width
  const ky = bitmap.height / height
  surface.ctx.drawImage(
    bitmap,
    kept.x * kx,
    kept.y * ky,
    kept.width * kx,
    kept.height * ky,
    0,
    0,
    kept.width,
    kept.height,
  )
  bitmap.close()
  surface.markDirty()
  return surface
}

/**
 * Typed-error → toast copy, in one place (the single failure-formatting
 * point for generation jobs). Backend errors carry a stable code and a
 * user-readable message, so only the transport-level codes the backend
 * itself cannot describe get dedicated copy.
 */
function formatJobFailure(err: unknown): string {
  if (err instanceof BackendError) {
    switch (err.code) {
      case 'network':
        return 'Backend unreachable'
      case 'stream_closed':
        return 'Job stream closed before completion'
      case 'job_active':
        return 'A generation is already running on the backend'
      default:
        return err.message
    }
  }
  return 'Generation failed'
}

/**
 * Redraw's Retain % (clamped, default when absent) and the schedule it
 * resolves to with the requested effort (undefined = auto).
 * @doc docs/backend/generation.md#redraw-start-point-and-effort
 */
function resolveRedrawSchedule(params: GenerationParams): {
  retainPercent: number
} & ReturnType<typeof redrawSchedule> {
  const retainPercent = Math.min(
    MAX_RETAIN_PERCENT,
    Math.max(MIN_RETAIN_PERCENT, Math.round(params.retainPercent ?? DEFAULT_RETAIN_PERCENT)),
  )
  return { retainPercent, ...redrawSchedule(retainPercent, params.effort) }
}

/**
 * Concrete uint32 seed for one submit attempt: fixed → the value mod 2³²;
 * random → a fresh crypto uint32; increment → the previous resolved seed + 1
 * mod 2³². Every submit resolves (cancelled and failed runs included), and
 * the resolved seed is written back into the persisted params
 * (`lastGenerationParams`) so the next increment attempt continues the
 * series and the form shows what ran. Called once per actual submission
 * attempt inside the submit entries — never on redo.
 */
function resolveSeed(params: GenerationParams): number {
  if (params.seedMode === 'random') return crypto.getRandomValues(new Uint32Array(1))[0]!
  const base = Math.max(0, Math.floor(params.seed))
  if (params.seedMode === 'increment') return (base + 1) % 2 ** 32
  return base % 2 ** 32
}

/**
 * The single group every id in `ids` belongs to — null when the ids are
 * ungrouped or split across groups (the multi-source Descendants rule: a
 * selection-bbox redraw joins its sources' block only when they all share
 * one). Re-read at exec time, not cached at submit, so the placement
 * follows the document state that is actually current when the command
 * runs.
 */
function sharedGroupOf(ids: readonly SpriteId[]): CanvasSpriteGroup | null {
  const doc = useDocumentStore()
  let shared: CanvasSpriteGroup | null = null
  for (const id of ids) {
    const group = doc.findGroupOf(id)
    if (!group) return null
    if (!shared) shared = group
    else if (shared.id !== group.id) return null
  }
  return shared
}

/** The extract's PNG encode; null on failure — preparation aborts cleanly. */
async function encodePng(canvas: HTMLCanvasElement): Promise<Blob | null> {
  try {
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Effect coordination — the seam the submission commands' undo and the
// pending-delete execs use
// ---------------------------------------------------------------------------

/** From here on the effect's events write nothing; its transport is asked to stop. */
function detachAndCancel(live: Effect): void {
  live.detached = true
  cancelling.value = true
  live.handle?.cancel()
}

/**
 * Detach one pending sprite from its live submission effect: the sprite is
 * leaving the document (submission undo, or a pending delete) while its job
 * may still be running. Requests transport cancellation and marks the
 * effect detached, so its terminal events cannot write, toast, caption, or
 * clear a newer active job. Returns the submission command's undo outcome:
 * an effect that was still live at detach time makes that undo irreversible
 * (`'nonRedoable'`) — redo must never re-run a submission.
 */
export function detachGenerationEffect(spriteId: SpriteId): UndoOutcome | void {
  if (!effect || effect.spriteId !== spriteId || effect.terminal) return
  detachAndCancel(effect)
  return 'nonRedoable'
}

/** The live submission command of `spriteId`, while it is on the undo stack. */
function submissionCommandOf(spriteId: SpriteId): AnyCommand | undefined {
  return useCommandStack().stack.value.undoable.find(
    (c) => c.kind === 'submitRedraw' && c.sprite.id === spriteId,
  )
}

/**
 * Show the earlier results a repeated Replace hid when it brings no result
 * of its own: its command's undo does not run then.
 */
function showHiddenBy(command: AnyCommand | undefined): void {
  if (command?.kind !== 'submitRedraw') return
  for (const id of command.hiddenSpriteIds) useDocumentStore().setVisible(id, true)
}

/**
 * Remove the pending sprite of a cancelled or `blocked` submission, together
 * with its submission command — there is no result to redo. Selection
 * returns to the sources when the sprite was selected, like an undo.
 */
function retractSubmission(spriteId: SpriteId): void {
  const undoable = useCommandStack().stack.value.undoable
  const index = undoable.findIndex(
    (c) =>
      (c.kind === 'submitTextToImage' || c.kind === 'submitRedraw') && c.sprite.id === spriteId,
  )
  const command = index >= 0 ? undoable[index] : undefined
  if (index >= 0) undoable.splice(index, 1)
  showHiddenBy(command)
  const session = useSessionState()
  const wasSelected = session.selectedSpriteIds.value.has(spriteId)
  useDocumentStore().removeSprite(spriteId)
  if (wasSelected) {
    const policy = command?.selectionOnUndo
    if (policy && 'replace' in policy) {
      // A source may have been deleted while the job ran.
      const present = new Set(useDocumentStore().sprites.value.map((o) => o.id))
      session.replaceSelection([...policy.replace].filter((id) => present.has(id)))
    } else
      session.replaceSelection([...session.selectedSpriteIds.value].filter((id) => id !== spriteId))
  }
}

// ---------------------------------------------------------------------------
// Submission commands — pure document transitions
// ---------------------------------------------------------------------------

/**
 * Text-to-image submission command. `exec` appends the pending sprite at
 * the top of the stack (initial exec and redo replay the same insertion);
 * `undo` removes the sprite and detaches a live effect — while the
 * submission is still live that undo is `'nonRedoable'`, otherwise the
 * settled undo is redoable and redo restores the idle sprite without any
 * transport call. Selection is applied by the stack from the declared
 * policies (creation selects the result; undo restores the source).
 */
function createSubmitTextToImageCommand(
  sprite: CanvasSprite,
  params: GenerationParams,
  sourceId: SpriteId,
): SubmitTextToImageCommand {
  return {
    id: createCommandId(),
    kind: 'submitTextToImage',
    createdSpriteIds: [sprite.id],
    deletedSpriteIds: [],
    modifiedSpriteIds: [],
    sprite,
    params,
    selectionOnExec: { replace: [sprite.id] },
    selectionOnUndo: { replace: [sourceId] },
    exec() {
      useDocumentStore().addSprite(sprite)
    },
    undo() {
      useDocumentStore().removeSprite(sprite.id)
      return detachGenerationEffect(sprite.id)
    },
  }
}

/**
 * Redraw submission command (single-source and selection-bbox share the
 * kind; `sourceIds` discriminates the placement rule and doubles as the
 * undo selection policy). `exec` re-reads the live document for placement —
 * the descendant rule: directly above the single source, or above the
 * shared block's topmost member, else top of the stack — and joins the
 * source's group block through `insertSpriteAbove` (contiguity invariant).
 * `undo` mirrors the text-to-image command. A Replace that runs an area
 * again passes the selected earlier result as its one source and the earlier
 * results it takes the place of as `hiddenSpriteIds`.
 */
function createSubmitRedrawCommand(
  sprite: CanvasSprite,
  params: GenerationParams,
  sourceIds: SpriteId[],
  hiddenSpriteIds: SpriteId[] = [],
): SubmitRedrawCommand {
  return {
    id: createCommandId(),
    kind: 'submitRedraw',
    createdSpriteIds: [sprite.id],
    deletedSpriteIds: [],
    modifiedSpriteIds: [...hiddenSpriteIds],
    sprite,
    params,
    sourceIds,
    hiddenSpriteIds,
    selectionOnExec: { replace: [sprite.id] },
    selectionOnUndo: { replace: sourceIds },
    exec() {
      const doc = useDocumentStore()
      for (const id of hiddenSpriteIds) doc.setVisible(id, false)
      const exists = (id: SpriteId): boolean => doc.sprites.value.some((o) => o.id === id)
      if (sourceIds.length === 1) {
        const parentId = sourceIds[0]!
        if (exists(parentId)) {
          doc.insertSpriteAbove(parentId, sprite)
          return
        }
      } else {
        const group = sharedGroupOf(sourceIds)
        if (group) {
          const topMember = [...group.spriteIds].reverse().find(exists)
          if (topMember) {
            doc.insertSpriteAbove(topMember, sprite)
            return
          }
        }
      }
      doc.addSprite(sprite)
    },
    undo() {
      const doc = useDocumentStore()
      doc.removeSprite(sprite.id)
      for (const id of hiddenSpriteIds) doc.setVisible(id, true)
      return detachGenerationEffect(sprite.id)
    },
  }
}

// ---------------------------------------------------------------------------
// Effect start + callbacks
// ---------------------------------------------------------------------------

interface EffectStart {
  jobId: GenerationJob['id']
  spriteId: SpriteId
  mode: GenerationJob['mode']
  params: GenerationParams
  args: SubmitJobArgs
  dims: { width: number; height: number }
  /**
   * The rect of render pixels the result keeps (Expand); every preview and
   * the final frame are cut to it before they are written. Absent: the
   * whole frame.
   */
  keptWindow?: KeptWindow
  /** The redraw that runs (names its notices); null for text-to-image. */
  variant: RedrawVariant | null
}

/**
 * Start the transport for one just-pushed submission command — exactly
 * once, synchronously after the command's initial exec. Registers the
 * effect record and the active-job slot, wires the guarded callbacks, and
 * hands the payload to the job transport. Nothing here runs again on
 * undo/redo. `resolve` completes the submission's settlement promise at
 * the terminal latch (after the caption for an attached completion).
 */
function startGenerationEffect(
  start: EffectStart,
  settlement: {
    settled: Promise<GenerationSettlement>
    resolve: (s: GenerationSettlement) => void
  },
): void {
  const record: Effect = {
    jobId: start.jobId,
    spriteId: start.spriteId,
    mode: start.mode,
    params: start.params,
    handle: null,
    detached: false,
    terminal: false,
    settle: settlement.resolve,
    settled: settlement.settled,
  }
  effect = record
  progress.value = null
  cancelling.value = false
  currentJob.value = {
    id: start.jobId,
    mode: start.mode,
    targetSpriteId: start.spriteId,
    params: start.params,
    ...(start.variant !== null ? { variant: start.variant } : {}),
  }

  const doc = useDocumentStore()
  const toast = useToastStore()
  const setupCheck = useSetupCheck()
  const { spriteId, dims, keptWindow } = start
  const activity = jobActivityLabel(start.variant)
  const completeLabel = `${activity} complete`
  const cancelledLabel = `${activity} cancelled`

  record.handle = submitJob(start.args, {
    onPreviewFrame(bitmap, hidden) {
      // Attached and still pending → preview write through the content
      // funnel; anything else (terminal or detached) ignores the frame and
      // closes its bitmap.
      if (record.terminal || record.detached) {
        bitmap.close()
        return
      }
      hiddenPreviewSpriteId.value = hidden ? spriteId : null
      doc.setSpriteContent(spriteId, frameToSurface(bitmap, dims.width, dims.height, keptWindow))
    },
    onProgress(step, total) {
      if (record.terminal || record.detached) return
      progress.value = { step, total }
    },
    onComplete(bitmap, meta) {
      // Terminal latch: a stale/duplicate terminal event (late final frame
      // after an error, a second done) acts exactly once.
      if (record.terminal) {
        bitmap.close()
        return
      }
      record.terminal = true
      effect = null
      if (record.detached) {
        // Detached: no write, no toast, no caption — only the slot clear,
        // then the settlement resolves without a caption outcome.
        bitmap.close()
        clearSlotIfCurrent(record.jobId)
        record.settle({
          jobId: record.jobId,
          spriteId: record.spriteId,
          terminal: 'completed',
          detached: true,
        })
        return
      }
      lastPrompt.value = start.params.prompt
      lastTokenCounts.value = {
        clipL: meta.token_counts.prompt.clip_l,
        clipB: meta.token_counts.prompt.clip_bigg,
      }
      doc.setSpriteContent(spriteId, frameToSurface(bitmap, dims.width, dims.height, keptWindow))
      doc.setStatusIdle(spriteId)
      clearSlotIfCurrent(record.jobId)
      toast.push(completeLabel, 'info')
      // Attached auto-caption of the fresh result. Only fills a null name
      // and re-guards after its await (the sprite may have been undone or
      // deleted while the caption request is in flight); safe because
      // setSpriteContent already recomposited synchronously above. The
      // settlement resolves only once the caption outcome exists — a
      // caption failure never turns the completed job into a failure.
      void captionSpriteName(spriteId)
        .then((caption) => {
          record.settle({
            jobId: record.jobId,
            spriteId: record.spriteId,
            terminal: 'completed',
            detached: false,
            caption,
          })
        })
        .catch(() => {
          // captionSpriteName resolves expected failures to outcomes; this
          // is an unexpected defect — settle without a caption rather than
          // leaving the submission promise dangling.
          record.settle({
            jobId: record.jobId,
            spriteId: record.spriteId,
            terminal: 'completed',
            detached: false,
          })
        })
    },
    onCancelled() {
      if (record.terminal) return
      record.terminal = true
      effect = null
      clearSlotIfCurrent(record.jobId)
      record.settle({
        jobId: record.jobId,
        spriteId: record.spriteId,
        terminal: 'cancelled',
        detached: record.detached,
      })
      if (record.detached) return
      // Cancelled from elsewhere (another client of the same job): the same
      // result as cancelling here.
      retractSubmission(spriteId)
      toast.push(cancelledLabel, 'info')
    },
    onBlocked(message) {
      if (record.terminal) return
      record.terminal = true
      effect = null
      clearSlotIfCurrent(record.jobId)
      record.settle({
        jobId: record.jobId,
        spriteId: record.spriteId,
        terminal: 'blocked',
        detached: record.detached,
        message,
      })
      if (record.detached) return
      // Nothing is delivered: the pending sprite leaves the document and a
      // prominent notice (not a toast) states why.
      retractSubmission(spriteId)
      useSfwNotice().show(message)
    },
    onFailed(err) {
      if (record.terminal) return
      record.terminal = true
      effect = null
      clearSlotIfCurrent(record.jobId)
      record.settle({
        jobId: record.jobId,
        spriteId: record.spriteId,
        terminal: 'failed',
        detached: record.detached,
      })
      if (record.detached) return
      // Attached failure keeps the latest frame idle; the error toast
      // carries the message and a re-check keeps the burger marker current.
      doc.setStatusIdle(spriteId)
      showHiddenBy(submissionCommandOf(spriteId))
      toast.push(formatJobFailure(err), 'error')
      void setupCheck.recheck()
    },
  })
}

// ---------------------------------------------------------------------------
// Submissions — reserve, prepare, push the pure command, then start the
// effect once
// ---------------------------------------------------------------------------

/** Re-entry guard: one submission at a time, including a redraw's encode
 * window (no sprite yet, but the preparation is reserved). */
function refuseBusy(): boolean {
  if (!generationBusy.value) return false
  useToastStore().push('A generation is already running', 'error')
  return true
}

function toastSourceMissing(): void {
  useToastStore().push('Source sprite not found', 'error')
}

function submitGenerate(targetSpriteId: SpriteId, params: GenerationParams): GenerationSubmission {
  if (refuseBusy()) return { submitted: false, reason: 'A generation is already running' }
  const doc = useDocumentStore()
  const source = doc.sprites.value.find((o) => o.id === targetSpriteId)
  if (!source) {
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }
  // Submit-time dims come from the size contract, computed from the
  // source's aspect — not the source sprite's raw raster size.
  const dims = computeDims(source.content.width, source.content.height)
  if (!withinAspectBound(source.content.width, source.content.height)) {
    useToastStore().push(
      'Source aspect ratio outside 2:1-1:2 can yield poor generation quality',
      'info',
    )
  }

  // No await before the push: reservation, seed, and sprite build are
  // synchronous, so the command and the effect start in one tick.
  const seed = resolveSeed(params)
  useUiPrefs().lastGenerationParams.value = { ...params, seed }

  const jobId = newJobId()
  const sprite = buildPendingSprite(source, dims, jobId)
  const settlement = deferredSettlement()
  commitPreparedCommand(createSubmitTextToImageCommand(sprite, params, source.id))
  startGenerationEffect(
    {
      jobId,
      spriteId: sprite.id,
      mode: 'text-to-image',
      params,
      args: {
        mode: 'generate',
        model: params.model,
        prompt: params.prompt,
        seed,
        // Effort left blank (auto) runs the whole fixed schedule.
        schedule: { ...schedule, steps: clampEffort(params.effort) ?? schedule.steps },
        width: dims.width,
        height: dims.height,
        sfw: useUiPrefs().sfwMode.value,
      },
      dims,
      variant: null,
    },
    settlement,
  )
  return { submitted: true, jobId, spriteId: sprite.id, settled: settlement.settled }
}

/**
 * Single-sprite Refine. With `extend`, the redraw works on the source's rect
 * grown by the margins its band needs (`bandFitMargins`;
 * @doc docs/frontend/redraw-change-mask.md#extend-to-fit-band): the extract,
 * the change mask and the result sprite cover the larger rect, while the
 * source itself is never touched.
 */
async function submitRedraw(
  sourceSpriteId: SpriteId,
  params: GenerationParams,
  options: { extend?: boolean } = {},
): Promise<GenerationSubmission> {
  if (refuseBusy()) return { submitted: false, reason: 'A generation is already running' }
  const doc = useDocumentStore()
  const source = doc.sprites.value.find((o) => o.id === sourceSpriteId)
  if (!source) {
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  const paddingPercent = params.paddingPercent ?? DEFAULT_PADDING_PERCENT
  const band = { ...DEFAULT_REDRAW_BAND, ...params.band }
  const margins =
    (options.extend ? bandFitMargins(source, band, paddingPercent) : null) ?? NO_MARGINS

  // Flattened composite clipped to the source's local rect (grown by the
  // margins), sized through the size contract (~1MP, /64-aligned) via
  // extractFlattenedClip.
  const extract = extractFlattenedClip(doc.document.value, sourceSpriteId, margins)
  const { width, height } = extract
  if (!withinAspectBound(width, height)) {
    useToastStore().push(
      'Source aspect ratio outside 2:1-1:2 can yield poor generation quality',
      'info',
    )
  }

  // The change mask at the extract's size, from the source's mask as it is
  // now (@doc docs/frontend/redraw-change-mask.md). A full-rect source with
  // its interior included needs no upload: the backend's default mask is
  // exactly the padding.
  const changeMask = spriteChangeMask(source, width, height, band, paddingPercent, margins)
  if (changeMask.max <= 0) {
    useToastStore().push('Change mask is empty: nothing may change', 'error')
    return { submitted: false, reason: 'Change mask is empty' }
  }
  const uploadMask = !(changeMask.fullRect && !band.protect)

  beginPreparation()
  const [baseImage, maskImage] = await Promise.all([
    encodePng(extract.canvas),
    uploadMask ? encodePng(changeMaskSurface(changeMask).canvas) : Promise.resolve(null),
  ])
  if (preparationCancelled('refine')) return CANCELLED_SUBMISSION
  if (!baseImage || (uploadMask && !maskImage)) {
    preparing.value = false
    useToastStore().push('Failed to encode the redraw extract', 'error')
    return { submitted: false, reason: 'Failed to encode the redraw extract' }
  }
  // Revalidate after the await — the source may have been deleted (or the
  // user may have hit undo) while encoding. Abort cleanly: no command, no
  // POST.
  if (!doc.sprites.value.some((o) => o.id === sourceSpriteId)) {
    preparing.value = false
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  const { retainPercent, ...redraw } = resolveRedrawSchedule(params)
  const seed = resolveSeed(params)
  useUiPrefs().lastGenerationParams.value = { ...params, seed }

  const jobId = newJobId()
  const sprite = buildRedrawPendingSprite(
    source,
    jobId,
    extract,
    {
      mode: 'redraw',
      prompt: params.prompt,
      model: params.model,
      seed,
      seedMode: params.seedMode,
      parentSpriteId: source.id,
      padding: paddingPercent,
      retainPercent,
      effort: redraw.effort,
      band,
      variant: 'refine',
    },
    isPlainBand(band) ? undefined : changeMask,
    margins,
  )
  // The reservation ends with the push — the active-job slot takes over.
  preparing.value = false
  const settlement = deferredSettlement()
  commitPreparedCommand(createSubmitRedrawCommand(sprite, params, [sourceSpriteId]))
  startGenerationEffect(
    {
      jobId,
      spriteId: sprite.id,
      mode: 'redraw',
      params,
      args: {
        mode: 'redraw',
        model: params.model,
        prompt: params.prompt,
        seed,
        schedule: redraw.schedule,
        extract: baseImage,
        // The uploaded change mask carries the padding; without one,
        // paddingPercent maps 1:1 onto the feathered-edge width (pct of
        // min(W, H) of the extract dims).
        ...(maskImage
          ? { mask: maskImage }
          : { feather: paddingPx(paddingPercent, width, height) }),
        startSigma: redraw.startSigma,
        autoColor: params.autoColor ?? false,
        controlnet: refineControlnet(params),
        sfw: useUiPrefs().sfwMode.value,
      },
      dims: { width, height },
      variant: 'refine',
    },
    settlement,
  )
  return { submitted: true, jobId, spriteId: sprite.id, settled: settlement.settled }
}

/** What a Replace works on besides its source (@doc docs/frontend/replace-area.md#running-again). */
interface ReplaceSubmitOptions {
  /** The area to draw anew, in the source's pixels; its alpha mask when omitted. */
  area?: RasterSurface
  /** The selected earlier result a repeated run goes above. */
  above?: SpriteId
  /** Visible earlier results of the area: left out of the context and hidden. */
  hide?: SpriteId[]
}

/**
 * Single-sprite Replace or Blend (@doc docs/backend/replace.md): the
 * selection (Replace's area, Blend's alpha mask) decides what is drawn anew
 * (`kind`), over a crop around it in the sprite's own frame. The extract is the flattened scene over the
 * crop, the change mask is built completely here and always uploaded, and
 * the job runs the backend's fixed replace recipe on the full schedule.
 * The result covers the crop, directly above the source, which is never
 * touched; undo, cancellation, failure and settlement are Refine's.
 */
async function submitReplace(
  sourceSpriteId: SpriteId,
  params: GenerationParams,
  kind: ReplaceShapeKind,
  options: ReplaceSubmitOptions = {},
): Promise<GenerationSubmission> {
  if (refuseBusy()) return { submitted: false, reason: 'A generation is already running' }
  const doc = useDocumentStore()
  const source = doc.sprites.value.find((o) => o.id === sourceSpriteId)
  if (!source) {
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  const hide = options.hide ?? []
  const above = options.above ?? sourceSpriteId
  const scene = documentWithout(doc.document.value, hide)
  const built = replaceShape(source, kind, sceneBoundsInSource(scene, source), options.area)
  if (!built.ok) {
    const reason = replaceRefusalMessage(built.reason)
    useToastStore().push(reason, 'error')
    return { submitted: false, reason }
  }
  const { crop } = built.shape

  // The extract and the crop's render size both come from the size
  // contract on the crop's size in the source's pixels, so they agree by
  // construction; a disagreement would misplace the mask, so it refuses.
  const extract = extractFlattenedClip(scene, sourceSpriteId, crop.margins)
  const { width, height } = extract
  if (width !== built.shape.mask.width || height !== built.shape.mask.height) {
    const reason = 'The crop and its change mask disagree in size'
    useToastStore().push(reason, 'error')
    return { submitted: false, reason }
  }
  // Nothing is drawn past the existing picture.
  const mask = clearChangeWhereEmpty(built.shape.mask, extract)

  beginPreparation()
  const strip = stripSurface(mask)
  const [baseImage, maskImage, stripImage] = await Promise.all([
    encodePng(extract.canvas),
    encodePng(changeMaskSurface(mask).canvas),
    strip ? encodePng(strip.canvas) : Promise.resolve(null),
  ])
  if (preparationCancelled(kind)) return CANCELLED_SUBMISSION
  if (!baseImage || !maskImage || (strip && !stripImage)) {
    preparing.value = false
    useToastStore().push('Failed to encode the redraw extract', 'error')
    return { submitted: false, reason: 'Failed to encode the redraw extract' }
  }
  // Revalidate after the await, as for Refine.
  if (!doc.sprites.value.some((o) => o.id === sourceSpriteId)) {
    preparing.value = false
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  // Replace starts from pure noise: blank effort runs the whole schedule.
  const steps = clampEffort(params.effort) ?? schedule.steps
  const seed = resolveSeed(params)
  useUiPrefs().lastGenerationParams.value = { ...params, seed }

  const jobId = newJobId()
  const sprite = buildReplacePendingSprite(
    source,
    jobId,
    extract,
    {
      mode: 'redraw',
      variant: kind,
      prompt: params.prompt,
      model: params.model,
      seed,
      seedMode: params.seedMode,
      parentSpriteId: source.id,
      effort: steps,
    },
    mask,
    crop.margins,
    kind,
  )
  preparing.value = false
  const settlement = deferredSettlement()
  const target = doc.sprites.value.some((o) => o.id === above) ? above : sourceSpriteId
  commitPreparedCommand(createSubmitRedrawCommand(sprite, params, [target], hide))
  startGenerationEffect(
    {
      jobId,
      spriteId: sprite.id,
      mode: 'redraw',
      params,
      args: {
        mode: 'replace',
        model: params.model,
        prompt: params.prompt,
        seed,
        schedule: { ...schedule, steps },
        extract: baseImage,
        mask: maskImage,
        ...(stripImage ? { strip: stripImage } : {}),
        sfw: useUiPrefs().sfwMode.value,
      },
      dims: { width, height },
      variant: kind,
    },
    settlement,
  )
  return { submitted: true, jobId, spriteId: sprite.id, settled: settlement.settled }
}

/**
 * Single-sprite Expand (@doc docs/frontend/expand.md, @doc docs/backend/replace.md#request): the sprite's
 * rect plus `extension` (sprite pixels per side) is the target frame. The
 * render planner sizes the render around it, the extract is the flattened
 * scene over the render rect at exactly that size, composited over its fill
 * so nothing transparent is sent, and the change mask is the hole the
 * picture leaves. The job runs the backend's fixed replace recipe on the
 * full schedule. Every frame is cut to the window the frame touches; the
 * result covers it, directly above the source, which is never touched.
 * Undo, cancellation, failure, SFW screening and settlement are Replace's.
 */
async function submitExpand(
  sourceSpriteId: SpriteId,
  params: GenerationParams,
  extension: Partial<SpriteMargins>,
): Promise<GenerationSubmission> {
  if (refuseBusy()) return { submitted: false, reason: 'A generation is already running' }
  const doc = useDocumentStore()
  const source = doc.sprites.value.find((o) => o.id === sourceSpriteId)
  if (!source) {
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  const planned = planExpand(source.content.width, source.content.height, extension)
  if (!planned.ok) {
    const reason = expandRefusalMessage(planned.reason)
    useToastStore().push(reason, 'error')
    return { submitted: false, reason }
  }
  const { plan } = planned
  // Built at render size: the reduced build behind availability can see a
  // hole one mask pixel wider than this one, so an empty hole refuses here.
  const built = expandExtract(doc.document.value, sourceSpriteId, plan)
  if (!built.ok) {
    const reason = expandHoleRefusalMessage(built.reason)
    useToastStore().push(reason, 'error')
    return { submitted: false, reason }
  }
  const { flattened, filled, mask } = built.extract

  beginPreparation()
  const strip = stripSurface(mask)
  const [baseImage, maskImage, stripImage] = await Promise.all([
    encodePng(filled.canvas),
    encodePng(changeMaskSurface(mask).canvas),
    strip ? encodePng(strip.canvas) : Promise.resolve(null),
  ])
  if (preparationCancelled('expand')) return CANCELLED_SUBMISSION
  if (!baseImage || !maskImage || (strip && !stripImage)) {
    preparing.value = false
    useToastStore().push('Failed to encode the redraw extract', 'error')
    return { submitted: false, reason: 'Failed to encode the redraw extract' }
  }
  // Revalidate after the await, as for Refine.
  if (!doc.sprites.value.some((o) => o.id === sourceSpriteId)) {
    preparing.value = false
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  // Expand starts from pure noise in the hole: blank effort runs the whole
  // schedule.
  const steps = clampEffort(params.effort) ?? schedule.steps
  const seed = resolveSeed(params)
  useUiPrefs().lastGenerationParams.value = { ...params, seed }

  const jobId = newJobId()
  const sprite = buildExpandPendingSprite(
    source,
    jobId,
    filled,
    flattened,
    {
      mode: 'redraw',
      variant: 'expand',
      expand: { ...plan.extension },
      prompt: params.prompt,
      model: params.model,
      seed,
      seedMode: params.seedMode,
      parentSpriteId: source.id,
      effort: steps,
    },
    mask,
    plan,
  )
  preparing.value = false
  const settlement = deferredSettlement()
  commitPreparedCommand(createSubmitRedrawCommand(sprite, params, [sourceSpriteId]))
  startGenerationEffect(
    {
      jobId,
      spriteId: sprite.id,
      mode: 'redraw',
      params,
      args: {
        mode: 'replace',
        model: params.model,
        prompt: params.prompt,
        seed,
        schedule: { ...schedule, steps },
        extract: baseImage,
        mask: maskImage,
        ...(stripImage ? { strip: stripImage } : {}),
        sfw: useUiPrefs().sfwMode.value,
      },
      dims: { ...plan.render },
      keptWindow: { ...plan.window },
      variant: 'expand',
    },
    settlement,
  )
  return { submitted: true, jobId, spriteId: sprite.id, settled: settlement.settled }
}

/**
 * Multi-selection (selection-bbox) redraw: acts as if a fresh empty sprite
 * were placed over the selection's combined world bbox and redrawn at its
 * own ~1MP native resolution. The extract is the visible, non-pending
 * composite inside the bbox (`extractFlattenedClipInRect`); the pending
 * sprite covers the whole bbox with an all-white mask, and provenance
 * records `parentSpriteId: null` (multi-parent lineage is not modeled).
 * Independent of groups except for placement: when every selected sprite
 * shares one group the result joins that block above its topmost member,
 * else it lands on top of the stack ungrouped. Undo restores the full
 * source selection (declared policy).
 */
async function submitSelectionBboxRedraw(
  spriteIds: SpriteId[],
  params: GenerationParams,
): Promise<GenerationSubmission> {
  if (refuseBusy()) return { submitted: false, reason: 'A generation is already running' }
  const doc = useDocumentStore()
  const sourceIds = [...spriteIds]
  const rect = selectedContentBounds(doc.document.value, new Set(sourceIds))
  if (!rect) {
    useToastStore().push('Nothing visible in the selection to redraw', 'error')
    return { submitted: false, reason: 'Nothing visible in the selection to redraw' }
  }

  // Flattened composite clipped to the selection's bbox, sized through
  // the size contract (~1MP, /64-aligned) via extractFlattenedClipInRect.
  const extract = extractFlattenedClipInRect(doc.document.value, rect)
  const { width, height } = extract
  if (!withinAspectBound(width, height)) {
    useToastStore().push(
      'Selection aspect ratio outside 2:1-1:2 can yield poor generation quality',
      'info',
    )
  }

  beginPreparation()
  const baseImage = await encodePng(extract.canvas)
  if (preparationCancelled('refine')) return CANCELLED_SUBMISSION
  if (!baseImage) {
    preparing.value = false
    useToastStore().push('Failed to encode the redraw extract', 'error')
    return { submitted: false, reason: 'Failed to encode the redraw extract' }
  }
  if (sourceIds.some((id) => !doc.sprites.value.some((o) => o.id === id))) {
    preparing.value = false
    toastSourceMissing()
    return { submitted: false, reason: 'Source sprite not found' }
  }

  const paddingPercent = params.paddingPercent ?? DEFAULT_PADDING_PERCENT
  const { retainPercent, ...redraw } = resolveRedrawSchedule(params)
  const seed = resolveSeed(params)
  useUiPrefs().lastGenerationParams.value = { ...params, seed }

  const jobId = newJobId()
  const sprite = buildSelectionBboxPendingSprite(rect, extract, jobId, {
    mode: 'redraw',
    prompt: params.prompt,
    model: params.model,
    seed,
    seedMode: params.seedMode,
    // Multi-parent lineage is deferred: the provenance type is unchanged.
    parentSpriteId: null,
    padding: paddingPercent,
    retainPercent,
    effort: redraw.effort,
    variant: 'refine',
  })
  preparing.value = false
  const settlement = deferredSettlement()
  commitPreparedCommand(createSubmitRedrawCommand(sprite, params, sourceIds))
  startGenerationEffect(
    {
      jobId,
      spriteId: sprite.id,
      mode: 'redraw',
      params,
      args: {
        mode: 'redraw',
        model: params.model,
        prompt: params.prompt,
        seed,
        schedule: redraw.schedule,
        extract: baseImage,
        feather: paddingPx(paddingPercent, width, height),
        startSigma: redraw.startSigma,
        autoColor: params.autoColor ?? false,
        controlnet: refineControlnet(params),
        sfw: useUiPrefs().sfwMode.value,
      },
      dims: { width, height },
      variant: 'refine',
    },
    settlement,
  )
  return { submitted: true, jobId, spriteId: sprite.id, settled: settlement.settled }
}

// ---------------------------------------------------------------------------
// Cancellation + read entries
// ---------------------------------------------------------------------------

/**
 * Cancel the in-flight submission (the `job-cancel-active` action): the
 * unfinished sprite and its history entry go at once and the selection
 * returns to the sources; only the slot waits for the transport, which stops
 * at the end of the running step. During the encode window there is neither
 * sprite nor transport yet: the preparation ends itself after its await.
 * Repeated calls, and calls after an undo or delete, change nothing.
 */
function cancelGenerationJob(): void {
  if (preparing.value) {
    cancelling.value = true
    return
  }
  if (!effect || effect.detached) return
  const { spriteId } = effect
  const variant = currentJob.value?.variant ?? null
  detachAndCancel(effect)
  retractSubmission(spriteId)
  useToastStore().push(`${jobActivityLabel(variant)} cancelled`, 'info')
}

/**
 * The live effect's settlement promise — the seam `job-cancel-active`
 * awaits so its result reports the terminal outcome. Null when no job is
 * active (the encode window has no effect yet, and the slot and the effect
 * are dropped together at the terminal latch).
 */
function activeJobSettlement(): Promise<GenerationSettlement> | null {
  return effect && !effect.terminal ? effect.settled : null
}

/**
 * The runtime's registered entries + read state. The `useJobsStore` facade
 * delegates to this so its consumers (panel reads, harness, self-checks)
 * keep one surface.
 */
export function useJobEffects() {
  return {
    activeJob,
    generationBusy,
    cancelling,
    progress,
    lastPrompt,
    lastTokenCounts,
    hiddenPreviewSpriteId,
    submitGenerate,
    submitRedraw,
    submitReplace,
    submitExpand,
    submitSelectionBboxRedraw,
    cancelActiveJob: cancelGenerationJob,
    activeJobSettlement,
  }
}
