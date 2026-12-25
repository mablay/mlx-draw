// src/selfchecks/agent-describe.spec.ts
//
// Agent-bridge describe-capture self-check: `describeCapture` rides the
// existing capture implementation (fitted-document/sprite/region only —
// the stage form rejects) and the app's own `/describe` transport, stubbed
// here so no real VLM is ever hit. Proves the question/answer/model-identity
// pass-through, the raw-capture hash equal to `capture()`'s own result for
// the same spec, a deterministic VLM-input hash matching an independently
// computed white composite and differing from the raw hash (captured
// rasters are transparent where nothing is drawn), the transport payload's
// PNG data-URL + echoed question, structured rejections for backend error
// envelopes, legacy responses without model identity, an aborted hanging
// request (short injected timeout), malformed specs/questions, stage
// specs, and unknown sprite ids — with no document mutation, no revision
// advance, and a raster-free snapshot.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import type { CheckResult } from './sizes.spec'
import { jsonResponse, stubFetch } from './backend.spec'
import type {
  AgentCaptureOutcome,
  AgentCaptureResult,
  AgentDescribeCaptureOutcome,
  AgentDescribeCaptureResult,
} from '@/types/agent'
import type { CanvasSprite, RasterSurface, SpriteId } from '@/types/canvas'
import { capture, describeCapture, snapshot } from '@/application/agentBridge'
import { documentRevision } from '@/application/journal'
import { flattenDocumentFitted } from '@/canvas/render'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

// --- shared helpers ---------------------------------------------------------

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

/** Independent SHA-256 over a surface's raw RGBA bytes (row-major from (0,0)). */
async function sha256Hex(surface: RasterSurface): Promise<string> {
  const data = surface.ctx.getImageData(0, 0, surface.width, surface.height).data
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** The describe implementation's VLM input, recomputed independently: white canvas + the raster. */
function whiteComposite(source: RasterSurface): RasterSurface {
  const canvas = document.createElement('canvas')
  canvas.width = source.width
  canvas.height = source.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D context unavailable')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source.canvas, 0, 0)
  return { width: canvas.width, height: canvas.height, canvas, ctx, markDirty() {} }
}

function expectCaptureOk(outcome: AgentCaptureOutcome, label: string): AgentCaptureResult {
  if (!outcome.ok) {
    throw new Error(`${label}: expected a successful capture, got rejection: ${outcome.error}`)
  }
  return outcome
}

function expectDescribeOk(
  outcome: AgentDescribeCaptureOutcome,
  label: string,
): AgentDescribeCaptureResult {
  if (!outcome.ok) {
    throw new Error(`${label}: expected a successful describe, got rejection: ${outcome.error}`)
  }
  return outcome
}

/** A `/describe` stub that answers the agent bridge's strict metadata envelope. */
function stubDescribe(
  body: Record<string, unknown>,
  capture?: (requestBody: { image?: string; question?: string }) => void,
): () => void {
  return stubFetch((url, init) => {
    if (url.endsWith('/describe')) {
      capture?.(JSON.parse(String(init?.body ?? '{}')))
      return jsonResponse(200, body)
    }
    return jsonResponse(404, { error: { code: 'not_found', message: `unexpected ${url}` } })
  })
}

// --- fixture ----------------------------------------------------------------

const RED_ID = 'describe-red'
const BLUE_ID = 'describe-blue'

/** Two known sprites: opaque red 64×64 at the origin, opaque blue 64×64 at (200, 40). */
function fixtureSprites(): CanvasSprite[] {
  return [
    solidSprite(RED_ID, 64, 64, 'rgb(255, 0, 0)'),
    solidSprite(BLUE_ID, 64, 64, 'rgb(0, 80, 255)', { x: 200, y: 40 }),
  ]
}

/**
 * Isolate the live document to the fixture sprites for the duration of
 * `run`, snapshotting sprites/selection/stacks and restoring them after —
 * the same isolation pattern as the capture self-check.
 */
async function withDescribeFixture(run: () => Promise<void>): Promise<void> {
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  doc.sprites.value.length = 0
  for (const sprite of fixtureSprites()) doc.addSprite(sprite)
  try {
    await run()
  } finally {
    while (stack.stack.value.undoable.length > undoableSnapshot.length) stack.undo()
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
  }
}

// --- the check ----------------------------------------------------------------

export async function runAgentDescribeSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  await withDescribeFixture(async () => {
    const doc = useDocumentStore()
    const document = doc.document.value

    // -- pass-through + hash consistency ---------------------------------------

    await assert(
      "fitted describe: question/answer/model identity pass through, raw hash equals capture()'s own, transport carries the PNG data-URL and the echoed question",
      async () => {
        const transport: { body: { image?: string; question?: string } | null } = { body: null }
        const restore = stubDescribe(
          {
            answer: 'a red square left of a blue square',
            model: 'mlx-community/Qwen3.5-2B-4bit',
            revision: '5d6c926f44e26b07957b0dd315bbedcb4c17a5fe',
          },
          (requestBody) => {
            transport.body = requestBody
          },
        )
        try {
          const raw = expectCaptureOk(await capture({ kind: 'document-fitted' }), 'raw fitted')
          const described = expectDescribeOk(
            await describeCapture({ kind: 'document-fitted' }, 'What is drawn?'),
            'fitted describe',
          )
          expectEq(described.kind, 'document-fitted', 'kind echo')
          expectEq(described.question, 'What is drawn?', 'question echo')
          expectEq(
            described.answer,
            'a red square left of a blue square',
            'raw answer passes through untouched',
          )
          expectEq(
            described.model,
            'mlx-community/Qwen3.5-2B-4bit',
            'model identity passes through',
          )
          expectEq(
            described.modelRevision,
            '5d6c926f44e26b07957b0dd315bbedcb4c17a5fe',
            'model revision passes through',
          )
          expectEq(
            [described.width, described.height],
            [raw.width, raw.height],
            'dims match capture()',
          )
          expectEq(described.revision, raw.revision, 'revision stamp matches capture()')
          expectEq(described.eventSequence, raw.eventSequence, 'event sequence matches capture()')
          expectEq(described.sha256, raw.sha256, 'raw hash == capture() hash for the same spec')
          if (described.vlmInputSha256 === described.sha256) {
            throw new Error('VLM-input hash equals the raw hash — the white composite is missing')
          }
          if (!described.vlmInputSha256) throw new Error('VLM-input hash missing')
          expectEq(transport.body?.question, 'What is drawn?', 'transport echoes the question')
          const image = transport.body?.image ?? ''
          if (!image.startsWith('data:image/png;base64,iVBORw0KG')) {
            throw new Error(`transport image is not a PNG data-URL: ${image.slice(0, 40)}`)
          }
        } finally {
          restore()
        }
      },
    )

    await assert(
      'the VLM-input hash is deterministic and equals an independently computed white composite',
      async () => {
        const restore = stubDescribe({ answer: 'x', model: 'm', revision: 'r' })
        try {
          const first = expectDescribeOk(
            await describeCapture({ kind: 'document-fitted' }, 'q'),
            'first fitted describe',
          )
          const second = expectDescribeOk(
            await describeCapture({ kind: 'document-fitted' }, 'q'),
            'second fitted describe',
          )
          expectEq(second.vlmInputSha256, first.vlmInputSha256, 'deterministic VLM-input hash')

          const independent = whiteComposite(flattenDocumentFitted(document))
          expectEq(
            [independent.width, independent.height],
            [first.width, first.height],
            'independent composite dims match',
          )
          expectEq(
            first.vlmInputSha256,
            await sha256Hex(independent),
            'VLM-input hash == independent white composite',
          )
        } finally {
          restore()
        }
      },
    )

    await assert(
      'sprite describe: kind, dims, and raw hash pass through for the sprite form',
      async () => {
        const restore = stubDescribe({ answer: 'blue square', model: 'm', revision: 'r' })
        try {
          const raw = expectCaptureOk(
            await capture({ kind: 'sprite', spriteId: BLUE_ID }),
            'raw sprite',
          )
          const described = expectDescribeOk(
            await describeCapture({ kind: 'sprite', spriteId: BLUE_ID }, 'q'),
            'sprite describe',
          )
          expectEq(described.kind, 'sprite', 'sprite kind echo')
          expectEq([described.width, described.height], [raw.width, raw.height], 'native dims')
          expectEq(described.sha256, raw.sha256, 'raw hash == sprite capture hash')
        } finally {
          restore()
        }
      },
    )

    // -- structured backend failures ---------------------------------------------

    await assert('a backend error envelope resolves to a structured rejection', async () => {
      const restore = stubFetch((url) =>
        url.endsWith('/describe')
          ? jsonResponse(503, { error: { code: 'vlm_unavailable', message: 'load failed' } })
          : jsonResponse(404, { error: { code: 'not_found', message: `unexpected ${url}` } }),
      )
      try {
        const outcome = await describeCapture({ kind: 'document-fitted' }, 'q')
        if (outcome.ok) throw new Error('expected a structured rejection')
        if (!outcome.error.includes('vlm_unavailable')) {
          throw new Error(`rejection should carry the backend code: ${outcome.error}`)
        }
      } finally {
        restore()
      }
    })

    await assert(
      'a response without the model identity resolves to a structured rejection',
      async () => {
        const restore = stubDescribe({ answer: 'legacy answer' })
        try {
          const outcome = await describeCapture({ kind: 'document-fitted' }, 'q')
          if (outcome.ok) throw new Error('expected a structured rejection')
          if (!/model/.test(outcome.error)) {
            throw new Error(`rejection should name the missing metadata: ${outcome.error}`)
          }
        } finally {
          restore()
        }
      },
    )

    await assert(
      'a hanging request aborts through the guard into a structured rejection',
      async () => {
        const restore = stubFetch((url, init) => {
          if (!url.endsWith('/describe')) {
            return jsonResponse(404, {
              error: { code: 'not_found', message: `unexpected ${url}` },
            })
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The request was aborted', 'AbortError')),
            )
          })
        })
        try {
          const started = performance.now()
          const outcome = await describeCapture({ kind: 'document-fitted' }, 'q', {
            timeoutMs: 50,
          })
          if (outcome.ok) throw new Error('the hanging request resolved to success')
          if (outcome.error.length === 0) throw new Error('the rejection carries no error')
          if (performance.now() - started > 5000)
            throw new Error('the guard did not abort promptly')
        } finally {
          restore()
        }
      },
    )

    // -- structured input rejections (no transport involved) ----------------------

    await assert(
      'malformed specs/questions, stage specs, and unknown ids reject structured without mutation',
      async () => {
        const revisionBefore = documentRevision()
        const expectRejected = async (
          label: string,
          spec: unknown,
          question: unknown,
          expectIssues = false,
        ): Promise<void> => {
          const outcome = await describeCapture(spec, question)
          if (outcome.ok) throw new Error(`${label}: expected a structured rejection`)
          if (outcome.error.length === 0) throw new Error(`${label}: rejection carries no error`)
          if (expectIssues && !outcome.issues) throw new Error(`${label}: missing issues`)
        }

        await expectRejected('malformed spec', { kind: 'nope' }, 'q', true)
        await expectRejected('non-object spec', 'document-fitted', 'q')
        await expectRejected(
          'unknown sprite id',
          { kind: 'sprite', spriteId: 'describe-ghost' },
          'q',
        )
        await expectRejected(
          'zero-width region',
          { kind: 'region', rect: { x: 0, y: 0, width: 0, height: 10 } },
          'q',
        )
        await expectRejected('empty question', { kind: 'document-fitted' }, '')
        await expectRejected('non-string question', { kind: 'document-fitted' }, 42)

        const stage = await describeCapture({ kind: 'stage' }, 'q')
        if (stage.ok) throw new Error('stage spec: expected a structured rejection')
        if (!stage.error.includes('stage')) {
          throw new Error(`stage rejection should say why: ${stage.error}`)
        }

        expectEq(documentRevision(), revisionBefore, 'rejected describes advance no revision')
        expectEq(doc.sprites.value.length, 2, 'rejected describes mutate no sprites')
        expectEq(snapshot().invariantViolations, [], 'document stays invariant-clean')
      },
    )

    // -- non-mutation on success --------------------------------------------------

    await assert('a successful describe mutates nothing and advances no revision', async () => {
      const revisionBefore = documentRevision()
      const restore = stubDescribe({ answer: 'a', model: 'm', revision: 'r' })
      try {
        const described = expectDescribeOk(
          await describeCapture(
            { kind: 'region', rect: { x: 0, y: 0, width: 128, height: 64 } },
            'q',
          ),
          'region describe',
        )
        expectEq(described.kind, 'region', 'region kind echo')
      } finally {
        restore()
      }
      expectEq(documentRevision(), revisionBefore, 'describe advances no revision')
      expectEq(doc.sprites.value.length, 2, 'sprites untouched')
      expectEq(snapshot().invariantViolations, [], 'document stays invariant-clean')
    })

    // -- snapshot stays raster-free ------------------------------------------------

    await assert('snapshot() stays raster-free', () => {
      const serialized = JSON.stringify(snapshot()) ?? ''
      if (serialized.includes('base64')) throw new Error('snapshot carries a base64 payload')
      if (serialized.toLowerCase().includes('sha256'))
        throw new Error('snapshot carries hash fields')
    })
  })

  logResults('agent-describe', results)
  return results
}
