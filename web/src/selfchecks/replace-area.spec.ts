// src/selfchecks/replace-area.spec.ts
//
// Self-check fixtures for the Replace area
// (@doc docs/frontend/replace-area.md): where an area starts per kind of
// sprite, edits and their own undo, object picks on a rotated sprite, Patch
// (its request, its context, where the patch lands, what it leaves alone)
// and running an area again (what is hidden, and that undo, cancel and
// failure bring it back). Segmentation, fill and job transport are stubbed;
// no backend needed.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { jsonResponse, stubFetch } from './backend.spec'
import { FakeWebSocket, stubWebSocket } from './jobs.spec'
import type { CheckResult } from './sizes.spec'
import { dispatchAction, isAvailable } from '@/application/actions'
import type { ModelsInfo } from '@/backend/base'
import { spriteWorldTransform } from '@/canvas/geometry'
import { compositeThroughMask } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { hotkeyBindings } from '@/hotkeys/registry'
import type { ActionResult } from '@/types/action'
import type {
  CanvasSprite,
  GenerationParams,
  RasterSurface,
  SpriteId,
  Transform,
} from '@/types/canvas'
import type { HotkeyId } from '@/types/hotkey'

const PARAMS: GenerationParams = { prompt: 'a red coat', seed: 7, seedMode: 'fixed', model: 'm' }
const IDENTITY: Transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
const ROTATED: Transform = { x: 260, y: 40, scaleX: 0.8, scaleY: 0.8, rotation: 30 }

/** A sprite filled with `color`, or empty for null. */
function sprite(id: string, w: number, h: number, transform: Transform, color: string | null) {
  const triplet = createCanvasSpriteTriplet(w, h)
  if (color) {
    triplet.content.ctx.fillStyle = color
    triplet.content.ctx.fillRect(0, 0, w, h)
    triplet.content.markDirty()
  }
  compositeThroughMask(triplet.content, triplet.mask, triplet.composite)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name: null,
    transform,
    opacity: 1,
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

const alphaAt = (s: RasterSurface, x: number, y: number): number =>
  s.ctx.getImageData(x, y, 1, 1).data[3] ?? 0
const bytes = (s: RasterSurface): string =>
  s.ctx.getImageData(0, 0, s.width, s.height).data.join(',')

async function png(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  draw(canvas.getContext('2d')!)
  return new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), 'image/png'))
}

async function rgba(blob: Blob) {
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(bitmap, 0, 0)
  return {
    ...ctx.getImageData(0, 0, canvas.width, canvas.height),
    width: canvas.width,
    height: canvas.height,
    ctx,
  }
}

interface Wire {
  inpaints: { image: Blob; hole: Blob; fields: string[] }[]
  extracts: Blob[]
  segments: number
}

/** The one canned object: a disc in the middle of the scope. */
async function segmentAnswer(): Promise<unknown> {
  const blob = await png(200, 200, (ctx) => {
    ctx.fillStyle = 'black'
    ctx.fillRect(0, 0, 200, 200)
    ctx.fillStyle = 'white'
    ctx.beginPath()
    ctx.arc(100, 100, 30, 0, Math.PI * 2)
    ctx.fill()
  })
  const data = await new Promise<string>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1]!)
    reader.readAsDataURL(blob)
  })
  const candidate = {
    coverage: 0.07,
    score: 0.9,
    crop: { x: 70, y: 70, width: 60, height: 60 },
    mask_png: `data:image/png;base64,${data}`,
  }
  const { coverage, crop, mask_png } = candidate
  return { width: 200, height: 200, coverage, crop, mask_png, candidates: [candidate], chosen: 0 }
}

async function withFixture(
  sprites: CanvasSprite[],
  body: (wire: Wire) => Promise<void>,
): Promise<void> {
  const doc = useDocumentStore()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const stack = useCommandStack()
  const models = useCheckpoints().modelsInfo
  const before = {
    sprites: [...doc.sprites.value],
    selection: [...session.selectedSpriteIds.value],
    tool: session.activeTool.value,
    mode: prefs.lastGenerationMode.value,
    area: prefs.replaceAreaTool.value,
    params: prefs.lastGenerationParams.value,
    depth: stack.stack.value.undoable.length,
    models: models.value,
  }
  const wire: Wire = { inpaints: [], extracts: [], segments: 0 }
  const answer = await segmentAnswer()
  const realFetch = globalThis.fetch
  const restoreFetch = stubFetch(async (url, init) => {
    // Masks arrive as data URLs, which the client reads with fetch.
    if (url.startsWith('data:')) return realFetch(url)
    if (init?.method !== 'POST') return jsonResponse(503, {})
    const form = init.body instanceof FormData ? init.body : new FormData()
    if (url.endsWith('/segment')) {
      wire.segments++
      return jsonResponse(200, answer)
    }
    if (url.endsWith('/inpaint')) {
      const files = [...form.entries()]
      const blobs = files.filter((e): e is [string, File] => e[1] instanceof Blob)
      wire.inpaints.push({
        image: blobs[0]![1],
        hole: blobs[1]![1],
        fields: files.map(([name]) => name),
      })
      const { width, height } = await rgba(blobs[0]![1])
      const fill = await png(width, height, (ctx) => {
        ctx.fillStyle = 'rgb(10, 200, 30)'
        ctx.fillRect(0, 0, width, height)
      })
      return new Response(fill, { status: 200, headers: { 'Content-Type': 'image/png' } })
    }
    if (url.endsWith('/jobs')) {
      wire.extracts.push(form.get('extract_png') as Blob)
      return jsonResponse(200, { job_id: `area-job-${wire.extracts.length}` })
    }
    return jsonResponse(503, {})
  })
  const restoreWs = stubWebSocket()
  const ready = { status: 'ready', error: null }
  models.value = {
    models: [],
    installed_catalog_ids: [],
    features: {},
    support_assets: { lama: ready, controlnet: ready },
  } as unknown as ModelsInfo
  doc.sprites.value.length = 0
  for (const s of sprites) doc.addSprite(s)
  session.setActiveTool('generate')
  prefs.lastGenerationMode.value = 'replace'
  prefs.replaceAreaTool.value = 'brush'
  await flush()
  try {
    await body(wire)
  } finally {
    for (const ws of FakeWebSocket.instances) {
      ws.serverOpen()
      ws.serverText({ type: 'cancelled' })
    }
    await flush()
    while (stack.stack.value.undoable.length > before.depth) stack.undo()
    restoreWs()
    restoreFetch()
    doc.sprites.value.length = 0
    doc.sprites.value.push(...before.sprites)
    session.replaceSelection(before.selection)
    session.setActiveTool(before.tool)
    prefs.lastGenerationMode.value = before.mode
    prefs.replaceAreaTool.value = before.area
    prefs.lastGenerationParams.value = before.params
    models.value = before.models
  }
}

async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

const live = (id: SpriteId) => useDocumentStore().sprites.value.find((o) => o.id === id)
const createdId = (r: ActionResult): SpriteId | undefined =>
  r.status === 'applied' ? r.affectedSpriteIds?.[0] : undefined
const hotkey = (id: HotkeyId) => hotkeyBindings.find((b) => b.id === id)!
const press = { event: new KeyboardEvent('keydown') }

const stroke = (spriteId: SpriteId, x: number, y: number, mode: 'add' | 'erase' = 'add') =>
  dispatchAction({
    type: 'replace-area-edit',
    spriteId,
    edit: { op: 'stroke', mode, sizeRatio: 0.2, points: [{ x, y }] },
  })

export async function runReplaceAreaSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const check = (name: string, actual: unknown, expected: unknown): void => {
    const [a, e] = [JSON.stringify(actual) ?? 'undefined', JSON.stringify(expected) ?? 'undefined']
    results.push({ name, pass: a === e, actual: a, expected: e })
  }
  const area = useReplaceArea()
  const session = useSessionState()

  // -- starting areas, edits, local undo ------------------------------------
  const picture = sprite('area-picture', 200, 200, IDENTITY, 'rgb(200, 60, 40)')
  const empty = sprite('area-empty', 200, 200, IDENTITY, null)
  await withFixture([picture, empty], async () => {
    const maskBefore = bytes(picture.mask)
    session.replaceSelection([picture.id])
    check('a picture starts without an area', area.targetFor(picture.id), null)
    check('an empty sprite starts with its whole rect', area.targetFor(empty.id)?.area.width, 200)

    await stroke(empty.id, 50, 50)
    const fresh = area.targetFor(empty.id)!.area
    check(
      "the first stroke replaces an empty sprite's whole rect",
      [alphaAt(fresh, 50, 50), alphaAt(fresh, 150, 150)],
      [255, 0],
    )

    const revision = useCommandStack().stack.value.undoable.length
    await stroke(picture.id, 50, 50)
    await stroke(picture.id, 150, 150)
    check(
      'area edits are no document commands',
      useCommandStack().stack.value.undoable.length,
      revision,
    )
    hotkey('replace-area-undo').run(press)
    const one = area.targetFor(picture.id)!.area
    check('undo takes back one stroke', [alphaAt(one, 50, 50), alphaAt(one, 150, 150)], [255, 0])
    hotkey('replace-area-undo').run(press)
    check('undo empties the area', area.targetFor(picture.id), null)
    check('then undo falls through to the document', hotkey('replace-area-undo').available(), false)
    hotkey('replace-area-redo').run(press)
    check('redo brings the stroke back', alphaAt(area.targetFor(picture.id)!.area, 50, 50), 255)

    await dispatchAction({
      type: 'replace-area-edit',
      spriteId: picture.id,
      edit: { op: 'invert' },
    })
    const inverted = area.targetFor(picture.id)!.area
    check('invert flips', [alphaAt(inverted, 50, 50), alphaAt(inverted, 150, 150)], [0, 255])
    await dispatchAction({ type: 'replace-area-edit', spriteId: picture.id, edit: { op: 'clear' } })
    check('clear selects nothing', area.targetFor(picture.id), null)
    const erased = await stroke(picture.id, 50, 50, 'erase')
    check('erasing nothing is a no-op', erased.status, 'no-op')
    check("the sprite's mask never changes", bytes(live(picture.id)!.mask) === maskBefore, true)
  })

  // -- object picks ---------------------------------------------------------
  for (const [label, transform] of [
    ['upright', IDENTITY],
    ['rotated', ROTATED],
  ] as const) {
    const target = sprite(`area-pick-${label}`, 200, 200, transform, 'rgb(90, 90, 90)')
    await withFixture([target], async (wire) => {
      session.replaceSelection([target.id])
      const at = (mode: 'add' | 'subtract') =>
        dispatchAction({
          type: 'replace-area-edit',
          spriteId: target.id,
          edit: { op: 'object', mode, point: { x: 100, y: 100 } },
        })
      const added = await at('add')
      check(`${label}: pick applied`, added, { status: 'applied', affectedSpriteIds: [target.id] })
      const picked = area.targetFor(target.id)?.area
      check(
        `${label}: the object, grown, and nothing else`,
        picked && [100, 131, 140].map((x) => alphaAt(picked, x, 100)),
        [255, 255, 0],
      )
      check(`${label}: take out applied`, (await at('subtract')).status, 'applied')
      check(`${label}: taking it out leaves nothing`, area.targetFor(target.id), null)
      check(`${label}: segmented`, wire.segments > 0, true)
    })
  }

  // -- Patch ----------------------------------------------------------------
  for (const [label, transform] of [
    ['upright', IDENTITY],
    ['rotated', ROTATED],
  ] as const) {
    const target = sprite(`area-patch-${label}`, 200, 200, transform, 'rgb(90, 90, 90)')
    await withFixture([target], async (wire) => {
      const params = JSON.stringify(useUiPrefs().lastGenerationParams.value)
      session.replaceSelection([target.id])
      await stroke(target.id, 60, 120)
      const result = await dispatchAction({ type: 'replace-area-patch', spriteId: target.id })
      const id = createdId(result)
      const patch = id && live(id)
      check(`${label}: patched`, result.status, 'applied')
      if (!patch) return
      const fields = wire.inpaints[0]?.fields ?? []
      check(
        `${label}: no prompt sent`,
        fields.some((f) => /prompt|seed/.test(f)),
        false,
      )
      check(
        `${label}: the form is unchanged`,
        JSON.stringify(useUiPrefs().lastGenerationParams.value) === params,
        true,
      )
      // The stroke's centre in the world is the patch's opaque centre.
      const world = spriteWorldTransform(target).point({ x: 60, y: 120 })
      const local = spriteWorldTransform(patch).copy().invert().point(world)
      const { width, height } = patch.content
      check(
        `${label}: the patch lies on the area`,
        Math.abs(local.x - width / 2) < 1.5 && Math.abs(local.y - height / 2) < 1.5,
        true,
      )
      check(`${label}: opaque in the middle`, alphaAt(patch.mask, width >> 1, height >> 1), 255)
      check(`${label}: clear in the corner`, alphaAt(patch.mask, 0, 0), 0)
      check(`${label}: selected`, [...session.selectedSpriteIds.value], [patch.id])
      check(`${label}: no area of its own`, area.ownArea(patch), null)
      check(
        `${label}: a patch result cannot patch again`,
        isAvailable({ type: 'replace-area-patch', spriteId: patch.id }),
        false,
      )
      useCommandStack().undo()
      check(`${label}: undo removes it`, live(patch.id) === undefined, true)
    })
  }

  const wide = sprite('area-under', 600, 600, IDENTITY, 'rgb(90, 90, 90)')
  const over = sprite('area-over', 100, 100, { ...IDENTITY, x: 250, y: 250 }, null)
  await withFixture([wide, over], async (wire) => {
    session.replaceSelection([over.id])
    const result = await dispatchAction({ type: 'replace-area-patch', spriteId: over.id })
    check('an area filling its empty sprite patches', result.status, 'applied')
    const sent = wire.inpaints[0]
    const size = sent ? (await rgba(sent.image)).width : 0
    check('with context past the rect', size > 200, true)
  })
  await withFixture([sprite('area-alone', 100, 100, IDENTITY, 'red')], async (wire) => {
    const id = 'area-alone' as SpriteId
    session.replaceSelection([id])
    await dispatchAction({ type: 'replace-area-edit', spriteId: id, edit: { op: 'sprite-shape' } })
    const result = await dispatchAction({ type: 'replace-area-patch', spriteId: id })
    check('nothing around the area refuses', result.status, 'rejected')
    check('and sends nothing', wire.inpaints.length, 0)
  })

  // -- running again ----------------------------------------------------------
  const base = sprite('area-again', 600, 600, IDENTITY, 'rgb(90, 90, 90)')
  await withFixture([base], async (wire) => {
    session.replaceSelection([base.id])
    await dispatchAction({
      type: 'replace-area-edit',
      spriteId: base.id,
      edit: { op: 'stroke', mode: 'add', sizeRatio: 0.3, points: [{ x: 300, y: 300 }] },
    })
    const first = createdId(await dispatchAction({ type: 'replace-area-patch', spriteId: base.id }))
    if (!first) return check('first patch', 'missing', 'present')
    const again = async (): Promise<SpriteId> => {
      void dispatchAction({
        type: 'job-redraw',
        spriteIds: [first],
        params: PARAMS,
        variant: 'replace',
      })
      await flush()
      return [...session.selectedSpriteIds.value][0]!
    }

    const second = await again()
    check('a new result', second !== first && live(second) !== undefined, true)
    check('the earlier one is hidden', live(first)?.visible, false)
    const order = useDocumentStore().sprites.value.map((o) => o.id)
    check('above the earlier one', order.indexOf(second) - order.indexOf(first), 1)
    const extract = await rgba(wire.extracts[0]!)
    const mid = extract.ctx.getImageData(extract.width >> 1, extract.height >> 1, 1, 1).data
    check('the earlier result is not in the context', [...mid].slice(0, 3), [90, 90, 90])
    useCommandStack().undo()
    check('undo shows it again', live(first)?.visible, true)
    FakeWebSocket.instances.at(-1)?.serverOpen()
    FakeWebSocket.instances.at(-1)?.serverText({ type: 'cancelled' })
    await flush()

    session.replaceSelection([first])
    await again()
    void dispatchAction({ type: 'job-cancel-active' })
    await flush()
    check('cancel shows it again', live(first)?.visible, true)
    FakeWebSocket.instances.at(-1)?.serverOpen()
    FakeWebSocket.instances.at(-1)?.serverText({ type: 'cancelled' })
    await flush()

    session.replaceSelection([first])
    await again()
    FakeWebSocket.instances.at(-1)?.serverOpen()
    FakeWebSocket.instances.at(-1)?.serverText({ type: 'error', message: 'boom' })
    await flush()
    check('a failure shows it again', live(first)?.visible, true)
  })

  return results
}
