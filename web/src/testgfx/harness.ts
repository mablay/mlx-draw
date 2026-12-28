// src/testgfx/harness.ts
//
// In-page case runner for the fixture-based redraw test harness.
// Runs inside the real app page (Playwright `page.evaluate` → dynamic
// import, same mechanism as the selfchecks) so every step goes through the
// real frontend code paths: the fixture is loaded via the normal project
// decode path, the wire images are derived exactly as the store derives
// them at submit (`extractFlattenedClip`, for Replace and Blend the crop
// and change mask of `replaceShape`, for Expand the render plan and the
// filled extract and hole of `expandExtract`), and the job is dispatched
// through the real `submitRedraw` / `submitReplace` / `submitExpand` store
// functions — toasts, command stack, multipart POST and WS stream included.
// No Python mirror of any mask logic: the route-interception byte-compare
// in the Playwright spec guards that this derivation matches what actually
// went over the wire.
//
// Console-runnable against the dev server (see smoke.ts for a self-contained
// probe with a stubbed transport):
//   const m = await import('/src/testgfx/harness.ts')
//   await m.runCaseFromBase64(case, fixtureBase64)

import { watch } from 'vue'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useToastStore } from '@/composables/useToastStore'
import { useSfwNotice } from '@/composables/useSfwNotice'
import { decode, isProjectFile } from '@/project/codec'
import { fromSerialized } from '@/project/fromSerialized'
import { extractFlattenedClip, flattenDocumentFitted } from '@/canvas/render'
import { changeMaskSurface, changesPixel, stripSurface, type ChangeMask } from '@/canvas/changeMask'
import {
  clearChangeWhereEmpty,
  replaceRefusalMessage,
  replaceShape,
  sceneBoundsInSource,
} from '@/canvas/replaceMask'
import { expandRefusalMessage, planExpand } from '@/canvas/expandPlan'
import { expandExtract, expandHoleRefusalMessage } from '@/canvas/expandMask'
import { createRasterSurface } from '@/canvas/raster'
import {
  type CanvasSprite,
  type Document,
  type RasterSurface,
  type SpriteMargins,
} from '@/types/canvas'
import { composeGrid } from './grid'
import type {
  CaseDefinition,
  ExpandMeasure,
  ReplaceContract,
  SpriteSummary,
  RunResult,
} from './types'

/** Poll interval for the completion watch. */
const POLL_MS = 250
/** Generous cap for the sprite-status watch: must exceed worst-case GPU
 *  generation time on the live backend. */
const COMPLETION_TIMEOUT_MS = 10 * 60_000
/** Grace for the store submit call to flip something to pending — it
 *  resolves at submit time, so this only covers encode + exec. */
const SUBMIT_GRACE_MS = 5_000
/** Recency window for error toasts: only toasts pushed within this window
 *  count as job-failure signals at a job-end transition (stray toasts from
 *  fire-and-forget side effects of an earlier completion are older). */
const TOAST_RECENCY_MS = 1_500

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function dimsEq(surface: RasterSurface, dims: { width: number; height: number }): boolean {
  return surface.width === dims.width && surface.height === dims.height
}

function describeSprites(document: Document): SpriteSummary[] {
  return document.sprites.map((o) => ({
    id: o.id,
    name: o.name,
    kind: o.provenance ? o.provenance.mode : 'source',
    width: o.content.width,
    height: o.content.height,
  }))
}

function formatSprites(summaries: SpriteSummary[]): string {
  if (summaries.length === 0) return '  (the fixture has no sprites)'
  return summaries
    .map((s) => `  id=${s.id} name=${s.name ?? '<unnamed>'} kind=${s.kind} ${s.width}×${s.height}`)
    .join('\n')
}

/**
 * Resolve the case's target sprite by `id` or sprites-panel `name`. Fails
 * with a descriptive listing of every available sprite (id, name, kind,
 * dims) so a stale case is trivial to fix.
 */
function resolveTarget(document: Document, caseDef: CaseDefinition): CanvasSprite {
  const { name, id } = caseDef.target
  const listing = formatSprites(describeSprites(document))
  if (!name && !id) {
    throw new Error(
      `case "${caseDef.name}": target must set name or id. Available sprites:\n${listing}`,
    )
  }
  if (id) {
    const byId = document.sprites.find((o) => o.id === id)
    if (!byId) {
      throw new Error(
        `case "${caseDef.name}": no sprite with id "${id}" in fixture "${caseDef.fixture}". Available sprites:\n${listing}`,
      )
    }
    if (name && byId.name !== name) {
      throw new Error(
        `case "${caseDef.name}": target id "${id}" and name "${name}" disagree — id resolves to "${byId.name ?? '<unnamed>'}"`,
      )
    }
    return byId
  }
  const matches = document.sprites.filter((o) => o.name === name)
  if (matches.length === 0) {
    throw new Error(
      `case "${caseDef.name}": no sprite named "${name}" in fixture "${caseDef.fixture}". Available sprites:\n${listing}`,
    )
  }
  if (matches.length > 1) {
    throw new Error(
      `case "${caseDef.name}": target name "${name}" is ambiguous in fixture "${caseDef.fixture}" (${matches.length} sprites share it) — target by id instead:\n${listing}`,
    )
  }
  const match = matches[0]
  if (!match) throw new Error('unreachable: matches non-empty')
  return match
}

/**
 * PNG-encode a surface via the canvas's own encoder — the same encoding
 * path the store uses for its wire blobs, so the harness's extract/mask
 * files are byte-identical to what went over the wire.
 */
function encodePng(surface: RasterSurface): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      surface.canvas.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('PNG encoding failed'))
      }, 'image/png')
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : null
      const comma = result?.indexOf(',') ?? -1
      if (result === null || comma < 0) {
        reject(new Error('blob → base64 failed'))
        return
      }
      resolve(result.slice(comma + 1))
    }
    reader.onerror = () => reject(new Error('blob → base64 failed'))
    reader.readAsDataURL(blob)
  })
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Decode a fixture through the real project codec and summarize its sprites
 * without touching the app's document stores — the authoring helper's
 * backend (the same listing the target-resolution errors show). Throws when
 * the bytes are not a CDPJ project file.
 */
export async function describeFixture(fixtureBytes: ArrayBuffer): Promise<SpriteSummary[]> {
  if (!isProjectFile(fixtureBytes)) {
    throw new Error('not a CDPJ project file (save scenes with ⌘S in the app)')
  }
  const decoded = await decode(fixtureBytes)
  return describeSprites(fromSerialized(decoded))
}

/**
 * The one entry point for the Playwright spec: same as `runCase` but takes
 * the fixture as base64 (a Blob does not survive a `page.evaluate`
 * round-trip).
 */
export async function runCaseFromBase64(
  caseDef: CaseDefinition,
  fixtureBase64: string,
): Promise<RunResult> {
  return runCase(caseDef, base64ToBytes(fixtureBase64).buffer as ArrayBuffer)
}

/**
 * Run one case against the live app: load the fixture through the normal
 * project-load path, derive the wire images exactly as the store does,
 * dispatch through the real submit functions, watch the target sprite for
 * completion, and compose the artifact set (grid + individual PNGs + meta).
 * Throws only on hard errors (bad fixture, unresolvable target, eligibility
 * rejections, submit never starting) — failed/timeout jobs produce a
 * RunResult with `completion: 'failed' | 'timeout'` so artifacts still land.
 */
export async function runCase(
  caseDef: CaseDefinition,
  fixtureBytes: ArrayBuffer,
): Promise<RunResult> {
  const startedAt = Date.now()

  // Seed pinning is what makes before/after grids comparable across runs.
  if (caseDef.params.seedMode !== 'fixed') {
    throw new Error(
      `case "${caseDef.name}": params.seedMode must be 'fixed' (seed ${caseDef.params.seed}) — unpinned seeds make runs incomparable`,
    )
  }

  if (!isProjectFile(fixtureBytes)) {
    throw new Error(
      `fixture "${caseDef.fixture}" is not a CDPJ project file (save scenes with ⌘S in the app)`,
    )
  }
  const decoded = await decode(fixtureBytes)
  const document = fromSerialized(decoded)

  // Normal project-load path; the command stack is cleared so a run's
  // submits never leak into the host session's undo history.
  const doc = useDocumentStore()
  doc.replaceDocument(document)
  useCommandStack().clear()

  const target = resolveTarget(document, caseDef)
  const spritesBefore = describeSprites(document)

  // Render the fixture state before anything can mutate it.
  const beforeBase = flattenDocumentFitted(document)

  // Wire images, re-derived with the exact functions and inputs the store
  // uses at submit time (before any document mutation). Replace and Blend
  // crop around the target's mask and always upload their change mask;
  // Expand plans the render around the frame, sends the filled extract and
  // keeps only the window the frame touches.
  const variant = caseDef.variant ?? 'refine'
  let changeMask: ChangeMask | null = null
  let extract: RasterSurface
  let keptWindow: KeptWindow | null = null
  let windowClear: SpriteMargins | null = null
  if (variant === 'expand') {
    if (!caseDef.expand) throw new Error(`case "${caseDef.name}": Expand needs \`expand\``)
    const planned = planExpand(target.content.width, target.content.height, caseDef.expand)
    if (!planned.ok) {
      throw new Error(`case "${caseDef.name}": ${expandRefusalMessage(planned.reason)}`)
    }
    const built = expandExtract(document, target.id, planned.plan)
    if (!built.ok) {
      throw new Error(`case "${caseDef.name}": ${expandHoleRefusalMessage(built.reason)}`)
    }
    extract = built.extract.filled
    changeMask = built.extract.mask
    keptWindow = planned.plan.window
    windowClear = planned.plan.windowClear
  } else {
    let margins: Parameters<typeof extractFlattenedClip>[2]
    if (variant !== 'refine') {
      const built = replaceShape(target, variant, sceneBoundsInSource(document, target))
      if (!built.ok) {
        throw new Error(`case "${caseDef.name}": ${replaceRefusalMessage(built.reason)}`)
      }
      changeMask = built.shape.mask
      margins = built.shape.crop.margins
    }
    extract = extractFlattenedClip(document, target.id, margins)
    if (changeMask) changeMask = clearChangeWhereEmpty(changeMask, extract)
  }

  const extractDims = { width: extract.width, height: extract.height }
  // The result sprite's raster: the extract, or the kept window of it.
  const resultDimsExpected = keptWindow
    ? { width: keptWindow.width, height: keptWindow.height }
    : extractDims
  const idsBefore = new Set(document.sprites.map((o) => o.id))

  // Toast bookkeeping: only toasts pushed after this point count as run
  // signals, and only recent ones — the store signals failures as toasts,
  // and fire-and-forget post-completion side effects (the auto-caption) can
  // push their own error toasts that must not be attributed to this job.
  const toast = useToastStore()
  let maxToastIdBefore = -1
  for (const message of toast.messages) maxToastIdBefore = Math.max(maxToastIdBefore, message.id)
  const newErrorToast = (): string | null => {
    const cutoff = Date.now() - TOAST_RECENCY_MS
    for (const message of toast.messages) {
      if (message.id > maxToastIdBefore && message.id >= cutoff && message.kind === 'error') {
        return message.message
      }
    }
    return null
  }
  const newestNewToast = (): string | null => {
    let newest: string | null = null
    let newestId = -1
    for (const message of toast.messages) {
      if (message.id > maxToastIdBefore && message.id > newestId) {
        newestId = message.id
        newest = `${message.kind}: ${message.message}`
      }
    }
    return newest
  }

  // The suite tests rendering, not NSFW screening: SFW mode is off for the
  // run (its detector flags ordinary portrait crops at random) and restored
  // afterwards. A block still ends the job with a notice, not a toast, and
  // retracts its pending sprite (@doc docs/frontend/panels.md#safe-mode).
  const sfwMode = useUiPrefs().sfwMode
  const sfwBefore = sfwMode.value
  sfwMode.value = false
  const sfwNotice = useSfwNotice()
  sfwNotice.dismiss()
  const blockedMessage = (): string | null =>
    sfwNotice.message.value === null ? null : `blocked by SFW mode: ${sfwNotice.message.value}`

  const jobs = useJobsStore()
  const submittedAt = Date.now()
  // Fire the submission; its promise settles only at the effect's terminal
  // (the job-end watch below drives the terminal signal instead). Wait for
  // submit time itself — the pending sprite exists, so the seed has been
  // resolved — before reading it.
  void (variant === 'refine'
    ? jobs.submitRedraw(target.id, caseDef.params)
    : variant === 'expand'
      ? jobs.submitExpand(target.id, caseDef.params, caseDef.expand ?? {})
      : jobs.submitReplace(target.id, caseDef.params, variant))
  const submitDeadline = Date.now() + SUBMIT_GRACE_MS
  for (;;) {
    if (doc.sprites.value.some((o) => !idsBefore.has(o.id) && o.status.kind === 'pending')) break
    if (Date.now() > submitDeadline) {
      sfwMode.value = sfwBefore
      throw new Error(
        `case "${caseDef.name}": submit did not produce a pending sprite within ${
          SUBMIT_GRACE_MS / 1000
        }s (${blockedMessage() ?? `last toast: ${newestNewToast()}`})`,
      )
    }
    await wait(POLL_MS)
  }

  // The resolved seed the store actually submitted (written back into the
  // persisted params by resolveSeed).
  const resolvedSeed = useUiPrefs().lastGenerationParams.value.seed

  // Job-end watch: the store nulls `currentJob` as its last submit-time
  // action on completion, failure AND cancel, so the transition to null —
  // not the toasts — is the authoritative terminal signal. At that moment
  // any recent new error toast is the failure message; its absence means
  // the job completed. (The auto-caption toast always lands later — it
  // starts a network request after completion — so it can never be
  // attributed to the job end.)
  // Held in a stable holder sprite — a plain `let` captured by the watch
  // callback confuses control-flow narrowing (the assignment inside the
  // callback is not tracked).
  const jobEnd: { current: { status: 'completed' | 'failed'; error: string | null } | null } = {
    current: null,
  }
  const stopJobEndWatch = watch(
    jobs.activeJob,
    (job) => {
      if (job !== null) return
      const error = blockedMessage() ?? newErrorToast()
      jobEnd.current = error ? { status: 'failed', error } : { status: 'completed', error: null }
    },
    { flush: 'post' },
  )

  // The pending sprite appeared during the bounded submit wait above; the
  // loop's own grace check remains as a belt-and-braces guard against the
  // sprite disappearing again mid-flight.
  const pendingStarted = (): boolean =>
    doc.sprites.value.some((o) => !idsBefore.has(o.id) && o.status.kind === 'pending')

  // Result-sprite resolution: redraw creates a stacked sprite that was not
  // present before submit.
  const resultFor = (): CanvasSprite | null => {
    const created = doc.sprites.value.filter((o) => !idsBefore.has(o.id))
    return created.length > 0 ? (created[created.length - 1] ?? null) : null
  }

  let completion: 'completed' | 'failed' | 'timeout' = 'timeout'
  let errorMessage: string | null = null
  let resultSprite: CanvasSprite | null = null
  const graceDeadline = Date.now() + SUBMIT_GRACE_MS
  const deadline = Date.now() + COMPLETION_TIMEOUT_MS
  while (Date.now() < deadline) {
    await wait(POLL_MS)
    if (jobEnd.current?.status === 'failed') {
      completion = 'failed'
      errorMessage = jobEnd.current.error
      break
    }
    // Success is the sprite lifecycle going idle at the result's dims with
    // no job in flight (redraw lands the final frame in a surface at
    // exactly those dims).
    const done = doc.sprites.value.find(
      (o) =>
        o.status.kind === 'idle' && dimsEq(o.content, resultDimsExpected) && !idsBefore.has(o.id),
    )
    if (done && jobs.activeJob.value === null) {
      const ended = jobEnd.current
      completion = ended?.status === 'failed' ? 'failed' : 'completed'
      if (completion === 'failed') errorMessage = ended?.error ?? null
      resultSprite = done
      break
    }
    if (!pendingStarted() && Date.now() > graceDeadline) {
      const lastToast = blockedMessage() ?? newestNewToast()
      stopJobEndWatch()
      sfwMode.value = sfwBefore
      throw new Error(
        `case "${caseDef.name}": submit did not start a pending job within ${SUBMIT_GRACE_MS / 1000}s${
          lastToast ? ` (last toast: ${lastToast})` : ''
        }`,
      )
    }
  }
  stopJobEndWatch()
  sfwMode.value = sfwBefore
  if (completion === 'timeout') {
    const current = resultFor()
    errorMessage =
      current && current.status.kind === 'pending'
        ? `job still pending after ${COMPLETION_TIMEOUT_MS / 60_000}min`
        : `no completion signal within ${COMPLETION_TIMEOUT_MS / 60_000}min`
  }
  resultSprite = resultSprite ?? resultFor()
  const finishedAt = Date.now()

  // Post-job renders. On failure/undo restores the after@base render shows
  // whatever the document ended up as — still useful in the grid.
  const afterBase = flattenDocumentFitted(doc.document.value)
  const resultDims = resultSprite
    ? { width: resultSprite.content.width, height: resultSprite.content.height }
    : null

  // Encode every artifact through the store's PNG path. The extract was
  // derived before submit and is untouched by the job, so this file is
  // byte-identical to the wire payload the spec intercepts.
  const files: Record<string, string> = {}
  files['before-base.png'] = await blobToBase64(await encodePng(beforeBase))
  files['extract.png'] = await blobToBase64(await encodePng(extract))
  files['after-base.png'] = await blobToBase64(await encodePng(afterBase))
  if (resultSprite)
    files['result-target.png'] = await blobToBase64(await encodePng(resultSprite.content))
  if (changeMask)
    files['mask.png'] = await blobToBase64(await encodePng(changeMaskSurface(changeMask)))
  const strip = changeMask && stripSurface(changeMask)
  if (strip) files['strip.png'] = await blobToBase64(await encodePng(strip))

  const contract =
    changeMask && resultSprite && completion === 'completed'
      ? keptWindow
        ? measureReplaceContract(
            cropSurface(extract, keptWindow),
            resultSprite.content,
            cropChangeMask(changeMask, keptWindow),
          )
        : measureReplaceContract(extract, resultSprite.content, changeMask)
      : null

  const expand =
    changeMask && keptWindow && windowClear && resultSprite && completion === 'completed'
      ? measureExpand(resultSprite, cropChangeMask(changeMask, keptWindow), windowClear)
      : null

  const grid = composeGrid({
    caseName: caseDef.name,
    prompt: caseDef.params.prompt,
    beforeBase,
    afterBase,
    extract,
    result: resultSprite?.content ?? null,
  })
  files['grid.png'] = await blobToBase64(await encodePng(grid))

  return {
    gridPng: files['grid.png'] ?? '',
    files,
    meta: {
      case: caseDef.name,
      fixture: caseDef.fixture,
      op: caseDef.op,
      variant,
      target: { id: target.id, name: target.name },
      prompt: caseDef.params.prompt,
      seed: resolvedSeed,
      seedMode: caseDef.params.seedMode,
      spritesBefore,
      extractDims,
      resultSpriteId: resultSprite?.id ?? null,
      resultDims,
      completion,
      contract,
      expand,
      error: errorMessage,
      timing: { startedAt, submittedAt, finishedAt },
    },
  }
}

/** A rect of render pixels an Expand keeps. */
interface KeptWindow {
  x: number
  y: number
  width: number
  height: number
}

/** `surface` cut to `rect`. */
function cropSurface(surface: RasterSurface, rect: KeptWindow): RasterSurface {
  const out = createRasterSurface(rect.width, rect.height)
  out.ctx.drawImage(
    surface.canvas,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    0,
    0,
    rect.width,
    rect.height,
  )
  out.markDirty()
  return out
}

/** `mask` cut to `rect`. */
function cropChangeMask(mask: ChangeMask, rect: KeptWindow): ChangeMask {
  const values = new Float32Array(rect.width * rect.height)
  const strip = mask.strip && new Float32Array(rect.width * rect.height)
  let max = 0
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const v = mask.values[(rect.y + y) * mask.width + rect.x + x] ?? 0
      values[y * rect.width + x] = v
      if (strip) {
        strip[y * rect.width + x] = mask.strip?.[(rect.y + y) * mask.width + rect.x + x] ?? 0
      }
      max = Math.max(max, v)
    }
  }
  return {
    ...mask,
    width: rect.width,
    height: rect.height,
    values,
    max,
    ...(strip ? { strip } : {}),
  }
}

/**
 * The Replace and Blend pixel contract: the result against the extract it
 * was drawn from, split by the change mask that went over the wire — kept
 * where the mask and its strip are 0, drawn anew where the mask is fully set.
 */
function measureReplaceContract(
  extract: RasterSurface,
  result: RasterSurface,
  mask: ChangeMask,
): ReplaceContract {
  const { width, height } = mask
  const before = extract.ctx.getImageData(0, 0, width, height).data
  const after = result.ctx.getImageData(0, 0, width, height).data
  let keptPixels = 0
  let keptMaxDiff = 0
  let drawnPixels = 0
  let drawnSum = 0
  for (let i = 0; i < width * height; i++) {
    const weight = mask.values[i] ?? 0
    const o = i * 4
    const diff = Math.max(
      Math.abs((before[o] ?? 0) - (after[o] ?? 0)),
      Math.abs((before[o + 1] ?? 0) - (after[o + 1] ?? 0)),
      Math.abs((before[o + 2] ?? 0) - (after[o + 2] ?? 0)),
    )
    if (!changesPixel(mask, i)) {
      keptPixels++
      keptMaxDiff = Math.max(keptMaxDiff, diff)
    } else if (weight >= 1) {
      drawnPixels++
      drawnSum += diff
    }
  }
  return {
    keptPixels,
    keptMaxDiff,
    drawnPixels,
    drawnMeanDiff: drawnPixels > 0 ? drawnSum / drawnPixels : 0,
  }
}

/** Brightest channel (0–255) at or below which a pixel counts as near black. */
const NEAR_BLACK_MAX_CHANNEL = 24

/**
 * The Expand result over its kept window: the near-black share of the new
 * area (where the change mask is fully set) and the pixels wholly inside
 * the frame that the result's content through its mask leaves less than
 * opaque. The window's outermost row or column is left out of the frame
 * on a side whose fraction beyond the frame is cleared.
 */
function measureExpand(
  result: CanvasSprite,
  mask: ChangeMask,
  clear: SpriteMargins,
): ExpandMeasure {
  const { width, height } = mask
  const content = result.content.ctx.getImageData(0, 0, width, height).data
  const alpha = result.mask.ctx.getImageData(0, 0, width, height).data
  const x0 = clear.left > 0 ? 1 : 0
  const y0 = clear.top > 0 ? 1 : 0
  const x1 = width - (clear.right > 0 ? 1 : 0)
  const y1 = height - (clear.bottom > 0 ? 1 : 0)
  let newAreaPixels = 0
  let nearBlack = 0
  let framePixels = 0
  let frameNonOpaquePixels = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const o = i * 4
      if ((mask.values[i] ?? 0) >= 1) {
        newAreaPixels++
        const brightest = Math.max(content[o] ?? 0, content[o + 1] ?? 0, content[o + 2] ?? 0)
        if (brightest <= NEAR_BLACK_MAX_CHANNEL) nearBlack++
      }
      if (x >= x0 && x < x1 && y >= y0 && y < y1) {
        framePixels++
        const covered = Math.round(((content[o + 3] ?? 0) * (alpha[o + 3] ?? 0)) / 255)
        if (covered < 255) frameNonOpaquePixels++
      }
    }
  }
  return {
    newAreaPixels,
    nearBlackShare: newAreaPixels > 0 ? nearBlack / newAreaPixels : 0,
    framePixels,
    frameNonOpaquePixels,
  }
}
