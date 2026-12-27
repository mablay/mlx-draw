// src/selfchecks/turn-3d.spec.ts
//
// Dev-only self-check for 3D Turn (@doc docs/turn-3d.md), needing no backend.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// `fetch` is stubbed with synthetic geometry: a plane, and a plane with a
// step in depth plus an alpha cut-out. Everything else is real — the mesh,
// the WebGL render, the `turn-sprite-3d` action, the command stack. Asserts:
//  - an identity-pose commit equals the source composite within ±1 per channel,
//  - a source above one megapixel commits at about 1 MP in the same place,
//  - a yaw of 20° on the plane matches the analytic homography at sampled pixels,
//  - cells flagged transparent never render, holes mode leaves cut cells open
//    and stretch mode bridges them,
//  - undo restores the source byte-exactly with its order, group and selection,
//  - the session reaches `turning`, renders a transient view, and Esc tears it
//    down once,
//  - an orbit drag returns to its starting pose with the pointer, whatever its
//    path, and never rolls the object within the screen plane,
//  - drags follow the screen when the sprite is rotated or flipped on the canvas.

import { nextTick } from 'vue'
import { Vector3 } from 'three'
import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import { decodeGeometry } from '@/backend/geometry'
import { buildTurnMesh, poseRotation } from '@/canvas/turn-mesh'
import type { CanvasSprite, SpriteId } from '@/types/canvas'
import type { TurnPosePayload } from '@/types/action'
import { dispatchAction } from '@/application/actions'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useTurn3d } from '@/composables/useTurn3d'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

const W = 128
const H = 96
/** Plane depth of the synthetic scene (distance along the view axis). */
const DEPTH = 2

// ---- synthetic geometry ----------------------------------------------------

function floatToHalf(value: number): number {
  if (value === 0) return 0
  const sign = value < 0 ? 0x8000 : 0
  const abs = Math.abs(value)
  const exponent = Math.floor(Math.log2(abs))
  const fraction = Math.round((abs / 2 ** exponent - 1) * 1024)
  return sign | ((exponent + 15) << 10) | fraction
}

function base64Of(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

interface SyntheticScene {
  /** Distance along the view axis at a source pixel. */
  depthAt: (x: number, y: number) => number
  /** Flag of the cell whose top-left vertex is that pixel. */
  flagAt: (x: number, y: number) => number
}

/** A `POST /geometry` answer: one vertex per source pixel, f = W pixels, centred principal point. */
function geometryPayload(scene: SyntheticScene): unknown {
  const fx = 1
  const fy = W / H
  const points = new Uint8Array(W * H * 3 * 2)
  const view = new DataView(points.buffer)
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const zf = scene.depthAt(i, j)
      const n = (j * W + i) * 3
      const x = (((i + 0.5) / W - 0.5) * zf) / fx
      const y = (-((j + 0.5) / H - 0.5) * zf) / fy
      view.setUint16(n * 2, floatToHalf(x), true)
      view.setUint16((n + 1) * 2, floatToHalf(y), true)
      view.setUint16((n + 2) * 2, floatToHalf(-zf), true)
    }
  }
  const cells = new Uint8Array((W - 1) * (H - 1))
  for (let j = 0; j < H - 1; j++)
    for (let i = 0; i < W - 1; i++) cells[j * (W - 1) + i] = scene.flagAt(i, j)
  return {
    width: W,
    height: H,
    source_width: W,
    source_height: H,
    intrinsics: [
      [fx, 0, 0.5],
      [0, fy, 0.5],
      [0, 0, 1],
    ],
    points: base64Of(points),
    cells: base64Of(cells),
  }
}

const planeScene: SyntheticScene = { depthAt: () => DEPTH, flagAt: () => 0 }

/** Left half at depth 2, right half at depth 3; a band of cut cells at the step; the right quarter cut out. */
const stepScene: SyntheticScene = {
  depthAt: (x) => (x < 64 ? DEPTH : 3),
  flagAt: (x) => (x >= 96 ? 2 : x >= 62 && x <= 64 ? 1 : 0),
}

// ---- sprites ---------------------------------------------------------------

let counter = 0

/** A linear colour gradient (R = 2x, G = 2y, B = 128), optionally cut out on the right quarter. */
function gradientSprite(label: string, cutOutRight: boolean): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(W, H)
  const image = triplet.content.ctx.createImageData(W, H)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const at = (y * W + x) * 4
      image.data[at] = 2 * x
      image.data[at + 1] = 2 * y
      image.data[at + 2] = 128
      image.data[at + 3] = cutOutRight && x >= 96 ? 0 : 255
    }
  }
  triplet.content.ctx.putImageData(image, 0, 0)
  triplet.composite.ctx.clearRect(0, 0, W, H)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  counter++
  return {
    id: `turn-spec-${label}-${counter}` as SpriteId,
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

function pixels(sprite: CanvasSprite): Uint8ClampedArray {
  return sprite.composite.ctx.getImageData(0, 0, sprite.composite.width, sprite.composite.height)
    .data
}

const IDENTITY: TurnPosePayload = {
  yaw: 0,
  pitch: 0,
  roll: 0,
  dx: 0,
  dy: 0,
  dz: 0,
  focalScale: 1,
  pivot: null,
}

export async function runTurn3dSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const turn = useTurn3d()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((g) => ({ ...g, spriteIds: [...g.spriteIds] }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const toolSnapshot = session.activeTool.value
  const modeSnapshot = prefs.turnCutMode.value
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]
  const realFetch = globalThis.fetch

  let answer: unknown = geometryPayload(planeScene)
  let requests = 0
  globalThis.fetch = (async () => {
    requests++
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  async function assert(name: string, fn: () => Promise<void> | void): Promise<void> {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: error instanceof Error ? error.message : String(error),
        expected: 'pass',
      })
    }
  }

  async function turnSprite(
    source: CanvasSprite,
    pose: Partial<TurnPosePayload>,
    mode: 'stretch' | 'holes' = 'stretch',
  ): Promise<CanvasSprite> {
    const result = await dispatchAction({
      type: 'turn-sprite-3d',
      spriteId: source.id,
      pose: { ...IDENTITY, ...pose },
      mode,
    })
    if (result.status !== 'applied') {
      throw new Error(`turn-sprite-3d ${result.status}: ${'reason' in result ? result.reason : ''}`)
    }
    const created = result.affectedSpriteIds?.[0]
    const sprite = doc.sprites.value.find((o) => o.id === created)
    if (!sprite) throw new Error('the turned sprite is missing from the document')
    return sprite
  }

  function reset(): void {
    doc.sprites.value.length = 0
    doc.groups.value.length = 0
    const u = stack.stack.value.undoable
    u.length = 0
    stack.stack.value.redoable.length = 0
    session.replaceSelection([])
  }

  try {
    reset()

    await assert('identity pose commits the source composite within ±1 per channel', async () => {
      answer = geometryPayload(planeScene)
      const source = gradientSprite('identity', false)
      const before = pixels(source)
      doc.addSprite(source)
      const turned = await turnSprite(source, {})
      expectEq([turned.content.width, turned.content.height], [W, H], 'fitted to the full raster')
      expectEq([turned.transform.x, turned.transform.y], [0, 0], 'placed at the source origin')
      expectEq(
        [turned.transform.scaleX, turned.transform.scaleY],
        [1, 1],
        'the source scale is kept',
      )
      const after = pixels(turned)
      let worst = 0
      for (let i = 0; i < before.length; i++) {
        worst = Math.max(worst, Math.abs(before[i]! - after[i]!))
      }
      expectEq(worst <= 1, true, `worst channel difference ${worst}`)
      reset()
    })

    await assert('a source above 1 MP commits at about 1 MP in the same place', async () => {
      const [width, height] = [W * 16, H * 16] // 3 MP
      answer = {
        ...(geometryPayload(planeScene) as object),
        source_width: width,
        source_height: height,
      }
      const source = gradientSprite('large', false)
      const triplet = createCanvasSpriteTriplet(width, height)
      triplet.content.ctx.fillStyle = 'rgb(40, 90, 160)'
      triplet.content.ctx.fillRect(0, 0, width, height)
      triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
      doc.addSprite({ ...source, ...triplet })
      const turned = await turnSprite(source, {})
      const area = (turned.content.width * turned.content.height) / 1024 ** 2
      expectEq(area > 0.98 && area < 1.02, true, `area ${area.toFixed(3)} MP`)
      expectEq(
        Math.abs(turned.content.width * turned.transform.scaleX - width) < 4,
        true,
        'the same width on the canvas',
      )
      reset()
    })

    await assert('a 20° yaw matches the analytic homography', async () => {
      answer = geometryPayload(planeScene)
      const source = gradientSprite('yaw', false)
      doc.addSprite(source)
      const mesh = buildTurnMesh(decodeGeometry(answer))
      const pivot = mesh.pivot
      const turned = await turnSprite(source, { yaw: 20 })
      const after = pixels(turned)
      const theta = (20 * Math.PI) / 180
      const [c, s] = [Math.cos(theta), Math.sin(theta)]
      const fxPx = mesh.fxPx
      const fyPx = mesh.fyPx
      let checked = 0
      let worst = 0
      for (let j = 6; j < turned.content.height - 6; j += 9) {
        for (let i = 6; i < turned.content.width - 6; i += 9) {
          if (after[(j * turned.content.width + i) * 4 + 3]! < 255) continue
          // Ray through this output pixel, in the sprite's local raster space.
          const qx = turned.transform.x + i + 0.5
          const qy = turned.transform.y + j + 0.5
          const d = [(qx - mesh.cxPx) / fxPx, -(qy - mesh.cyPx) / fyPx, -1] as const
          // The rotated plane passes the pivot with normal Ry·(0,0,1) = (s, 0, c).
          const t = (s * pivot[0] + c * pivot[2]) / (s * d[0] + c * d[2])
          const hit = [t * d[0] - pivot[0], t * d[1] - pivot[1], t * d[2] - pivot[2]] as const
          // Back into the unturned plane: Ry(−θ).
          const ox = c * hit[0] - s * hit[2] + pivot[0]
          const oy = hit[1] + pivot[1]
          const spx = (ox * fxPx) / DEPTH + mesh.cxPx
          const spy = (-oy * fyPx) / DEPTH + mesh.cyPx
          const expected = [2 * (spx - 0.5), 2 * (spy - 0.5)]
          const got = [
            after[(j * turned.content.width + i) * 4]!,
            after[(j * turned.content.width + i) * 4 + 1]!,
          ]
          worst = Math.max(
            worst,
            Math.abs(got[0]! - expected[0]!),
            Math.abs(got[1]! - expected[1]!),
          )
          checked++
        }
      }
      expectEq(checked > 40, true, `${checked} samples`)
      expectEq(worst <= 3, true, `worst difference ${worst.toFixed(2)} of 255`)
      reset()
    })

    await assert(
      'transparent cells never render; holes open cut cells, stretch bridges them',
      async () => {
        answer = geometryPayload(stepScene)
        const source = gradientSprite('step', true)
        doc.addSprite(source)

        const stretched = await turnSprite(source, {}, 'stretch')
        expectEq(
          stretched.content.width <= 98,
          true,
          `cut-out columns are not drawn (${stretched.content.width} px wide)`,
        )
        const sw = stretched.composite.width
        const alphaAt = (sprite: CanvasSprite, x: number, y: number): number =>
          sprite.composite.ctx.getImageData(x, y, 1, 1).data[3]!
        expectEq(alphaAt(stretched, 63, 48), 255, 'stretch bridges the depth jump')
        expectEq(alphaAt(stretched, 64, 48), 255, 'stretch bridges the depth jump (right side)')
        expectEq(sw > 0, true, 'a footprint exists')
        stack.undo()

        const holed = await turnSprite(source, {}, 'holes')
        expectEq(alphaAt(holed, 63, 48), 0, 'holes leave the cut cells open')
        expectEq(alphaAt(holed, 20, 48), 255, 'keep cells still render')
        reset()
      },
    )

    await assert(
      'undo restores the source byte-exactly with order, group and selection',
      async () => {
        answer = geometryPayload(planeScene)
        const below = gradientSprite('below', false)
        const source = gradientSprite('grouped', false)
        const above = gradientSprite('above', false)
        doc.addSprite(below)
        doc.addSprite(source)
        doc.addSprite(above)
        doc.createGroups([source.id, above.id])
        const before = pixels(source)
        const idsBefore = doc.sprites.value.map((o) => o.id)
        const groupBefore = doc.groups.value.map((g) => [...g.spriteIds])
        session.replaceSelection([source.id])

        const turned = await turnSprite(source, { yaw: 15 })
        const idsAfter = doc.sprites.value.map((o) => o.id)
        expectEq(idsAfter.length, 3, 'one sprite replaced one')
        expectEq(idsAfter.indexOf(turned.id), 1, 'the new sprite sits where the source was')
        expectEq(idsAfter.includes(source.id), false, 'the source is removed')
        expectEq(
          doc.groups.value.some((g) => g.spriteIds.includes(turned.id)),
          true,
          'the new sprite stays in the group',
        )
        expectEq([...session.selectedSpriteIds.value], [turned.id], 'the result is selected')

        stack.undo()
        expectEq(
          doc.sprites.value.map((o) => o.id),
          idsBefore,
          'order restored',
        )
        expectEq(
          doc.groups.value.map((g) => [...g.spriteIds]),
          groupBefore,
          'group restored',
        )
        expectEq([...session.selectedSpriteIds.value], [source.id], 'source reselected')
        const restored = doc.sprites.value.find((o) => o.id === source.id)!
        expectEq(
          restored.content.canvas === source.content.canvas,
          true,
          'the very same rasters are back',
        )
        expectEq(Array.from(pixels(restored)), Array.from(before), 'pixels byte-identical')
        reset()
      },
    )

    await assert(
      'a session reaches turning, renders a view, and Esc tears it down once',
      async () => {
        answer = geometryPayload(planeScene)
        const source = gradientSprite('session', false)
        doc.addSprite(source)
        session.replaceSelection([source.id])
        const requestsBefore = requests
        session.setActiveTool('turn-3d')
        // The tool dispatcher reacts to the switch on the next tick.
        await nextTick()
        expectEq(turn.state.value, 'inferring', 'inferring after activation')
        for (let i = 0; i < 200 && turn.state.value === 'inferring'; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expectEq(turn.state.value, 'turning', 'turning once the mesh exists')
        expectEq(requests - requestsBefore, 1, 'one geometry request')
        expectEq(turn.view.value !== null, true, 'a transient view exists')
        expectEq(turn.spriteId.value, source.id, 'the session holds the source')
        expectEq(stack.stack.value.undoable.length, 0, 'the session is not on the command stack')

        const angles = () => {
          const { yaw, pitch, roll } = turn.angles.value
          return [yaw, pitch, roll].map((value) => Math.round(value * 1e6) / 1e6 + 0)
        }
        const orbit = turn.startOrbit()
        orbit(40, 25)
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
        expectEq(angles(), [16, 10, 0], 'a drag turns and tilts without rolling')

        // Wide circles, past the pitch limit and through a full turn, end where they began.
        for (let step = 0; step <= 72; step++) {
          const at = (step / 36) * 2 * Math.PI
          orbit(600 * Math.sin(at), 600 * (1 - Math.cos(at)))
        }
        expectEq(angles(), [0, 0, 0], 'a circular drag returns to the starting pose')
        orbit(0, 1000)
        expectEq(angles(), [0, 90, 0], 'the pitch stops at its limit')
        orbit(0, 0)
        expectEq(angles(), [0, 0, 0], 'returning from the limit restores the pose')

        // Yaw is about the object's own vertical axis: tilted by 90° towards the
        // viewer that axis points at the camera, whatever the yaw.
        const up = new Vector3(0, 1, 0).applyQuaternion(
          poseRotation({ yaw: 50, pitch: 90, roll: 0 }),
        )
        expectEq(up.z > 0.999, true, `the vertical axis tilts with the view (z ${up.z})`)

        // On a rolled view the orbit follows the pointer, and keeps the roll.
        turn.rollBy(Math.PI / 2)
        const rolledOrbit = turn.startOrbit()
        rolledOrbit(50, 0)
        expectEq(angles(), [0, 20, 90], 'a drag follows the rolled view')
        rolledOrbit(0, 0)
        expectEq(angles(), [0, 0, 90], 'the rolled pose is restored')

        // A reset during a drag starts the orbit afresh from there.
        rolledOrbit(50, 0)
        turn.reset()
        expectEq(angles(), [0, 0, 0], 'reset returns to the identity pose')
        rolledOrbit(60, 0)
        expectEq(angles(), [4, 0, 0], 'the drag goes on from the reset pose')
        turn.reset()

        turn.cancel()
        expectEq(turn.state.value, 'idle', 'idle after cancel')
        expectEq(turn.view.value, null, 'the view is gone')
        expectEq(session.activeTool.value, 'select', 'the tool returns to select')
        expectEq([...session.selectedSpriteIds.value], [source.id], 'the source is selected again')
        expectEq(doc.sprites.value.length, 1, 'nothing changed in the document')
        reset()
      },
    )

    await assert('drags follow the screen on a rotated or flipped sprite', async () => {
      answer = geometryPayload(planeScene)
      const cases = [
        // A quarter turn clockwise: the sprite's own x axis points down on screen.
        { transform: { rotation: 90 }, right: [0, -20, 0], down: [20, 0, 0], roll: 90 },
        { transform: { rotation: 180 }, right: [-20, 0, 0], down: [0, -20, 0], roll: 90 },
        { transform: { scaleX: -2 }, right: [-20, 0, 0], down: [0, 20, 0], roll: -90 },
      ]
      for (const { transform, right, down, roll } of cases) {
        const label = JSON.stringify(transform)
        const source = gradientSprite('aligned', false)
        source.transform = { ...source.transform, ...transform }
        doc.addSprite(source)
        session.replaceSelection([source.id])
        session.setActiveTool('turn-3d')
        await nextTick()
        for (let i = 0; i < 200 && turn.state.value === 'inferring'; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expectEq(turn.state.value, 'turning', `${label}: turning`)
        const angles = () => {
          const { yaw, pitch, roll: rolled } = turn.angles.value
          return [yaw, pitch, rolled].map((value) => Math.round(value * 1e6) / 1e6 + 0)
        }
        const orbit = turn.startOrbit()
        orbit(50, 0)
        expectEq(angles(), right, `${label}: a drag to the right`)
        orbit(0, 50)
        expectEq(angles(), down, `${label}: a drag down`)
        orbit(0, 0)
        expectEq(angles(), [0, 0, 0], `${label}: back at the press point`)
        turn.rollBy(Math.PI / 2)
        expectEq(angles(), [0, 0, roll], `${label}: a counter-clockwise roll on screen`)
        turn.cancel()
        // The tool dispatcher must see the switch back before the next one.
        await nextTick()
        reset()
      }
    })
  } finally {
    globalThis.fetch = realFetch
    if (turn.active.value) turn.cancel()
    doc.sprites.value.length = 0
    doc.sprites.value.push(...spritesSnapshot)
    doc.groups.value.length = 0
    doc.groups.value.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    session.setActiveTool(toolSnapshot)
    prefs.turnCutMode.value = modeSnapshot
    const u = stack.stack.value.undoable
    u.length = 0
    u.push(...undoableSnapshot)
    const r = stack.stack.value.redoable
    r.length = 0
    r.push(...redoableSnapshot)
  }

  for (const r of results)
    console.log(`[turn-3d] ${r.pass ? 'PASS' : 'FAIL'} ${r.name} — ${r.actual}`)
  return results
}
