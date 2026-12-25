// src/selfchecks/eyedropper.spec.ts
//
// Dev-only self-check for the hold-`w` eyedropper gesture.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It runs against the real window key listeners attached by App.vue
// (useEyedropperGesture) and the real stores. Sampling is exercised against
// a hand-rolled stage double whose world canvas is painted directly: a real
// Konva stage is non-deterministic here (its scheduled layer draws clear a
// directly-painted backing bitmap), while the double exercises exactly the
// code under test — the client→bitmap mapping through the pixel ratio, the
// bounds and alpha gates, and the click-into-color-pref wiring in the brush
// tool's paint binding. Live-app integration (real world canvas, real
// sprites) is verified by sampling the running app's seed sprites: each
// returns its own fill color and empty canvas returns null. It
// snapshot-and-restores everything it touches (active tool, brush color
// pref, confirm-modal flag, eyedropper armed flag) — no wipe.
// Asserts: gesture arming gates (brush tool only, no modifiers, not in
// editable targets, blocked by the confirm modal), keyup / tool-switch /
// window-blur disarm, the repeat-keydown guard, sampling maps a client
// point through the canvas pixel ratio to the right composited pixel,
// out-of-bounds and transparent samples return null (color kept), hex
// conversion, and the brush tool's paint binding downgrading to a sampler
// while armed (color written into the pref, no paint session, no command).
// The magnifier's on-screen rendering is presentation-only and covered by
// the manual walkthrough, not here.

import { nextTick } from 'vue'
import type Konva from 'konva'
import type { CanvasSprite, SpriteId } from '@/types/canvas'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import { brushTool } from '@/tools/brush-tool'
import { pixelToHex, sampleCompositedPixel } from '@/tools/eyedropper'
import { useConfirmStore } from '@/composables/useConfirmStore'
import { useCommandStack } from '@/composables/useCommandStack'
import { useEyedropperGesture } from '@/composables/useEyedropperGesture'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { PointerSessionContext } from '@/types/tool'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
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

let testCounter = 0

function makeTestSprite(label: string): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(64, 64)
  triplet.content.ctx.fillStyle = '#888888'
  triplet.content.ctx.fillRect(0, 0, 64, 64)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  testCounter++
  return {
    id: `eyedrop-spec-${label}-${testCounter}` as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: identityTransform(),
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  }
}

interface KeyInit {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  repeat?: boolean
}

function keydown(target: EventTarget, init: KeyInit): boolean {
  const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

function keyup(target: EventTarget, init: KeyInit): boolean {
  const event = new KeyboardEvent('keyup', { ...init, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

interface StageFixture {
  stage: Konva.Stage
  container: HTMLDivElement
  dispose(): void
}

/**
 * A stage double shaped like the surface `sampleCompositedPixel` consumes:
 * `findOne('.world-layer')` → `{ getCanvas }` → a Konva-Canvas-shaped scene
 * (`_canvas`, `getPixelRatio`) plus `container()` → a positioned div. A
 * fixed pixel ratio of 2 keeps the mapping asserts device-independent.
 */
function makeStageFixture(): StageFixture {
  const container = document.createElement('div')
  container.style.position = 'fixed'
  container.style.left = '40px'
  container.style.top = '40px'
  container.style.width = '200px'
  container.style.height = '100px'
  document.body.appendChild(container)

  const canvas = document.createElement('canvas')
  canvas.width = 400
  canvas.height = 200
  const scene = {
    _canvas: canvas,
    getPixelRatio: () => 2,
  }
  const world = { getCanvas: () => scene }
  const double = {
    findOne: (selector: string) => (selector === '.world-layer' ? world : null),
    container: () => container,
    // No sprite nodes: the brush target resolver finds nothing to paint.
    getIntersection: () => null,
  }
  // Double-cast through unknown: the double structurally satisfies the
  // members the sampling path and the brush target resolver touch, without standing up Konva's
  // asynchronously-scheduled draw cycle (which would clear a directly
  // painted backing bitmap non-deterministically).
  return {
    stage: double as unknown as Konva.Stage,
    container,
    dispose() {
      container.remove()
    },
  }
}

/** Paint a solid rect into the fixture's world canvas at CSS-space coordinates (ratio 2). */
function paintRect(
  fixture: StageFixture,
  cssX: number,
  cssY: number,
  cssW: number,
  cssH: number,
  color: string,
): void {
  const scene = (
    fixture.stage.findOne('.world-layer') as unknown as {
      getCanvas: () => { _canvas: HTMLCanvasElement }
    }
  ).getCanvas()
  const ctx = scene._canvas.getContext('2d')
  if (!ctx) throw new Error('world canvas has no 2d context')
  ctx.fillStyle = color
  ctx.fillRect(cssX * 2, cssY * 2, cssW * 2, cssH * 2)
}

function clientPoint(
  fixture: StageFixture,
  cssX: number,
  cssY: number,
): { clientX: number; clientY: number } {
  const rect = fixture.container.getBoundingClientRect()
  return { clientX: rect.left + cssX, clientY: rect.top + cssY }
}

export async function runEyedropperSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const session = useSessionState()
  const prefs = useUiPrefs()

  // The gesture wiring is attached by App.vue; calling again is a guarded
  // no-op, so the fixture also works before mount / standalone.
  useEyedropperGesture()

  const toolSnapshot = session.activeTool.value
  const colorSnapshot = prefs.lastBrushColor.value
  const armedSnapshot = session.eyedropperActive.value
  const confirmStateSnapshot = useConfirmStore().state.open

  function restore(): void {
    session.setActiveTool(toolSnapshot)
    prefs.lastBrushColor.value = colorSnapshot
    session.eyedropperActive.value = armedSnapshot
    useConfirmStore().state.open = confirmStateSnapshot
  }

  try {
    // -- gesture arming gates ------------------------------------------------

    // Every gesture test below disarms + closes the modal in its own
    // finally: an assert failure must not leak armed/modal state into the
    // next test (a stuck-open modal would block every later arming assert).
    await assert('hold-w arms only with the brush tool active', () => {
      try {
        session.setActiveTool('select')
        expectEq(keydown(window, { key: 'w' }), false, 'w on select tool does not preventDefault')
        expectEq(session.eyedropperActive.value, false, 'w on select tool does not arm')
        session.setActiveTool('brush')
        expectEq(keydown(window, { key: 'w' }), true, 'w on brush tool matches and preventDefaults')
        expectEq(session.eyedropperActive.value, true, 'w on brush tool arms the gesture')
        expectEq(keyup(window, { key: 'w' }), false, 'keyup does not preventDefault')
        expectEq(session.eyedropperActive.value, false, 'keyup disarms the gesture')
      } finally {
        keyup(window, { key: 'w' })
        session.eyedropperActive.value = false
      }
    })

    await assert('auto-repeat keydowns are ignored while the gesture is armed', () => {
      try {
        session.setActiveTool('brush')
        keydown(window, { key: 'w' })
        expectEq(session.eyedropperActive.value, true, 'initial keydown armed the gesture')
        expectEq(
          keydown(window, { key: 'w', repeat: true }),
          false,
          'repeat keydown does not preventDefault',
        )
        expectEq(session.eyedropperActive.value, true, 'repeat keydown leaves the gesture armed')
        expectEq(
          keydown(window, { key: 'w' }),
          false,
          'non-repeat keydown while armed is ignored too',
        )
        expectEq(session.eyedropperActive.value, true, 'still armed — the gesture keys on keyup')
        keyup(window, { key: 'w' })
        expectEq(session.eyedropperActive.value, false, 'single keyup disarms')
      } finally {
        keyup(window, { key: 'w' })
        session.eyedropperActive.value = false
      }
    })

    await assert('modifier-held w does not arm', () => {
      try {
        session.setActiveTool('brush')
        expectEq(keydown(window, { key: 'w', metaKey: true }), false, 'meta+w does not match')
        expectEq(keydown(window, { key: 'w', altKey: true }), false, 'alt+w does not match')
        expectEq(session.eyedropperActive.value, false, 'modified w does not arm')
      } finally {
        session.eyedropperActive.value = false
      }
    })

    await assert('editable targets keep native text editing (w types, gesture stays off)', () => {
      const textarea = document.createElement('textarea')
      document.body.appendChild(textarea)
      try {
        textarea.focus()
        session.setActiveTool('brush')
        expectEq(keydown(textarea, { key: 'w' }), false, 'w in a focused textarea is not hijacked')
        expectEq(session.eyedropperActive.value, false, 'w in a textarea does not arm')
      } finally {
        textarea.remove()
        session.eyedropperActive.value = false
      }
    })

    await assert('the destructive confirm modal blocks arming', () => {
      try {
        session.setActiveTool('brush')
        useConfirmStore().state.open = true
        expectEq(keydown(window, { key: 'w' }), false, 'w under the modal does not match')
        expectEq(session.eyedropperActive.value, false, 'w under the modal does not arm')
        useConfirmStore().state.open = false
        expectEq(keydown(window, { key: 'w' }), true, 'w matches again once the modal is gone')
        expectEq(session.eyedropperActive.value, true, 'arming works after the modal closes')
      } finally {
        useConfirmStore().state.open = false
        keyup(window, { key: 'w' })
        session.eyedropperActive.value = false
      }
    })

    await assert('a tool switch disarms mid-hold', async () => {
      try {
        session.setActiveTool('brush')
        keydown(window, { key: 'w' })
        expectEq(session.eyedropperActive.value, true, 'armed before the switch')
        session.setActiveTool('select')
        await nextTick()
        expectEq(session.eyedropperActive.value, false, 'tool switch disarmed the gesture')
      } finally {
        session.setActiveTool('brush')
        keyup(window, { key: 'w' })
        session.eyedropperActive.value = false
      }
    })

    await assert('window blur disarms mid-hold', () => {
      try {
        session.setActiveTool('brush')
        keydown(window, { key: 'w' })
        expectEq(session.eyedropperActive.value, true, 'armed before the blur')
        window.dispatchEvent(new Event('blur'))
        expectEq(session.eyedropperActive.value, false, 'window blur disarmed the gesture')
      } finally {
        keyup(window, { key: 'w' })
        session.eyedropperActive.value = false
      }
    })

    // -- sampling ------------------------------------------------------------

    await assert(
      'sampling maps the client point through the pixel ratio to the composited pixel',
      () => {
        const fixture = makeStageFixture()
        try {
          paintRect(fixture, 10, 10, 40, 40, '#ff0000')
          paintRect(fixture, 60, 10, 40, 40, '#00ff00')
          // Overlap: green painted last, so the composited pixel under
          // (30, 20) is green — stack order as rendered.
          paintRect(fixture, 25, 5, 40, 40, '#00ff00')

          const red = clientPoint(fixture, 15, 15)
          expectEq(
            pixelToHex(
              sampleCompositedPixel(fixture.stage, red.clientX, red.clientY) ?? {
                r: 1,
                g: 2,
                b: 3,
              },
            ),
            '#ff0000',
            'red region samples as #ff0000',
          )
          const green = clientPoint(fixture, 80, 30)
          expectEq(
            pixelToHex(
              sampleCompositedPixel(fixture.stage, green.clientX, green.clientY) ?? {
                r: 1,
                g: 2,
                b: 3,
              },
            ),
            '#00ff00',
            'green region samples as #00ff00',
          )

          const empty = clientPoint(fixture, 180, 90)
          expectEq(
            sampleCompositedPixel(fixture.stage, empty.clientX, empty.clientY),
            null,
            'transparent region samples as null (color kept)',
          )
          const outside = clientPoint(fixture, 220, 50)
          expectEq(
            sampleCompositedPixel(fixture.stage, outside.clientX, outside.clientY),
            null,
            'point outside the world canvas samples as null',
          )
          expectEq(pixelToHex({ r: 18, g: 52, b: 86 }), '#123456', 'hex conversion')
        } finally {
          fixture.dispose()
        }
      },
    )

    // -- brush tool click wiring ----------------------------------------------

    await assert(
      'armed brush pointerdown samples into the color pref without painting',
      async () => {
        const fixture = makeStageFixture()
        const stack = useCommandStack()
        try {
          const commandsBefore = stack.stack.value.undoable.length
          paintRect(fixture, 10, 10, 40, 40, '#3366ff')
          const at = clientPoint(fixture, 20, 20)
          const ctx: PointerSessionContext = {
            event: new PointerEvent('pointerdown', {
              clientX: at.clientX,
              clientY: at.clientY,
              bubbles: true,
            }),
            kind: 'click',
            target: 'sprite',
            modifiers: [],
            targetId: makeTestSprite('sample-target').id,
            worldPoint: { x: 20, y: 20 },
            stage: fixture.stage,
          }
          const paintBinding = brushTool.bindings[0]!
          // The setup write settles FIRST (one writer per flush cycle): the
          // handler reads through its own fresh useUiPrefs() instance, and
          // an unsettled fixture write would flush after it and clobber the
          // sampled color via VueUse's same-tab storage sync.
          prefs.lastBrushColor.value = '#ffffff'
          await nextTick()
          session.eyedropperActive.value = true
          expectEq(paintBinding.handler(ctx), undefined, 'no paint session starts while armed')
          // The handler's write settles the same way before the assert reads
          // it — through a FRESH useUiPrefs(), the same pattern the hotkeys
          // spec uses after a pref write.
          await nextTick()
          expectEq(
            useUiPrefs().lastBrushColor.value,
            '#3366ff',
            'sampled pixel written into the pref',
          )
          expectEq(
            stack.stack.value.undoable.length,
            commandsBefore,
            'no command pushed by a sampling click',
          )

          // Transparent point: the pref keeps its previous color.
          prefs.lastBrushColor.value = '#ffffff'
          await nextTick()
          const emptyAt = clientPoint(fixture, 190, 90)
          const emptyCtx: PointerSessionContext = {
            ...ctx,
            event: new PointerEvent('pointerdown', {
              clientX: emptyAt.clientX,
              clientY: emptyAt.clientY,
              bubbles: true,
            }),
          }
          expectEq(
            paintBinding.handler(emptyCtx),
            undefined,
            'empty-canvas click still starts nothing',
          )
          await nextTick()
          expectEq(
            useUiPrefs().lastBrushColor.value,
            '#ffffff',
            'transparent sample keeps the current color',
          )

          // Disarmed: the binding is back to painting (a session shape — the
          // double stage has no sprite nodes, so no paint target resolves and
          // the handler returns void; the key point is the color pref is untouched).
          session.eyedropperActive.value = false
          expectEq(
            paintBinding.handler(ctx),
            undefined,
            'disarmed paint binding starts no session here',
          )
          await nextTick()
          expectEq(
            useUiPrefs().lastBrushColor.value,
            '#ffffff',
            'disarmed click does not touch the color pref',
          )
        } finally {
          session.eyedropperActive.value = false
          fixture.dispose()
        }
      },
    )
  } finally {
    restore()
    keyup(window, { key: 'w' })
    // Let the deferred localStorage writes of restore() settle before
    // handing control back.
    await nextTick()
  }

  logResults('eyedropper', results)
  return results
}
