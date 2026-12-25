// src/selfchecks/canvas-sprite-construction.spec.ts
//
// Sprite-construction self-check: empty-sprite construction, deserialized
// sprite assembly, persistability predicates, and the three pending
// builders — generate, single redraw, selection-bbox redraw — driven
// through the real useJobsStore submits with the job transport stubbed
// (fetch + WebSocket; the final frame is a real PNG so completion runs the
// genuine code path).
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { spriteFromSerialized } from '@/project/fromSerialized'
import { createPlaceholderRaster, createRasterSurface } from '@/canvas/raster'
import { assembleSprite, cloneSprite, createEmptySprite } from '@/canvas/sprite'
import { type CanvasSprite, type JobId, type RasterSurface, type SpriteId } from '@/types/canvas'
import { computeDims } from '@/backend/sizes'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { jsonResponse, stubFetch } from './backend.spec'
import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import type { CheckResult } from './sizes.spec'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): (name: string, fn: () => void) => void {
  return (name, fn) => {
    try {
      fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: throwMessage(error),
        expected: 'pass',
      })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) {
      console.log(message)
    } else {
      console.error(message)
    }
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
}

function createSurface(width: number, height: number): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  return { width, height, canvas, ctx, markDirty() {} }
}

function solidSprite(
  id: string,
  width: number,
  height: number,
  color: string,
  transform: Partial<CanvasSprite['transform']> = {},
): CanvasSprite {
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
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, ...transform },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

function expectMaskFullyOpaque(surface: RasterSurface, label: string): void {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      throw new Error(`${label}: mask alpha byte ${i} is ${data[i]}, expected 255`)
    }
  }
}

function expectBytesWithin(
  actual: RasterSurface,
  expected: RasterSurface,
  tolerance: number,
  label: string,
): void {
  if (actual.width !== expected.width || actual.height !== expected.height) {
    throw new Error(
      `${label}: dims differ (${actual.width}×${actual.height} vs ${expected.width}×${expected.height})`,
    )
  }
  const da = actual.ctx.getImageData(0, 0, actual.width, actual.height).data
  const de = expected.ctx.getImageData(0, 0, expected.width, expected.height).data
  for (let i = 0; i < da.length; i++) {
    if (Math.abs((da[i] ?? 0) - (de[i] ?? 0)) > tolerance) {
      throw new Error(
        `${label}: byte ${i} differs by ${Math.abs((da[i] ?? 0) - (de[i] ?? 0))} (actual ${da[i]}, expected ${de[i]})`,
      )
    }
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

function stubJobTransport(): () => void {
  const restoreFetch = stubFetch(() => jsonResponse(200, { job_id: 'construction-spec-job' }))
  const restoreWs = stubWebSocket()
  return () => {
    restoreWs()
    restoreFetch()
  }
}

/** The done-event metadata the transport requires before the final frame. */
const DONE_EVENT = {
  type: 'done',
  token_counts: { prompt: { clip_l: 1, clip_bigg: 1 }, negative: { clip_l: 0, clip_bigg: 0 } },
  step_seconds: [0.1, 0.2],
} as const

/** Drive the stream to completion: open, done meta, final PNG frame, close. */
async function completeJob(png: Uint8Array): Promise<void> {
  const ws = FakeWebSocket.instances.at(-1)
  if (!ws) throw new Error('no job stream opened')
  ws.serverOpen()
  ws.serverText(DONE_EVENT)
  const frame = new Uint8Array(1 + png.length)
  frame[0] = 0x01
  frame.set(png, 1)
  ws.onmessage?.({ data: frame.buffer } as MessageEvent)
  ws.serverClose()
  await settle()
}

/**
 * Isolate the live document to the given sprites for the duration of `run`,
 * snapshotting sprites/selection/undo stack/prefs and restoring them after.
 * The job transport (fetch + WebSocket) is stubbed for the whole run.
 */
async function withJobFixture(sprites: CanvasSprite[], run: () => Promise<void>): Promise<void> {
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
  const restoreTransport = stubJobTransport()
  try {
    await run()
  } finally {
    restoreTransport()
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
  // Pop everything pushed during the run (each undo also cancels/cleans the
  // generation side — the transport is already stubbed off at this point).
  while (stack.stack.value.undoable.length > targetDepth) stack.undo()
}

const GENERATE_PARAMS = {
  prompt: 'a red square',
  seed: 5,
  seedMode: 'fixed',
  model: 'test-model',
} as const

export async function runCanvasSpriteConstructionSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  // -- empty-sprite construction -------------------------------------------------

  assert('createEmptySprite: transparent triplet, opaque mask, idle, null provenance', () => {
    const transform = { x: 12.5, y: -3, scaleX: 0.5, scaleY: 2, rotation: 0 }
    const sprite = createEmptySprite(64, 32, transform)
    expectEq(sprite.content.width, 64, 'native width')
    expectEq(sprite.content.height, 32, 'native height')
    expectEq(sprite.transform, transform, 'transform passthrough')
    expectEq(sprite.status, { kind: 'idle' }, 'idle status')
    expectEq(sprite.provenance, null, 'provenance null')
    expectEq(sprite.opacity, 1, 'opacity 1')
    expectEq(sprite.visible, true, 'visible')
    expectMaskFullyOpaque(sprite.mask, 'mask fully opaque')
    const data = sprite.composite.ctx.getImageData(0, 0, 64, 32).data
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 0) throw new Error(`composite alpha byte ${i} is ${data[i]}, expected 0`)
    }
  })

  // -- generic sprite assembly -------------------------------------------------------

  assert('assembleSprite: explicit triplet + metadata, composite trusted as-is', () => {
    const content = createSurface(8, 8)
    content.ctx.fillStyle = 'rgb(255, 0, 0)'
    content.ctx.fillRect(0, 0, 8, 8)
    content.markDirty()
    const mask = createSurface(8, 8)
    mask.ctx.fillStyle = 'rgba(255, 255, 255, 0.5)'
    mask.ctx.fillRect(0, 0, 8, 8)
    mask.markDirty()
    const composite = createSurface(8, 8)
    // Deliberately NOT content⊗mask: the assembler must trust the triplet,
    // never recomposite it.
    composite.ctx.fillStyle = 'rgb(0, 255, 0)'
    composite.ctx.fillRect(0, 0, 8, 8)
    composite.markDirty()

    const transform = { x: 1, y: 2, scaleX: 3, scaleY: 4, rotation: 5 }
    const sprite = assembleSprite(
      { content, mask, composite },
      {
        id: 'construction-asm' as SpriteId,
        name: 'Assembled',
        transform,
        opacity: 0.8,
        effects: neutralEffects(),
        visible: false,
        status: { kind: 'frame' },
        provenance: { mode: 'entityMask', frame: { x: 0, y: 0, width: 8, height: 8 } },
      },
    )
    expectEq(sprite.id, 'construction-asm', 'id passthrough')
    expectEq(sprite.name, 'Assembled', 'name passthrough')
    if (sprite.content !== content || sprite.mask !== mask || sprite.composite !== composite) {
      throw new Error('triplet surfaces are passed through by identity')
    }
    expectEq(sprite.transform, transform, 'transform passthrough')
    expectEq(sprite.opacity, 0.8, 'opacity passthrough')
    expectEq(sprite.visible, false, 'visibility passthrough')
    expectEq(sprite.status, { kind: 'frame' }, 'status passthrough')
    expectEq(
      sprite.provenance,
      { mode: 'entityMask', frame: { x: 0, y: 0, width: 8, height: 8 } },
      'provenance passthrough',
    )
    const pixel = sprite.composite.ctx.getImageData(4, 4, 1, 1).data
    expectEq([pixel[0], pixel[1], pixel[2]], [0, 255, 0], 'composite kept, not recomposited')
  })

  // -- deep-clone duplication ----------------------------------------------------------

  assert(
    'cloneSprite: new id, copied metadata, independent surfaces, composite not recomputed',
    () => {
      const source = solidSprite('construction-clone-src', 16, 16, 'rgb(200, 30, 30)')
      source.name = 'Original'
      source.transform = { x: 3.5, y: -2, scaleX: 1.25, scaleY: 0.75, rotation: 20 }
      source.opacity = 0.6
      source.visible = false
      source.provenance = {
        mode: 'redraw',
        prompt: 'p',
        model: 'm',
        seed: 9,
        seedMode: 'fixed',
        parentSpriteId: 'construction-clone-src' as SpriteId,
        padding: 3,
        retainPercent: 25,
        effort: 6,
      }
      // A composite that is NOT content⊗mask: the clone must carry it over
      // as-is instead of recomputing it from the cloned pair.
      source.composite.ctx.fillStyle = 'rgb(0, 0, 255)'
      source.composite.ctx.fillRect(0, 0, 16, 16)
      source.composite.markDirty()

      const clone = cloneSprite(source)
      if (clone.id === source.id) throw new Error('clone must get a new id')
      expectEq(clone.name, 'Original', 'name copied')
      expectEq(clone.transform, source.transform, 'transform copied')
      expectEq(clone.opacity, 0.6, 'opacity copied')
      expectEq(clone.visible, false, 'visibility copied')
      expectEq(clone.status, { kind: 'idle' }, 'idle status')
      expectEq(
        clone.provenance,
        {
          mode: 'redraw',
          prompt: 'p',
          model: 'm',
          seed: 9,
          seedMode: 'fixed',
          parentSpriteId: 'construction-clone-src',
          padding: 3,
          retainPercent: 25,
          effort: 6,
        },
        'provenance copied',
      )
      if (
        clone.content === source.content ||
        clone.mask === source.mask ||
        clone.composite === source.composite
      ) {
        throw new Error('clone surfaces must be independent canvases')
      }
      expectBytesWithin(clone.content, source.content, 0, 'content deep-cloned')
      expectBytesWithin(clone.mask, source.mask, 0, 'mask deep-cloned')
      expectBytesWithin(clone.composite, source.composite, 0, 'composite cloned as-is')

      // Painting the clone must not leak into the source (independent rasters).
      clone.content.ctx.fillStyle = 'rgb(0, 255, 0)'
      clone.content.ctx.fillRect(0, 0, 16, 16)
      clone.content.markDirty()
      const sourcePixel = source.content.ctx.getImageData(8, 8, 1, 1).data
      expectEq(
        [sourcePixel[0], sourcePixel[1], sourcePixel[2]],
        [200, 30, 30],
        'source content untouched by clone mutation',
      )
    },
  )

  // -- deserialized construction ----------------------------------------------------

  assert('spriteFromSerialized: metadata copied, idle status, composite built', () => {
    const content = createSurface(16, 8)
    content.ctx.fillStyle = 'rgba(0, 120, 255, 0.6)'
    content.ctx.fillRect(0, 0, 16, 8)
    content.markDirty()
    const mask = createSurface(16, 8)
    mask.ctx.fillStyle = 'rgba(255, 255, 255, 0.5)'
    mask.ctx.fillRect(0, 0, 16, 8)
    mask.markDirty()

    const sprite = spriteFromSerialized(
      {
        id: 'construction-deser' as SpriteId,
        name: 'Imported',
        transform: { x: 1.5, y: 2.5, scaleX: 3, scaleY: 0.5, rotation: 90 },
        opacity: 0.7,
        effects: neutralEffects(),
        visible: false,
        provenance: {
          mode: 'text-to-image',
          prompt: 'p',
          model: 'm',
          seed: 1,
          seedMode: 'fixed',
          parentSpriteId: null,
        },
      },
      { content, mask },
    )
    expectEq(sprite.name, 'Imported', 'name copied')
    expectEq(
      sprite.transform,
      { x: 1.5, y: 2.5, scaleX: 3, scaleY: 0.5, rotation: 90 },
      'transform copied',
    )
    expectEq(sprite.opacity, 0.7, 'opacity copied')
    expectEq(sprite.visible, false, 'visibility copied')
    expectEq(sprite.status, { kind: 'idle' }, 'deserialized sprites are idle')
    expectEq(
      sprite.provenance,
      {
        mode: 'text-to-image',
        prompt: 'p',
        model: 'm',
        seed: 1,
        seedMode: 'fixed',
        parentSpriteId: null,
      },
      'provenance copied',
    )
    // Composite = content through mask alpha (soft): alpha ≈ 0.6·0.5·255.
    const pixel = sprite.composite.ctx.getImageData(8, 4, 1, 1).data
    expectEq(
      Math.abs((pixel[3] ?? 0) - Math.round(0.6 * 0.5 * 255)) <= 1,
      true,
      'composite alpha = content × mask',
    )
  })

  // -- persistability ---------------------------------------------------------------

  assert('isPersistable: idle sprites persist, pending and frame do not', async () => {
    const { isPersistable } = await import('@/canvas/document')
    const idle = solidSprite('construction-idle', 8, 8, 'rgb(255, 0, 0)')
    const pending = solidSprite('construction-pending', 8, 8, 'rgb(0, 255, 0)')
    pending.status = { kind: 'pending', jobId: 'construction-spec-job' as JobId }
    const frame = solidSprite('construction-frame', 8, 8, 'rgb(0, 0, 255)')
    frame.status = { kind: 'frame' }
    expectEq(isPersistable(idle), true, 'idle persists')
    expectEq(isPersistable(pending), false, 'pending excluded')
    expectEq(isPersistable(frame), false, 'frame excluded')
  })

  // -- pending variant: generate ------------------------------------------------------

  await assert(
    'generate pending sprite: placeholder content, opaque mask, source-fitting transform',
    async () => {
      const source = solidSprite('construction-gen-src', 64, 64, 'rgb(220, 30, 30)')
      await withJobFixture([source], async () => {
        const doc = useDocumentStore()
        const stack = useCommandStack()
        const session = useSessionState()
        const jobs = useJobsStore()

        const undoableBefore = stack.stack.value.undoable.length
        jobs.submitGenerate(source.id, { ...GENERATE_PARAMS })
        await settle()

        const created = doc.sprites.value.filter((o) => o.id !== source.id)
        expectEq(created.length, 1, 'exactly one sprite created')
        const sprite = created[0]
        if (!sprite) throw new Error('no pending sprite created')

        expectEq(sprite.status.kind, 'pending', 'status pending')
        expectEq(typeof (sprite.status as { jobId?: JobId }).jobId, 'string', 'jobId recorded')
        expectEq(
          doc.sprites.value.at(-1)?.id,
          sprite.id,
          'generate result sits on top of the stack',
        )
        expectEq(
          [...session.selectedSpriteIds.value],
          [sprite.id],
          'selection switched to the result',
        )
        expectEq(stack.stack.value.undoable.at(-1)?.kind, 'submitTextToImage', 'command pushed')

        expectEq(
          [sprite.content.width, sprite.content.height],
          computeDims(64, 64),
          'dims follow the size contract',
        )
        expectEq(
          [sprite.content.width, sprite.content.height],
          [1024, 1024],
          '64×64 aspect → 1024×1024',
        )
        expectEq(sprite.provenance, null, 'generate provenance null')
        expectEq(sprite.name, null, 'name null')
        expectMaskFullyOpaque(sprite.mask, 'generate mask fully opaque')

        // Placeholder = source content desaturated + blurred, scaled into the
        // declared dims — reproduced with the same two draw ops.
        const placeholder = createPlaceholderRaster(source.content)
        const expectedContent = createRasterSurface(1024, 1024)
        expectedContent.ctx.drawImage(placeholder.canvas, 0, 0, 1024, 1024)
        expectBytesWithin(sprite.content, expectedContent, 1, 'content is the source placeholder')

        // Transform: source position/rotation kept, per-axis rescale inverts
        // the /64 resample.
        expectEq(sprite.transform.x, source.transform.x, 'x kept')
        expectEq(sprite.transform.y, source.transform.y, 'y kept')
        expectEq(sprite.transform.rotation, source.transform.rotation, 'rotation kept')
        expectEq(
          sprite.transform.scaleX,
          source.transform.scaleX * (source.content.width / 1024),
          'scaleX rescaled',
        )
        expectEq(
          sprite.transform.scaleY,
          source.transform.scaleY * (source.content.height / 1024),
          'scaleY rescaled',
        )

        // prefs record the resolved seed.
        expectEq(useUiPrefs().lastGenerationParams.value.seed, 5, 'resolved seed persisted')

        // Completion: real PNG final frame through the genuine path.
        await completeJob(await solidPngBytes('rgb(0, 0, 255)'))
        await until(
          () =>
            useDocumentStore().sprites.value.some(
              (o) => o.id === sprite.id && o.status.kind === 'idle',
            ),
          5000,
          'generate completion',
        )
        const done = doc.sprites.value.find((o) => o.id === sprite.id)
        if (!done) throw new Error('sprite vanished')
        expectEq(done.status, { kind: 'idle' }, 'status idle after completion')
        expectEq(
          [done.content.width, done.content.height],
          [1024, 1024],
          'final frame at declared dims',
        )
        const center = done.content.ctx.getImageData(512, 512, 1, 1).data
        expectEq([center[0], center[1], center[2]], [0, 0, 255], 'final frame pixels landed')
        expectEq(jobs.activeJob.value, null, 'job slot cleared')

        undoAllCommands(stack, undoableBefore)
        expectEq(
          doc.sprites.value.some((o) => o.id === sprite.id),
          false,
          'undo removes the result',
        )
      })
    },
  )

  // -- pending variant: single redraw ---------------------------------------------------

  await assert(
    'redraw pending sprite: extract placeholder, scaled source mask, redraw provenance',
    async () => {
      const source = solidSprite('construction-redraw-src', 64, 64, 'rgb(220, 30, 30)')
      source.mask.ctx.fillStyle = 'rgba(255, 255, 255, 0.4)'
      source.mask.ctx.fillRect(0, 32, 64, 32)
      source.mask.markDirty()
      source.composite.ctx.clearRect(0, 0, 64, 64)
      source.composite.ctx.drawImage(source.content.canvas, 0, 0)
      source.composite.ctx.globalCompositeOperation = 'destination-in'
      source.composite.ctx.drawImage(source.mask.canvas, 0, 0)
      source.composite.ctx.globalCompositeOperation = 'source-over'

      await withJobFixture([source], async () => {
        const doc = useDocumentStore()
        const stack = useCommandStack()
        const jobs = useJobsStore()
        const undoableBefore = stack.stack.value.undoable.length

        // Fire the submission; its promise settles only at the terminal.
        void jobs.submitRedraw(source.id, { ...GENERATE_PARAMS })
        await settle()

        const created = doc.sprites.value.filter((o) => o.id !== source.id)
        expectEq(created.length, 1, 'exactly one sprite created')
        const sprite = created[0]
        if (!sprite) throw new Error('no pending sprite created')

        expectEq(sprite.status.kind, 'pending', 'status pending')
        const sourceIndex = doc.sprites.value.findIndex((o) => o.id === source.id)
        expectEq(
          doc.sprites.value[sourceIndex - 1]?.id,
          sprite.id,
          'redraw result directly above its source',
        )

        // Extract dims == the size contract's dims for the source aspect.
        const dims = computeDims(64, 64)
        expectEq(
          [sprite.content.width, sprite.content.height],
          [dims.width, dims.height],
          'dims == extract dims',
        )

        // Content = the extract's placeholder (the flattened clip, blurred).
        const extract = createRasterSurface(dims.width, dims.height)
        extract.ctx.drawImage(source.content.canvas, 0, 0, dims.width, dims.height)
        const expectedContent = createPlaceholderRaster(extract)
        expectBytesWithin(sprite.content, expectedContent, 1, 'content is the extract placeholder')

        // Mask = the source mask scaled to the extract dims.
        const expectedMask = createRasterSurface(dims.width, dims.height)
        expectedMask.ctx.drawImage(source.mask.canvas, 0, 0, dims.width, dims.height)
        expectBytesWithin(sprite.mask, expectedMask, 1, 'mask is the scaled source mask')

        // Composite = content through the scaled mask.
        const expectedComposite = createRasterSurface(dims.width, dims.height)
        expectedComposite.ctx.drawImage(sprite.content.canvas, 0, 0)
        expectedComposite.ctx.globalCompositeOperation = 'destination-in'
        expectedComposite.ctx.drawImage(sprite.mask.canvas, 0, 0)
        expectedComposite.ctx.globalCompositeOperation = 'source-over'
        expectBytesWithin(sprite.composite, expectedComposite, 1, 'composite = content ⊗ mask')

        // Transform: per-axis rescale of the source transform.
        expectEq(sprite.transform.x, source.transform.x, 'x kept')
        expectEq(sprite.transform.y, source.transform.y, 'y kept')
        expectEq(sprite.transform.rotation, source.transform.rotation, 'rotation kept')
        expectEq(
          sprite.transform.scaleX,
          source.transform.scaleX * (source.content.width / dims.width),
          'scaleX rescaled',
        )
        expectEq(
          sprite.transform.scaleY,
          source.transform.scaleY * (source.content.height / dims.height),
          'scaleY rescaled',
        )

        // Provenance names the source as parent with the redraw defaults.
        expectEq(
          sprite.provenance,
          {
            mode: 'redraw',
            prompt: GENERATE_PARAMS.prompt,
            model: GENERATE_PARAMS.model,
            seed: 5,
            seedMode: 'fixed',
            parentSpriteId: source.id,
            padding: 3,
            retainPercent: 25,
            effort: 6,
          },
          'redraw provenance',
        )

        await completeJob(await solidPngBytes('rgb(0, 0, 255)'))
        await until(
          () => doc.sprites.value.some((o) => o.id === sprite.id && o.status.kind === 'idle'),
          5000,
          'redraw completion',
        )
        const done = doc.sprites.value.find((o) => o.id === sprite.id)
        if (!done) throw new Error('sprite vanished')
        expectEq(done.status, { kind: 'idle' }, 'status idle after completion')
        expectEq(jobs.activeJob.value, null, 'job slot cleared')

        undoAllCommands(stack, undoableBefore)
        expectEq(
          doc.sprites.value.some((o) => o.id === sprite.id),
          false,
          'undo removes the result',
        )
      })
    },
  )

  // -- pending variant: selection-bbox redraw --------------------------------------------

  await assert(
    'selection redraw pending sprite: opaque mask, rect-fitting transform, null parent',
    async () => {
      const a = solidSprite('construction-sel-a', 32, 32, 'rgb(255, 0, 0)')
      const b = solidSprite('construction-sel-b', 32, 32, 'rgb(0, 200, 0)', { x: 16 })
      await withJobFixture([a, b], async () => {
        const doc = useDocumentStore()
        const stack = useCommandStack()
        const jobs = useJobsStore()
        const undoableBefore = stack.stack.value.undoable.length

        // Fire the submission; its promise settles only at the terminal.
        void jobs.submitSelectionBboxRedraw([a.id, b.id], { ...GENERATE_PARAMS })
        await settle()

        const created = doc.sprites.value.filter((o) => o.id !== a.id && o.id !== b.id)
        expectEq(created.length, 1, 'exactly one sprite created')
        const sprite = created[0]
        if (!sprite) throw new Error('no pending sprite created')

        expectEq(sprite.status.kind, 'pending', 'status pending')
        expectEq(doc.sprites.value.at(-1)?.id, sprite.id, 'selection result on top of the stack')

        // Selection bbox [0,0,48,32]; dims follow the size contract.
        const dims = computeDims(48, 32)
        expectEq(
          [sprite.content.width, sprite.content.height],
          [dims.width, dims.height],
          'dims == contract',
        )
        expectEq([dims.width, dims.height], [1216, 832], '48×32 aspect → 1216×832')

        expectMaskFullyOpaque(sprite.mask, 'selection mask fully opaque (fresh, nothing clipped)')

        // Transform: bbox origin, per-axis factors invert the resample, rotation 0.
        expectEq(
          sprite.transform,
          {
            x: 0,
            y: 0,
            scaleX: 48 / dims.width,
            scaleY: 32 / dims.height,
            rotation: 0,
          },
          'rect-fitting transform',
        )

        expectEq(
          sprite.provenance,
          {
            mode: 'redraw',
            prompt: GENERATE_PARAMS.prompt,
            model: GENERATE_PARAMS.model,
            seed: 5,
            seedMode: 'fixed',
            parentSpriteId: null,
            padding: 3,
            retainPercent: 25,
            effort: 6,
          },
          'selection redraw provenance has a null parent',
        )

        await completeJob(await solidPngBytes('rgb(0, 0, 255)'))
        await until(
          () => doc.sprites.value.some((o) => o.id === sprite.id && o.status.kind === 'idle'),
          5000,
          'selection redraw completion',
        )
        expectEq(jobs.activeJob.value, null, 'job slot cleared')

        undoAllCommands(stack, undoableBefore)
        expectEq(doc.sprites.value.length, 2, 'undo removes the result, sources restored')
      })
    },
  )

  logResults('canvas-sprite-construction', results)
  return results
}
