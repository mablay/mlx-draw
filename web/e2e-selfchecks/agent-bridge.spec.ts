// e2e-selfchecks/agent-bridge.spec.ts
//
// Conventional Playwright integration specs for the agent bridge's
// consumption contract and generation lifecycle. No backend: the job
// transport (fetch + WebSocket) is stubbed inside the page by reusing the
// self-check stub modules, and every app operation runs through the
// bridge's own `dispatch()` — the same in-page dynamic import the bridge
// contract prescribes.
//
//  - the consumption contract: the bridge is not attached to `window`,
//    has no server transport, and is importable in-page with
//    `apiVersion: 1` and a complete sorted catalog;
//  - the generation lifecycle through `dispatch()`: a generate dispatch
//    resolves only after the effect's terminal handling plus the attached
//    (deferred) auto-caption settle, with the `job`/`caption`/affected-id
//    outcomes and the settled revision; failure, cancellation, active
//    undo, pending delete, and redraw each settle with their truthful
//    terminal outcome; a busy submission is refused before any job exists.
//
// In-page module imports are built at runtime on purpose (the page context
// resolves them through the Vite dev server, not the Node bundler); their
// types come from the statically imported src modules.

import { expect, test } from '@playwright/test'
import type { CanvasSprite } from '@/types/canvas'
import type { AgentDispatchResult } from '@/types/agent'

/** Same shape the in-page self-check specs return. */
interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

test.describe('agent bridge integration', () => {
  test('the bridge is in-page-importable and never a browser global', async ({ page }) => {
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    const exposed = await page.evaluate(() => {
      // The consumption contract forbids any bridge global: the module name,
      // the conventional underscore-prefixed dev handle, and any export the
      // bridge module itself provides.
      const scan: string[] = []
      for (const key of Object.keys(window)) {
        const value = (window as unknown as Record<string, unknown>)[key]
        if (typeof value === 'object' && value !== null && 'apiVersion' in value) {
          scan.push(key)
        }
      }
      return {
        scan,
        hasAgentBridge: 'agentBridge' in window,
        hasDevHandle: '__agentBridge' in window,
      }
    })
    expect(exposed.hasAgentBridge, 'no window.agentBridge global').toBe(false)
    expect(exposed.hasDevHandle, 'no window.__agentBridge dev handle').toBe(false)
    expect(exposed.scan, 'no window global carries the bridge shape (apiVersion object)').toEqual(
      [],
    )

    const bridge = await page.evaluate(async () => {
      // Built at runtime on purpose: the specifiers resolve in the page, not
      // in the Node-side bundler (same pattern as the in-page runner).
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const mod = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      const catalog = mod.listActions()
      const malformed = await mod.dispatch({ type: 'sprite-delete', spriteIds: 'not-a-list' })
      return {
        apiVersion: mod.apiVersion,
        actionCount: catalog.length,
        sorted: catalog.every((row, index, all) => index === 0 || all[index - 1]!.type < row.type),
        malformedRejected: malformed.status === 'rejected',
        malformedRevision: malformed.revision,
        journalRevision: journal.documentRevision(),
      }
    })
    expect(bridge.apiVersion).toBe(1)
    expect(bridge.actionCount, 'the full action catalog is listed').toBeGreaterThan(0)
    expect(bridge.sorted, 'the catalog is sorted by type').toBe(true)
    expect(bridge.malformedRejected, 'malformed dispatch rejects in-page').toBe(true)
    expect(bridge.malformedRevision, 'the rejection stamps the live revision').toBe(
      bridge.journalRevision,
    )
  })

  test('generation lifecycle through dispatch settles fully and truthfully', async ({ page }) => {
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    const results = (await page.evaluate(async (): Promise<CheckResult[]> => {
      const outcomes: CheckResult[] = []
      const assert = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
        try {
          await fn()
          outcomes.push({ name, pass: true, actual: 'ok', expected: 'ok' })
        } catch (error) {
          outcomes.push({
            name,
            pass: false,
            actual: error instanceof Error ? error.message : String(error),
            expected: 'pass',
          })
        }
      }
      const expectEq = (actual: unknown, expected: unknown, label: string): void => {
        const a = JSON.stringify(actual) ?? String(actual)
        const e = JSON.stringify(expected) ?? String(expected)
        if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
      }

      // Built at runtime on purpose (see the contract spec above).
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const bridge = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      const { stubFetch, jsonResponse } = (await import(
        specifier('selfchecks', 'backend.spec.ts')
      )) as typeof import('@/selfchecks/backend.spec')
      const { stubWebSocket, FakeWebSocket } = (await import(
        specifier('selfchecks', 'jobs.spec.ts')
      )) as typeof import('@/selfchecks/jobs.spec')
      const { useDocumentStore } = (await import(
        specifier('composables', 'useDocumentStore.ts')
      )) as typeof import('@/composables/useDocumentStore')
      const { useJobsStore } = (await import(
        specifier('composables', 'useJobsStore.ts')
      )) as typeof import('@/composables/useJobsStore')
      const { useSessionState } = (await import(
        specifier('composables', 'useSessionState.ts')
      )) as typeof import('@/composables/useSessionState')
      const { useCommandStack } = (await import(
        specifier('composables', 'useCommandStack.ts')
      )) as typeof import('@/composables/useCommandStack')
      const { useUiPrefs } = (await import(
        specifier('composables', 'useUiPrefs.ts')
      )) as typeof import('@/composables/useUiPrefs')

      const doc = useDocumentStore()
      const jobs = useJobsStore()
      const session = useSessionState()
      const stack = useCommandStack()
      const prefs = useUiPrefs()
      const spritesSnapshot = [...doc.sprites.value]
      const selectionSnapshot = new Set(session.selectedSpriteIds.value)
      const undoableSnapshot = [...stack.stack.value.undoable]
      const redoableSnapshot = [...stack.stack.value.redoable]
      const prefsSnapshot = prefs.lastGenerationParams.value

      async function settle(rounds = 8): Promise<void> {
        for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
      }
      async function until(
        condition: () => boolean,
        timeoutMs = 5000,
        what: string,
      ): Promise<void> {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (condition()) return
          await settle(2)
        }
        throw new Error(`condition not met within ${timeoutMs}ms: ${what}`)
      }

      // --- stubbed transport (same mechanics as the in-page effects fixture) ---

      let jobPosts = 0
      let resolveCaption: ((response: Response) => void) | null = null
      const restoreFetch = stubFetch((url, init) => {
        if (url.endsWith('/caption')) {
          return new Promise<Response>((resolve) => {
            resolveCaption = resolve
          })
        }
        // Setup-check probes (GETs, re-run after a failed job) are not job posts;
        // the backend is reported unreachable so no model list is adopted.
        if (init?.method !== 'POST') return jsonResponse(503, {})
        jobPosts += 1
        return jsonResponse(200, { job_id: 'e2e-spec-job' })
      })
      const restoreWs = stubWebSocket()
      const lastWs = (): InstanceType<typeof FakeWebSocket> => {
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
      const DONE_EVENT = {
        type: 'done',
        token_counts: {
          prompt: { clip_l: 1, clip_bigg: 1 },
          negative: { clip_l: 0, clip_bigg: 0 },
        },
        step_seconds: [0.1, 0.2],
      } as const
      async function solidPngBytes(color: string): Promise<Uint8Array> {
        const canvas = document.createElement('canvas')
        canvas.width = 1
        canvas.height = 1
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('2D context unavailable')
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 1, 1)
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('png encode failed'))),
            'image/png',
          )
        })
        return new Uint8Array(await blob.arrayBuffer())
      }
      async function complete(png: Uint8Array): Promise<void> {
        lastWs().serverOpen()
        lastWs().serverText(DONE_EVENT)
        sendFrame(0x01, png)
        lastWs().serverClose()
        await settle()
      }

      // --- fixture ---------------------------------------------------------------

      function solidSprite(id: string, color: string): unknown {
        const make = (): {
          width: number
          height: number
          canvas: HTMLCanvasElement
          ctx: CanvasRenderingContext2D
          markDirty(): void
        } => {
          const canvas = document.createElement('canvas')
          canvas.width = 64
          canvas.height = 64
          const ctx = canvas.getContext('2d', { willReadFrequently: true })
          if (!ctx) throw new Error('2D context unavailable')
          return { width: 64, height: 64, canvas, ctx, markDirty() {} }
        }
        const content = make()
        content.ctx.fillStyle = color
        content.ctx.fillRect(0, 0, 64, 64)
        const mask = make()
        mask.ctx.fillStyle = 'rgb(255, 255, 255)'
        mask.ctx.fillRect(0, 0, 64, 64)
        const composite = make()
        composite.ctx.drawImage(content.canvas, 0, 0)
        return {
          id,
          name: null,
          content,
          mask,
          composite,
          transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
          opacity: 1,
          effects: { exposure: 0, contrast: 1, saturation: 1, blur: 0 },
          visible: true,
          status: { kind: 'idle' },
          provenance: null,
        }
      }
      doc.sprites.value.length = 0
      doc.addSprite(solidSprite('e2e-src', 'rgb(220, 30, 30)') as CanvasSprite)

      const GENERATE = {
        prompt: 'a red square',
        seed: 5,
        seedMode: 'fixed',
        model: 'test-model',
      } as const
      const pendingId = (): string | undefined => {
        const pending = doc.sprites.value.find((o) => o.status.kind === 'pending')
        return pending ? String(pending.id) : undefined
      }
      const statusOf = (id: string): string | undefined =>
        doc.sprites.value.find((o) => String(o.id) === id)?.status.kind
      const jobOf = (result: AgentDispatchResult): Record<string, unknown> | undefined =>
        result.job as unknown as Record<string, unknown> | undefined
      const captionOf = (result: AgentDispatchResult): Record<string, unknown> | undefined =>
        result.caption as unknown as Record<string, unknown> | undefined
      const submitGenerate = (): Promise<AgentDispatchResult> =>
        bridge.dispatch({ type: 'job-generate', spriteId: 'e2e-src', params: { ...GENERATE } })
      const cancelActive = async (label: string, detached: boolean): Promise<void> => {
        // The runtime defers its cancel send until the stream opens — open
        // it first so the request actually goes out.
        lastWs().serverOpen()
        const cancelling = bridge.dispatch({ type: 'job-cancel-active' })
        await settle()
        expectEq(lastWs().sent, ['{"cancel": true}'], `${label}: cancel requested once`)
        lastWs().serverText({ type: 'cancelled' })
        const result = await cancelling
        expectEq(result.status, 'applied', `${label}: cancel applied`)
        expectEq(jobOf(result)?.terminal, 'cancelled', `${label}: cancelled terminal`)
        expectEq(jobOf(result)?.detached, detached, `${label}: detached flag`)
      }

      try {
        // -- generate: fully settling, deferred caption -----------------------

        await assert(
          'generate dispatch resolves only after terminal handling and the deferred caption',
          async () => {
            let resolved: AgentDispatchResult | null = null
            const dispatched = submitGenerate().then((r) => {
              resolved = r
              return r
            })
            await until(() => pendingId() !== undefined, 5000, 'pending sprite created')
            const jobId = jobs.activeJob.value?.id
            const pending = pendingId() as string
            expectEq(resolved, null, 'dispatch pending while the job runs')
            expectEq(jobs.generationBusy.value, true, 'busy while the job runs')

            await complete(await solidPngBytes('rgb(0, 0, 255)'))
            expectEq(statusOf(pending), 'idle', 'terminal handled: the result sprite is idle')
            expectEq(jobs.activeJob.value, null, 'UI terminal signal fired at the latch')
            expectEq(resolved, null, 'dispatch still pending on the deferred caption')

            resolveCaption!(jsonResponse(200, { caption: 'A blue square' }))
            const result = await dispatched
            expectEq(resolved !== null, true, 'dispatch resolved after the caption')
            expectEq(result.status, 'applied', 'applied')
            expectEq(
              jobOf(result),
              {
                jobId: String(jobId),
                spriteId: pending,
                terminal: 'completed',
                detached: false,
              },
              'job outcome',
            )
            expectEq(
              captionOf(result),
              { outcome: 'applied', name: 'A blue square' },
              'caption outcome',
            )
            expectEq(
              (result.affectedSpriteIds ?? []).map(String),
              [pending],
              'created sprite id reported',
            )
            expectEq(
              journal.documentRevision(),
              result.revision,
              'settled revision is the live one',
            )
          },
        )

        // -- failure ---------------------------------------------------------

        await assert(
          'a failed job settles with terminal failed and no caption outcome',
          async () => {
            const dispatched = submitGenerate()
            await settle()
            if (!pendingId()) throw new Error('no pending sprite')
            lastWs().serverOpen()
            lastWs().serverText({ type: 'error', code: 'network', message: 'down' })
            const result = await dispatched
            expectEq(result.status, 'applied', 'the job outcome is reported, not a rejection')
            expectEq(jobOf(result)?.terminal, 'failed', 'failed terminal')
            expectEq(jobOf(result)?.detached, false, 'not detached')
            expectEq(captionOf(result), undefined, 'no caption outcome for a failed job')
          },
        )

        // -- busy refusal ------------------------------------------------------

        await assert('a busy submission is refused before any job exists', async () => {
          const postsBefore = jobPosts
          const first = submitGenerate()
          await settle()
          if (!pendingId()) throw new Error('no pending sprite')
          lastWs().serverOpen()
          const busy = await submitGenerate()
          expectEq(busy.status, 'rejected', 'busy submission rejected')
          expectEq(jobPosts, postsBefore + 1, 'the refusal submitted no job')
          await cancelActive('busy refusal', false)
          const firstResult = await first
          expectEq(jobOf(firstResult)?.terminal, 'cancelled', 'the first job cancelled')
        })

        // -- cancel ------------------------------------------------------------

        await assert('job-cancel-active settles with the cancelled terminal', async () => {
          const first = submitGenerate()
          await settle()
          if (!pendingId()) throw new Error('no pending sprite')
          await cancelActive('cancel', false)
          const firstResult = await first
          expectEq(jobOf(firstResult)?.terminal, 'cancelled', 'the cancelled job settled')
        })

        // -- active undo -------------------------------------------------------

        await assert('active undo detaches the job and settles with its terminal', async () => {
          const first = submitGenerate()
          await settle()
          const pending = pendingId()
          if (!pending) throw new Error('no pending sprite')
          lastWs().serverOpen()
          const undoing = bridge.dispatch({ type: 'history-undo' })
          await settle()
          expectEq(statusOf(pending), undefined, 'undo removed the pending sprite')
          expectEq(jobs.activeJob.value !== null, true, 'slot held until the terminal')
          expectEq(lastWs().sent, ['{"cancel": true}'], 'undo requested cancellation')
          lastWs().serverText({ type: 'cancelled' })
          const result = await undoing
          expectEq(result.status, 'applied', 'undo applied')
          expectEq(jobOf(result)?.terminal, 'cancelled', 'detached terminal')
          expectEq(jobOf(result)?.detached, true, 'detached flag')
          expectEq(captionOf(result), undefined, 'detached jobs never caption')
          const firstResult = await first
          expectEq(jobOf(firstResult)?.terminal, 'cancelled', 'the detached job settled')
        })

        // -- pending delete -----------------------------------------------------

        await assert(
          'deleting a pending sprite detaches the job and settles with its terminal',
          async () => {
            const first = submitGenerate()
            await settle()
            const pending = pendingId()
            if (!pending) throw new Error('no pending sprite')
            lastWs().serverOpen()
            const deleting = bridge.dispatch({ type: 'sprite-delete', spriteIds: [pending] })
            await settle()
            expectEq(lastWs().sent, ['{"cancel": true}'], 'delete requested cancellation')
            lastWs().serverText({ type: 'cancelled' })
            const result = await deleting
            expectEq(result.status, 'applied', 'delete applied')
            expectEq(jobOf(result)?.terminal, 'cancelled', 'detached terminal')
            expectEq(jobOf(result)?.detached, true, 'detached flag')
            const firstResult = await first
            expectEq(jobOf(firstResult)?.terminal, 'cancelled', 'the detached job settled')
          },
        )

        // -- redraw -------------------------------------------------------------

        await assert(
          'redraw dispatch settles with the completed terminal and the created id',
          async () => {
            const dispatched = bridge.dispatch({
              type: 'job-redraw',
              spriteIds: ['e2e-src'],
              params: { ...GENERATE, paddingPercent: 3, retainPercent: 25 },
            })
            await until(() => pendingId() !== undefined, 5000, 'redraw pending sprite after encode')
            const pending = pendingId() as string
            const jobId = jobs.activeJob.value?.id
            await complete(await solidPngBytes('rgb(0, 0, 255)'))
            resolveCaption!(jsonResponse(200, { caption: 'Redrawn' }))
            const result = await dispatched
            expectEq(result.status, 'applied', 'redraw applied')
            expectEq(jobOf(result)?.terminal, 'completed', 'completed terminal')
            expectEq(jobOf(result)?.detached, false, 'not detached')
            expectEq(String(jobOf(result)?.jobId), String(jobId), 'the job id reported')
            expectEq(
              String(jobOf(result)?.spriteId),
              pending,
              'the created sprite id in the job outcome',
            )
            expectEq(captionOf(result)?.outcome, 'applied', 'attached caption outcome')
          },
        )

        expectEq(jobPosts, 7, 'exactly one POST per actual submission across the lifecycle')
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
        prefs.lastGenerationParams.value = prefsSnapshot
        restoreWs()
        restoreFetch()
      }

      return outcomes
    })) as CheckResult[]

    const failures = results.filter((result) => !result.pass)
    const details = results
      .map(
        (result) =>
          `${result.pass ? 'ok ' : 'FAIL'} ${result.name}\n    actual: ${result.actual}\n    expected: ${result.expected}`,
      )
      .join('\n  ')
    expect(
      failures,
      `every bridge lifecycle check must pass (failures: ${failures.length})\n  ${details}`,
    ).toEqual([])
  })
})
