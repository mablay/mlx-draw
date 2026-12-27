// src/selfchecks/jobEffects.spec.ts
//
// Generation-effect runtime self-check: the submission/effect separation
// that replaced the in-exec lifecycles. Drives the real useJobsStore
// entries (through the application runtime) with the job transport
// stubbed (fetch + WebSocket + createImageBitmap) — no backend needed.
//
// Asserts: one POST per initial submission and zero on settled undo/redo;
// the seed resolved and persisted once per actual submission attempt
// (never on redo); active undo cancels the transport, consumes the command
// ('nonRedoable' — the redo branch is discarded) and holds the active-job
// slot until the terminal callback; cancelling removes the sprite and its
// history entry at once, also during the encode; the progress phases;
// an attached failure keeps the latest frame idle and replays; double dispatch during a redraw's encode
// is refused; encode failure and source disappearance abort cleanly
// without a command or POST; stale/duplicate terminal events and late
// previews act once and close their bitmaps; pending delete and group
// delete cancel the included job and restore the sprite idle (no zombie);
// stack-cap trimming and stack clearing never implicitly cancel a live
// effect; auto-caption after undo/redo stays guarded; group/order/selection
// equivalence across settled undo/redo. Settlement semantics: a generation
// dispatch resolves only after terminal handling plus the attached
// caption; a caption failure stays distinct from the job outcome; stale
// events from a finished job cannot settle or clear a newer effect; an
// abandoned caller neither cancels nor fails a still-running (snapshot-
// inspectable) job; delete/undo of a live job settle with the detached
// outcome; availability refuses busy submissions and missing sources.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import { jsonResponse, stubFetch } from './backend.spec'
import type { CheckResult } from './sizes.spec'
import type { CanvasSprite, GenerationParams, RasterSurface, SpriteId } from '@/types/canvas'
import type { JobOutcome } from '@/types/action'
import type { AgentSnapshot } from '@/types/agent'
import { dispatchAction } from '@/application/actions'
import { dispatch, snapshot } from '@/application/agentBridge'
import { documentRevision } from '@/application/journal'
import { progressView } from '@/application/generationModes'
import { placeBelow } from '@/canvas/progressPlacement'
import { commitPreparedCommand } from '@/application/commit'
import { createTransformSpritesCommand } from '@/composables/useTransformCommand'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useSessionState } from '@/composables/useSessionState'
import { useToastStore } from '@/composables/useToastStore'
import { useSfwNotice } from '@/composables/useSfwNotice'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The additive `job` outcome field of an applied action result. */
function resultJob(result: unknown): JobOutcome | undefined {
  return (result as { job?: JobOutcome }).job
}

/** The additive `caption` outcome field of an applied action result. */
function resultCaption(
  result: unknown,
): { outcome: string; name?: string; reason?: string } | undefined {
  return (result as { caption?: { outcome: string; name?: string; reason?: string } }).caption
}

/** The affected sprite ids of an applied action result, as strings. */
function resultAffectedIds(result: unknown): string[] {
  return ((result as { affectedSpriteIds?: string[] }).affectedSpriteIds ?? []).map(String)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

type CheckAssert = (name: string, fn: () => Promise<void> | void) => Promise<void>

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) console.log(summary)
  else console.error(summary)
}

// --- shared fixtures -----------------------------------------------------------

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function solidSprite(id: string, width: number, height: number, color: string): CanvasSprite {
  const content = createSurface(width, height)
  content.ctx.fillStyle = color
  content.ctx.fillRect(0, 0, width, height)
  content.markDirty()
  const mask = createSurface(width, height)
  mask.ctx.fillStyle = 'rgb(255, 255, 255)'
  mask.ctx.fillRect(0, 0, width, height)
  const composite = createSurface(width, height)
  composite.ctx.drawImage(content.canvas, 0, 0)
  return {
    id: id as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function until(condition: () => boolean, timeoutMs = 5000, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await settle(2)
  }
  throw new Error(`condition not met within ${timeoutMs}ms: ${what}`)
}

/** A 1×1 solid-color PNG's bytes (the stubbed job's final frame). */
async function solidPngBytes(color: string): Promise<Uint8Array> {
  const surface = createSurface(1, 1)
  surface.ctx.fillStyle = color
  surface.ctx.fillRect(0, 0, 1, 1)
  surface.markDirty()
  const blob = await new Promise<Blob>((resolve, reject) => {
    surface.canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('png encode failed'))),
      'image/png',
    )
  })
  return new Uint8Array(await blob.arrayBuffer())
}

/** A 1×1 solid-color JPEG's bytes (preview frames must really decode). */
async function solidJpegBytes(color: string): Promise<Uint8Array> {
  const surface = createSurface(1, 1)
  surface.ctx.fillStyle = color
  surface.ctx.fillRect(0, 0, 1, 1)
  surface.markDirty()
  const blob = await new Promise<Blob>((resolve, reject) => {
    surface.canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('jpeg encode failed'))),
      'image/jpeg',
    )
  })
  return new Uint8Array(await blob.arrayBuffer())
}

/** The done-event metadata the transport requires before the final frame. */
const DONE_EVENT = {
  type: 'done',
  token_counts: { prompt: { clip_l: 1, clip_bigg: 1 }, negative: { clip_l: 0, clip_bigg: 0 } },
  step_seconds: [0.1, 0.2],
} as const

interface TransportStub {
  jobPosts(): number
  /** Bitmaps closed by the runtime — ignored frames must not leak. */
  closes(): number
  lastWs(): FakeWebSocket
  open(): void
  text(event: unknown): void
  previewFrame(png: Uint8Array): void
  /** A preview the backend blurred under SFW screening. */
  hiddenPreviewFrame(png: Uint8Array): void
  finalFrame(png: Uint8Array): void
  /** Drive the stream to a normal completion. */
  complete(png: Uint8Array): Promise<void>
  resolveCaption(value: unknown): void
  restore(): void
}

function stubTransport(opts: { deferCaption?: boolean } = {}): TransportStub {
  let jobPosts = 0
  let closes = 0
  let resolveCaption: ((response: Response) => void) | null = null
  const restoreFetch = stubFetch((url, init) => {
    if (url.endsWith('/caption')) {
      if (opts.deferCaption) {
        return new Promise<Response>((resolve) => {
          resolveCaption = resolve
        })
      }
      return jsonResponse(200, { caption: 'Untitled result' })
    }
    // Setup-check probes (GETs, re-run after a failed job) are not job posts;
    // the backend is reported unreachable so no model list is adopted.
    if (init?.method !== 'POST') return jsonResponse(503, {})
    jobPosts += 1
    return jsonResponse(200, { job_id: 'effects-spec-job' })
  })
  const restoreWs = stubWebSocket()
  // Frames are really decoded (the runtime draws decoded bitmaps into
  // surfaces), so `createImageBitmap` stays real; close-counting hooks the
  // prototype instead.
  const originalClose = ImageBitmap.prototype.close
  ImageBitmap.prototype.close = function (this: ImageBitmap) {
    closes += 1
    originalClose.call(this)
  }
  const lastWs = (): FakeWebSocket => {
    const ws = FakeWebSocket.instances.at(-1)
    if (!ws) throw new Error('no job stream opened')
    return ws
  }
  const sendFrame = (kind: number, payload: Uint8Array): void => {
    const frame = new Uint8Array(1 + payload.length)
    frame[0] = kind
    frame.set(payload, 1)
    lastWs().onmessage?.({ data: frame.buffer } as MessageEvent)
  }
  return {
    jobPosts: () => jobPosts,
    closes: () => closes,
    lastWs,
    open: () => lastWs().serverOpen(),
    text: (event) => lastWs().serverText(event),
    previewFrame: (png) => sendFrame(0x00, png),
    hiddenPreviewFrame: (png) => sendFrame(0x02, png),
    finalFrame: (png) => sendFrame(0x01, png),
    complete: async (png) => {
      lastWs().serverOpen()
      lastWs().serverText(DONE_EVENT)
      sendFrame(0x01, png)
      lastWs().serverClose()
      await settle()
    },
    resolveCaption: (value) => {
      if (!resolveCaption) throw new Error('no caption request pending')
      resolveCaption(jsonResponse(200, value))
    },
    restore: () => {
      ImageBitmap.prototype.close = originalClose
      restoreWs()
      restoreFetch()
    },
  }
}

const GENERATE_PARAMS: GenerationParams = {
  prompt: 'a red square',
  seed: 5,
  seedMode: 'fixed',
  model: 'test-model',
}

/**
 * Isolate the live document to the given sprites for the duration of `run`,
 * snapshotting sprites/selection/undo stack/prefs and restoring them after.
 * The job transport (fetch + WebSocket + createImageBitmap) is stubbed for
 * the whole run.
 */
async function withEffectsFixture(
  sprites: CanvasSprite[],
  run: (t: TransportStub) => Promise<void>,
  opts: { deferCaption?: boolean } = {},
): Promise<void> {
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()

  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]
  const prefsSnapshot = prefs.lastGenerationParams.value

  doc.sprites.value.length = 0
  for (const sprite of sprites) doc.addSprite(sprite)
  const transport = stubTransport(opts)
  try {
    await run(transport)
  } finally {
    transport.restore()
    undoAllCommands(stack, undoableSnapshot.length)
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    session.replaceSelection(selectionSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
    prefs.lastGenerationParams.value = prefsSnapshot
  }
}

function undoAllCommands(stack: ReturnType<typeof useCommandStack>, targetDepth: number): void {
  // Pop everything pushed during the run (each undo also detaches/cancels
  // the generation side — the transport is already stubbed off here).
  while (stack.stack.value.undoable.length > targetDepth) stack.undo()
}

/** Toast messages pushed after the marker (ids grow with creation time). */
function newToasts(mark: number): string[] {
  return useToastStore()
    .messages.filter((message) => message.id > mark)
    .map((message) => `${message.kind}:${message.message}`)
}

function toastMark(): number {
  const last = useToastStore().messages.at(-1)
  return last ? last.id : 0
}

export async function runJobEffectsSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const jobs = useJobsStore()
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()

  const selectionIds = (): string[] => [...session.selectedSpriteIds.value].map(String)
  const undoableDepth = (): number => stack.stack.value.undoable.length
  const pendingSprite = (): CanvasSprite | undefined =>
    doc.sprites.value.find((o) => o.status.kind === 'pending')
  const undoableKinds = (): string[] => stack.stack.value.undoable.map((o) => o.kind)

  // -- settled replay ---------------------------------------------------------

  await assert(
    'one POST per submission; settled undo/redo replays idle state with no transport call',
    async () => {
      await withEffectsFixture([solidSprite('fx-a', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        // Increment mode proves the seed resolves once per attempt: the
        // pushed command and the POST carry the resolved value, and redo
        // must not advance the series.
        jobs.submitGenerate('fx-a' as SpriteId, {
          prompt: 'p',
          seed: 0,
          seedMode: 'increment',
          model: 'test-model',
        })
        await settle()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite created')
        expectEq(t.jobPosts(), 1, 'exactly one POST for the initial submission')
        expectEq(prefs.lastGenerationParams.value.seed, 1, 'increment seed resolved to 1')
        expectEq(selectionIds(), [String(pending.id)], 'creation selected the result')
        expectEq(undoableKinds().at(-1), 'submitTextToImage', 'submission command pushed')

        await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
        expectEq(pending.status, { kind: 'idle' }, 'completion marks the sprite idle')
        expectEq(jobs.activeJob.value, null, 'active-job slot cleared at terminal')

        stack.undo()
        expectEq(
          doc.sprites.value.some((o) => o.id === pending.id),
          false,
          'settled undo removes the sprite',
        )
        expectEq(selectionIds(), ['fx-a'], 'undo restores the source selection')

        stack.redo()
        expectEq(
          doc.sprites.value.some((o) => o.id === pending.id),
          true,
          'settled redo re-inserts the same sprite id',
        )
        expectEq(pending.status, { kind: 'idle' }, 'redo replays the idle result')
        expectEq(selectionIds(), [String(pending.id)], 'redo reselects the result')
        expectEq(t.jobPosts(), 1, 'no POST on settled redo')
        expectEq(prefs.lastGenerationParams.value.seed, 1, 'redo never re-resolves the seed')
      })
    },
  )

  // -- active undo ------------------------------------------------------------

  await assert(
    'active undo cancels the transport, consumes the command, and holds the slot until terminal',
    async () => {
      await withEffectsFixture([solidSprite('fx-b', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        const submitting = jobs.submitRedraw('fx-b' as SpriteId, { ...GENERATE_PARAMS })
        await until(() => pendingSprite() !== undefined, 5000, 'pending sprite after encode')
        t.open()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite')
        expectEq(t.jobPosts(), 1, 'one POST for the redraw')
        const depth = undoableDepth()
        expectEq(undoableKinds().at(-1), 'submitRedraw', 'redraw command on top')

        stack.undo()
        expectEq(
          doc.sprites.value.some((o) => o.id === pending.id),
          false,
          'active undo removes the sprite',
        )
        expectEq(
          t.lastWs().sent,
          ['{"cancel": true}'],
          'active undo requested transport cancellation',
        )
        expectEq(stack.stack.value.redoable.length, 0, 'nonRedoable undo discarded the redo branch')
        expectEq(undoableDepth(), depth - 1, 'the consumed command left the history')
        expectEq(jobs.activeJob.value !== null, true, 'slot held until the terminal callback')
        expectEq(selectionIds(), ['fx-b'], 'undo selection policy applied')

        const mark = toastMark()
        t.text({ type: 'cancelled' })
        await settle()
        expectEq(jobs.activeJob.value, null, 'terminal callback cleared the slot')
        expectEq(newToasts(mark), [], 'detached terminal toasts nothing')
        await submitting
      })
    },
  )

  // -- attached cancellation ----------------------------------------------------

  await assert(
    'cancelling removes the sprite and its history entry at once and holds the slot',
    async () => {
      await withEffectsFixture([solidSprite('fx-c', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        const source = 'fx-c' as SpriteId
        session.replaceSelection([source])
        const depth = undoableDepth()
        jobs.submitGenerate(source, { ...GENERATE_PARAMS })
        await settle()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite')
        t.open()
        const mark = toastMark()
        // The cancel action awaits the effect settlement; drive the
        // cancelled terminal while it is pending.
        const cancelling = dispatchAction({ type: 'job-cancel-active' })
        expectEq(
          doc.sprites.value.map((o) => String(o.id)),
          ['fx-c'],
          'the unfinished sprite is gone at once',
        )
        expectEq([...session.selectedSpriteIds.value], ['fx-c'], 'the source is selected again')
        expectEq(undoableDepth(), depth, 'no history entry remains')
        expectEq(newToasts(mark), ['info:Generation cancelled'], 'cancellation toasts at once')
        expectEq(jobs.activeJob.value !== null, true, 'slot held until the terminal')
        expectEq(jobs.cancelling.value, true, 'winding down')
        jobs.cancelActiveJob()
        await settle()
        expectEq(t.lastWs().sent, ['{"cancel": true}'], 'cancel message sent once')
        t.text({ type: 'cancelled' })
        const result = await cancelling
        expectEq(result.status, 'applied', 'cancel action applied')
        expectEq(resultJob(result)?.terminal, 'cancelled', 'cancel settled with the terminal')
        expectEq(resultJob(result)?.detached, true, 'cancelling detaches the sprite')

        await settle()
        expectEq(jobs.activeJob.value, null, 'slot cleared')
        expectEq(jobs.cancelling.value, false, 'no longer winding down')
        expectEq(newToasts(mark).length, 1, 'the terminal adds no second notice')
        expectEq(t.jobPosts(), 1, 'one POST in all')
      })
    },
  )

  await assert('a result that beats the cancel is ignored', async () => {
    await withEffectsFixture([solidSprite('fx-late', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      jobs.submitGenerate('fx-late' as SpriteId, { ...GENERATE_PARAMS })
      await settle()
      t.open()
      jobs.cancelActiveJob()
      await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
      await until(() => jobs.activeJob.value === null, 5000, 'slot cleared')
      expectEq(doc.sprites.value.length, 1, 'the late result did not come back')
    })
  })

  await assert('cancelling during the encode submits nothing', async () => {
    await withEffectsFixture([solidSprite('fx-enc', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      const depth = undoableDepth()
      const mark = toastMark()
      const submitting = jobs.submitRedraw('fx-enc' as SpriteId, { ...GENERATE_PARAMS })
      expectEq(jobs.activeJob.value, null, 'still preparing: no job yet')
      const result = await dispatchAction({ type: 'job-cancel-active' })
      expectEq(result.status, 'applied', 'cancel applies while preparing')
      expectEq((await submitting).submitted, false, 'the submission is refused')
      expectEq(jobs.generationBusy.value, false, 'free for the next submission')
      expectEq(jobs.cancelling.value, false, 'nothing left to wind down')
      expectEq(t.jobPosts(), 0, 'no POST')
      expectEq([doc.sprites.value.length, undoableDepth()], [1, depth], 'document untouched')
      expectEq(newToasts(mark), ['info:Refine cancelled'], 'one notice')
    })
  })

  await assert('progress runs through preparing, drawing and finishing', async () => {
    await withEffectsFixture([solidSprite('fx-pr', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      const view = () => progressView(jobs.activeJob.value!, jobs.progress.value)
      jobs.submitGenerate('fx-pr' as SpriteId, { ...GENERATE_PARAMS })
      await settle()
      t.open()
      expectEq(view(), { label: 'Preparing…', steps: '', fraction: null }, 'preparing')
      t.text({ type: 'progress', step: 1, total_steps: 4 })
      expectEq(view(), { label: 'Generating…', steps: '1 / 4', fraction: 0.2 }, 'drawing')
      t.text({ type: 'progress', step: 4, total_steps: 4 })
      expectEq(view(), { label: 'Finishing…', steps: '', fraction: 0.8 }, 'finishing')
      await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
      await until(() => jobs.activeJob.value === null, 5000, 'done')
      expectEq(jobs.progress.value, null, 'reset with the job')
    })
  })

  await assert('the indicator sits below the sprite, or above what is in its way', () => {
    const size = { width: 200, height: 50 }
    const view = { width: 1000, height: 800 }
    const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })
    expectEq(placeBelow(at(100, 100, 400, 300), size, view, null), { x: 200, y: 408 }, 'below')
    expectEq(
      placeBelow(at(-500, -500, 2000, 2000), size, view, null),
      { x: 400, y: 742 },
      'inside at the bottom when the sprite fills the window',
    )
    expectEq(
      placeBelow(at(-500, -500, 2000, 2000), size, view, at(200, 600, 600, 190)),
      { x: 400, y: 542 },
      'above the panel',
    )
    expectEq(placeBelow(at(1100, 0, 50, 50), size, view, null), null, 'hidden out of view')
  })

  // -- failure -------------------------------------------------------------------

  await assert('attached failure keeps the frame idle and the error toast replays', async () => {
    await withEffectsFixture([solidSprite('fx-d', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      jobs.submitGenerate('fx-d' as SpriteId, { ...GENERATE_PARAMS })
      await settle()
      const pending = pendingSprite()
      if (!pending) throw new Error('no pending sprite')
      t.open()
      const mark = toastMark()
      t.text({ type: 'error', code: 'network', message: 'down' })
      await settle()
      expectEq(pending.status, { kind: 'idle' }, 'failure keeps the sprite idle')
      expectEq(jobs.activeJob.value, null, 'slot cleared at failure')
      expectEq(newToasts(mark).includes('error:Backend unreachable'), true, 'typed failure toast')

      stack.undo()
      stack.redo()
      expectEq(t.jobPosts(), 1, 'no POST on failure replay')
      expectEq(pending.status, { kind: 'idle' }, 'replayed sprite idle')
    })
  })

  // -- SFW blocked -------------------------------------------------------------------

  await assert(
    'a blocked job removes the pending sprite, shows the notice, and is no failure toast',
    async () => {
      await withEffectsFixture([solidSprite('fx-s', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        const notice = useSfwNotice()
        notice.dismiss()
        const depth = stack.stack.value.undoable.length
        const submission = jobs.submitGenerate('fx-s' as SpriteId, { ...GENERATE_PARAMS })
        await settle()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite')
        t.open()
        t.hiddenPreviewFrame(await solidJpegBytes('rgb(0, 255, 0)'))
        await settle()
        expectEq(
          jobs.hiddenPreviewSpriteId.value,
          pending.id,
          'a hidden preview marks the pending sprite',
        )
        const mark = toastMark()
        t.text({
          type: 'blocked',
          code: 'nsfw_blocked',
          stage: 'step',
          message: 'Generation stopped by SFW mode',
        })
        await settle()
        expectEq(
          doc.sprites.value.some((s) => s.id === pending.id),
          false,
          'the pending sprite is removed',
        )
        expectEq(jobs.activeJob.value, null, 'slot cleared at the block')
        expectEq(jobs.hiddenPreviewSpriteId.value, null, 'hidden marker cleared')
        expectEq(notice.message.value, 'Generation stopped by SFW mode', 'prominent notice shown')
        expectEq(newToasts(mark), [], 'no toast')
        expectEq(stack.stack.value.undoable.length, depth, 'the submission command is retracted')
        if (!submission.submitted) throw new Error('not submitted')
        const settlement = await submission.settled
        expectEq(settlement.terminal, 'blocked', 'settles blocked')
        expectEq(settlement.message, 'Generation stopped by SFW mode', 'carries the message')
        notice.dismiss()
      })
    },
  )

  // -- stale/duplicate terminal events ---------------------------------------------

  await assert(
    'stale and duplicate terminal events act once; late previews close their bitmaps',
    async () => {
      await withEffectsFixture([solidSprite('fx-e', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        jobs.submitGenerate('fx-e' as SpriteId, { ...GENERATE_PARAMS })
        await settle()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite')
        await t.complete(await solidPngBytes('rgb(0, 0, 255)'))

        const mark = toastMark()
        t.text({ type: 'error', code: 'http', message: 'late' })
        t.text({ type: 'cancelled' })
        t.finalFrame(await solidPngBytes('rgb(255, 0, 0)'))
        t.previewFrame(await solidJpegBytes('rgb(0, 255, 0)'))
        t.lastWs().serverClose()
        await settle()

        expectEq(pending.status, { kind: 'idle' }, 'still idle after the stale events')
        const data = pending.content.ctx.getImageData(512, 512, 1, 1).data
        expectEq([data[0], data[1], data[2]], [0, 0, 255], 'final pixels kept')
        expectEq(newToasts(mark), [], 'no toasts for stale/duplicate terminal events')
        expectEq(t.closes(), 3, 'ignored final + late preview bitmaps closed')
        expectEq(t.jobPosts(), 1, 'no extra POST')
      })
    },
  )

  // -- double dispatch during encode --------------------------------------------------

  await assert('double dispatch during the redraw encode is refused', async () => {
    await withEffectsFixture(
      [
        solidSprite('fx-f', 64, 64, 'rgb(220, 30, 30)'),
        solidSprite('fx-g', 64, 64, 'rgb(30, 220, 30)'),
      ],
      async (t) => {
        const mark = toastMark()
        const submitting = jobs.submitRedraw('fx-f' as SpriteId, { ...GENERATE_PARAMS })
        // Same tick as the redraw's synchronous prefix — its encode is
        // reserved, so the second submission must be refused.
        jobs.submitGenerate('fx-g' as SpriteId, { ...GENERATE_PARAMS })
        await until(() => pendingSprite() !== undefined, 5000, 'pending sprite after encode')
        expectEq(
          newToasts(mark).includes('error:A generation is already running'),
          true,
          'busy toast during encode',
        )
        expectEq(t.jobPosts(), 1, 'only the first submission POSTed')
        // The submission promise settles only at the effect's terminal.
        await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
        await submitting
        expectEq(
          doc.sprites.value.filter((o) => o.status.kind === 'pending').length,
          0,
          'no zombie',
        )
      },
    )
  })

  // -- encode failure -------------------------------------------------------------------

  await assert('encode failure aborts cleanly: no command, no sprite, no POST', async () => {
    await withEffectsFixture([solidSprite('fx-h', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      const originalToBlob = HTMLCanvasElement.prototype.toBlob
      HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback | null) {
        cb?.(null)
      } as typeof HTMLCanvasElement.prototype.toBlob
      const mark = toastMark()
      const depth = undoableDepth()
      try {
        await jobs.submitRedraw('fx-h' as SpriteId, { ...GENERATE_PARAMS })
        await settle()
      } finally {
        HTMLCanvasElement.prototype.toBlob = originalToBlob
      }
      expectEq(doc.sprites.value.length, 1, 'no pending sprite created')
      expectEq(undoableDepth(), depth, 'no command pushed')
      expectEq(t.jobPosts(), 0, 'no POST after encode failure')
      expectEq(jobs.activeJob.value, null, 'slot empty')
      expectEq(
        newToasts(mark).includes('error:Failed to encode the redraw extract'),
        true,
        'encode failure toast',
      )
    })
  })

  // -- source disappears during encode ----------------------------------------------------

  await assert('source disappearance during encode aborts cleanly', async () => {
    await withEffectsFixture([solidSprite('fx-i', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      const mark = toastMark()
      const depth = undoableDepth()
      const submitting = jobs.submitRedraw('fx-i' as SpriteId, { ...GENERATE_PARAMS })
      doc.removeSprite('fx-i' as SpriteId)
      await submitting
      await settle()
      expectEq(doc.sprites.value.length, 0, 'no pending sprite created')
      expectEq(undoableDepth(), depth, 'no command pushed')
      expectEq(t.jobPosts(), 0, 'no POST after the source vanished')
      expectEq(jobs.activeJob.value, null, 'slot empty')
      expectEq(
        newToasts(mark).includes('error:Source sprite not found'),
        true,
        'revalidation toast',
      )
    })
  })

  // -- pending delete ------------------------------------------------------------------------

  await assert(
    'pending delete cancels the job; its undo restores the sprite idle; the result settles with the detached job',
    async () => {
      await withEffectsFixture([solidSprite('fx-j', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        jobs.submitGenerate('fx-j' as SpriteId, { ...GENERATE_PARAMS })
        await settle()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite')
        t.open()
        // The delete commits synchronously; its result stays pending until
        // the detached effect's terminal callback settles it.
        const deleting = dispatchAction({ type: 'sprite-delete', spriteIds: [pending.id] })
        await settle()
        expectEq(
          doc.sprites.value.some((o) => o.id === pending.id),
          false,
          'pending sprite removed',
        )
        expectEq(t.lastWs().sent, ['{"cancel": true}'], 'delete requested cancellation')
        expectEq(jobs.activeJob.value !== null, true, 'slot held until terminal')

        stack.undo()
        expectEq(
          doc.sprites.value.find((o) => o.id === pending.id)?.status,
          { kind: 'idle' },
          'delete undo restores the sprite idle — no pending zombie',
        )
        // Late terminal after the undo: the detached effect stays inert.
        t.text({ type: 'cancelled' })
        await settle()
        expectEq(jobs.activeJob.value, null, 'slot cleared at terminal')
        expectEq(
          doc.sprites.value.find((o) => o.id === pending.id)?.status,
          { kind: 'idle' },
          'detached terminal left the restored sprite alone',
        )
        const result = await deleting
        expectEq(result.status, 'applied', 'delete applied')
        expectEq(resultJob(result)?.terminal, 'cancelled', 'detached job terminal reported')
        expectEq(resultJob(result)?.detached, true, 'detached flag reported')
        expectEq(resultCaption(result), undefined, 'detached jobs never caption')
      })
    },
  )

  // -- pending group delete ----------------------------------------------------------------------

  await assert(
    'pending group delete cancels the member job; undo restores it idle; the result settles with the detached job',
    async () => {
      await withEffectsFixture([solidSprite('fx-k', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
        jobs.submitGenerate('fx-k' as SpriteId, { ...GENERATE_PARAMS })
        await settle()
        const pending = pendingSprite()
        if (!pending) throw new Error('no pending sprite')
        const created = await dispatchAction({
          type: 'group-create',
          spriteIds: ['fx-k' as SpriteId, pending.id],
        })
        expectEq(created.status, 'applied', 'group created around the pending sprite')
        const group = doc.groups.value[0]
        if (!group) throw new Error('no group record')
        t.open()
        const deleting = dispatchAction({ type: 'group-delete', groupId: group.id })
        await settle()
        expectEq(
          doc.sprites.value.some((o) => o.id === pending.id),
          false,
          'pending member removed',
        )
        expectEq(t.lastWs().sent, ['{"cancel": true}'], 'group delete requested cancellation')

        stack.undo()
        expectEq(
          doc.sprites.value.find((o) => o.id === pending.id)?.status,
          { kind: 'idle' },
          'group-delete undo restores the member idle',
        )
        t.text({ type: 'cancelled' })
        await settle()
        expectEq(jobs.activeJob.value, null, 'slot cleared at terminal')
        const deleted = await deleting
        expectEq(deleted.status, 'applied', 'group delete applied')
        expectEq(resultJob(deleted)?.terminal, 'cancelled', 'detached member job terminal reported')
        expectEq(resultJob(deleted)?.detached, true, 'detached flag reported')
      })
    },
  )

  // -- stack-cap trimming -------------------------------------------------------------------------

  await assert('stack-cap trimming never cancels a live effect', async () => {
    await withEffectsFixture([solidSprite('fx-l', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      jobs.submitGenerate('fx-l' as SpriteId, { ...GENERATE_PARAMS })
      await settle()
      const pending = pendingSprite()
      if (!pending) throw new Error('no pending sprite')
      t.open()
      for (let i = 0; i < 201; i++) {
        const from = {
          x: i % 2 === 0 ? 0 : 0.5,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotation: 0,
        }
        const to = {
          x: i % 2 === 0 ? 0.5 : 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotation: 0,
        }
        commitPreparedCommand(
          createTransformSpritesCommand([
            { spriteId: 'fx-l' as SpriteId, before: from, after: to },
          ]),
        )
      }
      expectEq(stack.stack.value.undoable.length, 200, 'FIFO cap enforced')
      expectEq(
        undoableKinds().includes('submitTextToImage'),
        false,
        'the submission command was trimmed',
      )
      expectEq(t.lastWs().sent.length, 0, 'trimming did not cancel the live job')

      await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
      expectEq(pending.status, { kind: 'idle' }, 'trimmed job still completes normally')
      expectEq(jobs.activeJob.value, null, 'slot cleared')
    })
  })

  // -- stack clearing -------------------------------------------------------------------------------

  await assert('stack clearing alone does not implicitly cancel', async () => {
    await withEffectsFixture([solidSprite('fx-m', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      jobs.submitGenerate('fx-m' as SpriteId, { ...GENERATE_PARAMS })
      await settle()
      const pending = pendingSprite()
      if (!pending) throw new Error('no pending sprite')
      t.open()
      stack.clear()
      expectEq(t.lastWs().sent.length, 0, 'no cancel message after stack clear')
      await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
      expectEq(pending.status, { kind: 'idle' }, 'cleared-stack job completes normally')
      expectEq(jobs.activeJob.value, null, 'slot cleared')
    })
  })

  // -- auto-caption after undo -----------------------------------------------------------------------

  await assert(
    'auto-caption after undo stays guarded (no rename to an absent sprite)',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-n', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          jobs.submitGenerate('fx-n' as SpriteId, { ...GENERATE_PARAMS })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          // The caption request is now deferred mid-flight; undo before it
          // resolves, then resolve it — the post-await guard must skip the
          // absent sprite and never error.
          const mark = toastMark()
          stack.undo()
          t.resolveCaption({ caption: 'A blue square' })
          await settle()
          expectEq(newToasts(mark), [], 'no caption failure toast')
          stack.redo()
          expectEq(pending.name, null, 'caption skipped for the undone sprite')
          expectEq(t.jobPosts(), 1, 'no extra POST')
        },
        { deferCaption: true },
      )
    },
  )

  // -- group/order/selection equivalence ------------------------------------------------------------

  await assert(
    'redraw in a group: placement, membership, and selection survive undo/redo',
    async () => {
      await withEffectsFixture(
        [
          solidSprite('fx-o', 64, 64, 'rgb(220, 30, 30)'),
          solidSprite('fx-p', 64, 64, 'rgb(30, 220, 30)'),
        ],
        async (t) => {
          const created = await dispatchAction({
            type: 'group-create',
            spriteIds: ['fx-o' as SpriteId, 'fx-p' as SpriteId],
          })
          expectEq(created.status, 'applied', 'group created')
          // Fire the submission; its promise settles only at the terminal.
          const submitting = jobs.submitRedraw('fx-o' as SpriteId, { ...GENERATE_PARAMS })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          const group = doc.groups.value[0]
          if (!group) throw new Error('no group record')
          expectEq(
            group.spriteIds.map(String),
            ['fx-o', String(pending.id), 'fx-p'],
            'result joined the block above its source',
          )
          expectEq(selectionIds(), [String(pending.id)], 'result selected')

          // Settle first: an active submission's undo is nonRedoable by
          // design; this check is about the settled replay.
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          await submitting
          expectEq(pending.status, { kind: 'idle' }, 'result idle after completion')

          stack.undo()
          expectEq(group.spriteIds.map(String), ['fx-o', 'fx-p'], 'undo removed the member')
          expectEq(selectionIds(), ['fx-o'], 'undo restored the source selection')

          stack.redo()
          expectEq(
            group.spriteIds.map(String),
            ['fx-o', String(pending.id), 'fx-p'],
            'redo restored membership order',
          )
          expectEq(selectionIds(), [String(pending.id)], 'redo reselected the result')
          expectEq(t.jobPosts(), 1, 'no POST on settled redo')
        },
      )
    },
  )

  // -- fully settling generate dispatch ------------------------------------------

  await assert(
    'generate dispatch resolves only after terminal handling and the attached caption settle',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-q', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          let resolved: unknown = null
          const dispatched = dispatchAction({
            type: 'job-generate',
            spriteId: 'fx-q' as SpriteId,
            params: { ...GENERATE_PARAMS },
          }).then((r) => {
            resolved = r
            return r
          })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          const jobId = jobs.activeJob.value?.id
          expectEq(resolved, null, 'dispatch not resolved while the job runs')
          expectEq(jobs.generationBusy.value, true, 'busy while the job runs')

          t.open()
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          expectEq(pending.status, { kind: 'idle' }, 'terminal handled: sprite idle')
          expectEq(jobs.activeJob.value, null, 'UI terminal signal fired at the latch')
          expectEq(resolved, null, 'dispatch still pending on the deferred caption')

          t.resolveCaption({ caption: 'A blue square' })
          const result = await dispatched
          expectEq(resolved !== null, true, 'dispatch resolved after the caption')
          expectEq(result.status, 'applied', 'applied')
          expectEq(
            JSON.stringify(resultJob(result)),
            JSON.stringify({
              jobId: String(jobId),
              spriteId: String(pending.id),
              terminal: 'completed',
              detached: false,
            }),
            'job outcome from the effect metadata',
          )
          expectEq(
            JSON.stringify(resultCaption(result)),
            JSON.stringify({ outcome: 'applied', name: 'A blue square' }),
            'caption outcome reported separately',
          )
          expectEq(pending.name, 'A blue square', 'caption applied to the sprite')
          expectEq(
            JSON.stringify(resultAffectedIds(result)),
            JSON.stringify([String(pending.id)]),
            'created sprite id reported',
          )
        },
        { deferCaption: true },
      )
    },
  )

  // -- caption failure distinct from job failure ----------------------------------

  await assert(
    'caption failure stays distinct: the job stays completed, the caption reports failed',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-r', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          const dispatched = dispatchAction({
            type: 'job-generate',
            spriteId: 'fx-r' as SpriteId,
            params: { ...GENERATE_PARAMS },
          })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          t.open()
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          expectEq(pending.status, { kind: 'idle' }, 'job completed: sprite idle')
          expectEq(jobs.activeJob.value, null, 'slot cleared')
          const mark = toastMark()
          t.resolveCaption(jsonResponse(500, { error: { code: 'internal', message: 'boom' } }))
          const result = await dispatched
          expectEq(result.status, 'applied', 'caption failure never fails the applied job')
          expectEq(resultJob(result)?.terminal, 'completed', 'job terminal completed')
          expectEq(resultJob(result)?.detached, false, 'job not detached')
          expectEq(
            JSON.stringify(resultCaption(result)),
            JSON.stringify({ outcome: 'failed', reason: 'caption request failed' }),
            'caption outcome failed with reason',
          )
          expectEq(newToasts(mark).includes('error:Caption failed'), true, 'caption toast retained')
          expectEq(pending.name, null, 'no name written for the failed caption')
        },
        { deferCaption: true },
      )
    },
  )

  // -- stale events cannot settle or clear a newer effect ---------------------------

  await assert(
    'stale terminal events from a finished job cannot settle or clear a newer effect',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-s', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          // Job A: completes with its caption deferred mid-flight.
          let resolvedA: unknown = null
          const dispatchedA = dispatchAction({
            type: 'job-generate',
            spriteId: 'fx-s' as SpriteId,
            params: { ...GENERATE_PARAMS },
          }).then((r) => {
            resolvedA = r
            return r
          })
          await settle()
          const wsA = t.lastWs()
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          expectEq(jobs.activeJob.value, null, 'A terminal fired')
          expectEq(resolvedA, null, 'A pending on its deferred caption')

          // Job B while A's caption is in flight: busy is false.
          let resolvedB: unknown = null
          const dispatchedB = dispatchAction({
            type: 'job-generate',
            spriteId: 'fx-s' as SpriteId,
            params: { ...GENERATE_PARAMS },
          }).then((r) => {
            resolvedB = r
            return r
          })
          await settle()
          const pendingB = pendingSprite()
          if (!pendingB) throw new Error('no pending sprite for job B')
          expectEq(jobs.activeJob.value !== null, true, 'B slot held')

          // Stale terminal events on A's closed stream: inert for B.
          wsA.serverText({ type: 'cancelled' })
          wsA.serverText({ type: 'error', code: 'http', message: 'late' })
          const stalePng = await solidPngBytes('rgb(255, 0, 0)')
          const staleFrame = new Uint8Array(1 + stalePng.length)
          staleFrame[0] = 0x01
          staleFrame.set(stalePng, 1)
          wsA.onmessage?.({ data: staleFrame.buffer } as MessageEvent)
          await settle()
          expectEq(resolvedB, null, 'stale events did not settle B')
          expectEq(jobs.activeJob.value !== null, true, 'B slot still held')
          expectEq(pendingB.status.kind, 'pending', 'stale events did not touch B')

          // A's caption resolves: only A's dispatch settles.
          t.resolveCaption({ caption: 'A result' })
          const resultA = await dispatchedA
          expectEq(resultJob(resultA)?.terminal, 'completed', 'A completed')
          expectEq(
            JSON.stringify(resultCaption(resultA)),
            JSON.stringify({ outcome: 'applied', name: 'A result' }),
            'A caption outcome',
          )
          expectEq(resolvedB, null, 'B still pending')
          expectEq(jobs.activeJob.value !== null, true, 'B still active')

          // B completes: terminal at the latch, caption defers its settle.
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          expectEq(jobs.activeJob.value, null, 'B slot cleared at its terminal')
          expectEq(resolvedB, null, 'B pending on its deferred caption')
          t.resolveCaption({ caption: 'B result' })
          const resultB = await dispatchedB
          expectEq(resultJob(resultB)?.terminal, 'completed', 'B completed')
          expectEq(
            JSON.stringify(resultCaption(resultB)),
            JSON.stringify({ outcome: 'applied', name: 'B result' }),
            'B caption outcome',
          )
        },
        { deferCaption: true },
      )
    },
  )

  // -- abandoned caller (timeout) -----------------------------------------------------

  await assert(
    'an abandoned dispatch neither cancels nor fails the job; job-cancel-active settles afterwards',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-t', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          let resolved: unknown = null
          const abandoned = dispatchAction({
            type: 'job-generate',
            spriteId: 'fx-t' as SpriteId,
            params: { ...GENERATE_PARAMS },
          }).then((r) => {
            resolved = r
            return r
          })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          const jobId = jobs.activeJob.value?.id
          t.open()
          // The caller "times out": it stops waiting on `abandoned`.
          await settle()
          expectEq(resolved, null, 'nothing fabricated by the timeout')
          expectEq(t.lastWs().sent, [], 'a timeout sends no cancellation')

          // The still-running job stays inspectable via snapshot().
          const snap: AgentSnapshot = snapshot()
          expectEq(String(snap.activeJob?.jobId), String(jobId), 'active job inspectable')
          expectEq(snap.generationBusy, true, 'busy state inspectable')

          // Cancellable through job-cancel-active, which settles itself.
          const cancelling = dispatchAction({ type: 'job-cancel-active' })
          await settle()
          expectEq(t.lastWs().sent, ['{"cancel": true}'], 'cancel requested')
          t.text({ type: 'cancelled' })
          const cancelResult = await cancelling
          expectEq(cancelResult.status, 'applied', 'cancel applied')
          expectEq(resultJob(cancelResult)?.terminal, 'cancelled', 'cancel terminal')
          expectEq(resultJob(cancelResult)?.detached, true, 'cancel detaches')

          // The abandoned dispatch settles with the same truthful outcome.
          const result = await abandoned
          expectEq(resultJob(result)?.terminal, 'cancelled', 'timeout never faked success')
          expectEq(result.status, 'applied', 'job outcome reported')
          expectEq(
            doc.sprites.value.some((o) => o.id === pending.id),
            false,
            'the unfinished sprite is gone',
          )
        },
        { deferCaption: true },
      )
    },
  )

  // -- undo of a live submission settles ----------------------------------------------

  await assert(
    'history-undo of an active submission resolves only after the detached effect settles',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-u', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          jobs.submitGenerate('fx-u' as SpriteId, { ...GENERATE_PARAMS })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          const depth = undoableDepth()
          t.open()
          let resolved: unknown = null
          const undoing = dispatchAction({ type: 'history-undo' }).then((r) => {
            resolved = r
            return r
          })
          expectEq(
            doc.sprites.value.some((o) => o.id === pending.id),
            false,
            'undo applied synchronously',
          )
          expectEq(stack.stack.value.redoable.length, 0, 'nonRedoable discarded the redo branch')
          await settle()
          expectEq(resolved, null, 'undo dispatch pending on the detached effect')
          expectEq(t.lastWs().sent, ['{"cancel": true}'], 'undo requested cancellation')
          expectEq(undoableDepth(), depth - 1, 'the consumed command left the history')

          t.text({ type: 'cancelled' })
          const result = await undoing
          expectEq(result.status, 'applied', 'undo applied')
          expectEq(resultJob(result)?.terminal, 'cancelled', 'detached terminal reported')
          expectEq(resultJob(result)?.detached, true, 'detached flag reported')
          expectEq(resultCaption(result), undefined, 'detached jobs never caption')
        },
        { deferCaption: true },
      )
    },
  )

  // -- bridge-level dispatch carries the settled effect outcomes ----------------------

  await assert(
    'bridge dispatch reports the job/caption outcomes and the post-settlement revision',
    async () => {
      await withEffectsFixture(
        [solidSprite('fx-w', 64, 64, 'rgb(220, 30, 30)')],
        async (t) => {
          const revisionBefore = documentRevision()
          const dispatched = dispatch({
            type: 'job-generate',
            spriteId: 'fx-w' as SpriteId,
            params: { ...GENERATE_PARAMS },
          })
          await settle()
          const pending = pendingSprite()
          if (!pending) throw new Error('no pending sprite')
          const jobId = jobs.activeJob.value?.id
          t.open()
          await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
          t.resolveCaption({ caption: 'Bridged' })
          const result = await dispatched
          expectEq(result.status, 'applied', 'bridge dispatch applied')
          expectEq(
            JSON.stringify(resultJob(result)),
            JSON.stringify({
              jobId: String(jobId),
              spriteId: String(pending.id),
              terminal: 'completed',
              detached: false,
            }),
            'job outcome through the bridge surface',
          )
          expectEq(
            JSON.stringify(resultCaption(result)),
            JSON.stringify({ outcome: 'applied', name: 'Bridged' }),
            'caption outcome through the bridge surface',
          )
          expectEq(
            JSON.stringify(resultAffectedIds(result)),
            JSON.stringify([String(pending.id)]),
            'created sprite id through the bridge surface',
          )
          expectEq(result.revision, documentRevision(), 'the bridge revision is the live one')
          expectEq(result.revision > revisionBefore, true, 'the generation advanced the revision')
        },
        { deferCaption: true },
      )
    },
  )

  // -- availability gates --------------------------------------------------------------

  await assert('generation availability refuses busy submissions and missing sources', async () => {
    await withEffectsFixture([solidSprite('fx-v', 64, 64, 'rgb(220, 30, 30)')], async (t) => {
      jobs.submitGenerate('fx-v' as SpriteId, { ...GENERATE_PARAMS })
      await settle()
      const busyGenerate = await dispatchAction({
        type: 'job-generate',
        spriteId: 'fx-v' as SpriteId,
        params: { ...GENERATE_PARAMS },
      })
      expectEq(busyGenerate.status, 'rejected', 'busy refuses a second generate')
      const busyRedraw = await dispatchAction({
        type: 'job-redraw',
        spriteIds: ['fx-v' as SpriteId],
        params: { ...GENERATE_PARAMS },
      })
      expectEq(busyRedraw.status, 'rejected', 'busy refuses a redraw')
      await t.complete(await solidPngBytes('rgb(0, 0, 255)'))
      const missingGenerate = await dispatchAction({
        type: 'job-generate',
        spriteId: 'fx-missing' as SpriteId,
        params: { ...GENERATE_PARAMS },
      })
      expectEq(missingGenerate.status, 'rejected', 'missing source refuses generate')
      const missingRedraw = await dispatchAction({
        type: 'job-redraw',
        spriteIds: ['fx-missing' as SpriteId],
        params: { ...GENERATE_PARAMS },
      })
      expectEq(missingRedraw.status, 'rejected', 'missing source refuses redraw')
      expectEq(t.jobPosts(), 1, 'no POST for refused submissions')
    })
  })

  logResults('jobEffects', results)
  return results
}
