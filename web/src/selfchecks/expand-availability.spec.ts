// src/selfchecks/expand-availability.spec.ts
//
// Self-check fixtures for when an Expand can run and how automation sees
// it: the reasons and their order (several sprites, a pending sprite, the
// ControlNet support asset, a frame that adds no area, one too narrow to
// render, one whose new area the picture already covers), the job-redraw
// action refusing with the same reason before anything is sent and
// describeAction reporting it, the action schema's frame, the session frame
// used when the action names none, and the snapshot's frame with its render
// plan.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { CheckResult } from './sizes.spec'
import { actionDescription, dispatchAction, isAvailable } from '@/application/actions'
import { snapshot, describeAction } from '@/application/agentBridge'
import { expandUnavailableReason } from '@/application/replaceAvailability'
import type { SupportAssetInfo, SupportAssetState } from '@/backend/base'
import { planExpand } from '@/canvas/expandPlan'
import { compositeThroughMask } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { Action } from '@/types/action'
import type {
  CanvasSprite,
  Document,
  GenerationParams,
  SpriteId,
  SpriteMargins,
  Transform,
} from '@/types/canvas'

const PARAMS: GenerationParams = { prompt: 'p', seed: 1, seedMode: 'fixed', model: 'm' }
/** Far from anything else the page's document may hold. */
const FAR = 200_000

const RIGHT: SpriteMargins = { left: 0, top: 0, right: 64, bottom: 0 }
const ZERO: SpriteMargins = { left: 0, top: 0, right: 0, bottom: 0 }
/** 21:1 for a 64 px square: too narrow to render. */
const NARROW: SpriteMargins = { left: 0, top: 0, right: 64 * 20, bottom: 0 }

const MESSAGES = {
  several: 'Select a single sprite to Expand',
  pending: 'The selected sprite is still rendering',
  downloading: 'Union ControlNet (Replace) is downloading…',
  unavailable: 'Union ControlNet (Replace) is not available',
  noExtension: 'Drag an edge of the frame outward',
  tooNarrow: 'This frame is too narrow to render',
  noHole: 'The new frame is already covered by the picture',
}

function asset(status: SupportAssetState, error: string | null = null): SupportAssetInfo {
  return { status, size_bytes: null, error }
}

/** An opaque sprite of one colour. */
function opaque(id: string, width: number, height: number, transform: Transform): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(width, height)
  triplet.content.ctx.fillStyle = 'rgb(90, 140, 60)'
  triplet.content.ctx.fillRect(0, 0, width, height)
  triplet.content.markDirty()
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

const at = (x: number, y: number): Transform => ({ x, y, scaleX: 1, scaleY: 1, rotation: 0 })

export async function runExpandAvailabilitySelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const doc = useDocumentStore()
  const session = useSessionState()
  const checkpoints = useCheckpoints()
  const prefs = useUiPrefs()
  const frame = useExpandFrame()
  const savedModels = checkpoints.modelsInfo.value
  const savedMode = prefs.lastGenerationMode.value
  const savedSelection = new Set(session.selectedSpriteIds.value)
  const realFetch = globalThis.fetch
  let fetchCalls = 0

  // `free` stands alone, so any outward frame opens a hole; `covered`
  // lies inside a large opaque sprite beneath it, so a small frame does not.
  const free = opaque('expand-avail-free', 64, 64, at(FAR, FAR))
  const under = opaque('expand-avail-under', 400, 400, at(-FAR - 168, FAR - 168))
  const covered = opaque('expand-avail-covered', 64, 64, at(-FAR, FAR))
  const added = [free, under, covered]
  for (const sprite of added) doc.addSprite(sprite)
  const document = () => doc.document.value

  try {
    // -- reasons and their order ----------------------------------------
    const ready = asset('ready')
    const reason = (
      ids: CanvasSprite[],
      extension: SpriteMargins,
      controlnet: SupportAssetInfo | undefined = ready,
      source: Document = document(),
    ) =>
      expandUnavailableReason(
        ids.map((s) => s.id),
        source,
        controlnet,
        extension,
      )
    const code = (r: ReturnType<typeof reason>) => r?.code ?? null

    check('a free sprite with a frame is available', reason([free], RIGHT), null)
    check('several sprites come first', reason([free, covered], ZERO, asset('missing')), {
      code: 'several-sprites',
      message: MESSAGES.several,
    })
    const pendingDoc: Document = {
      ...document(),
      sprites: document().sprites.map((o) =>
        o.id === free.id
          ? { ...o, status: { kind: 'pending' as const, jobId: 'job-x' as never } }
          : o,
      ),
    }
    check(
      'a pending sprite comes before the asset and the frame',
      reason([free], ZERO, asset('missing'), pendingDoc),
      { code: 'pending', message: MESSAGES.pending },
    )
    check(
      'a downloading asset comes before the frame',
      reason([free], ZERO, asset('downloading')),
      {
        code: 'asset-downloading',
        message: MESSAGES.downloading,
      },
    )
    check(
      'an unavailable asset comes before a narrow frame',
      reason([free], NARROW, asset('failed', 'disk full')),
      { code: 'asset-unavailable', message: `${MESSAGES.unavailable}: disk full` },
    )
    check('an unknown asset status does not block', reason([free], RIGHT, undefined), null)
    check('a zero frame adds no area', reason([free], ZERO), {
      code: 'no-extension',
      message: MESSAGES.noExtension,
    })
    check(
      'a covered sprite with a zero frame reports the area first',
      code(reason([covered], ZERO)),
      'no-extension',
    )
    check('a 21:1 frame is too narrow', reason([free], NARROW), {
      code: 'too-narrow',
      message: MESSAGES.tooNarrow,
    })
    check(
      'a narrow frame comes before a covered one',
      code(reason([covered], NARROW)),
      'too-narrow',
    )
    check('a frame the picture covers has no hole', reason([covered], RIGHT), {
      code: 'no-hole',
      message: MESSAGES.noHole,
    })
    check(
      'a frame reaching past the picture beneath has a hole',
      reason([covered], { left: 0, top: 0, right: 400, bottom: 0 }),
      null,
    )

    // -- the job-redraw action --------------------------------------------
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      fetchCalls++
      return realFetch(...args)
    }) as typeof fetch
    const redraw = (
      ids: CanvasSprite[],
      patch: Partial<Extract<Action, { type: 'job-redraw' }>> = {},
    ): Action => ({
      type: 'job-redraw',
      spriteIds: ids.map((s) => s.id),
      params: PARAMS,
      variant: 'expand',
      ...patch,
    })
    checkpoints.modelsInfo.value = null
    await nextTick()
    fetchCalls = 0
    const cases: [string, Action, string][] = [
      ['several sprites', redraw([free, covered], { expand: RIGHT }), MESSAGES.several],
      ['a zero frame', redraw([free], { expand: ZERO }), MESSAGES.noExtension],
      ['a narrow frame', redraw([free], { expand: NARROW }), MESSAGES.tooNarrow],
      ['a covered frame', redraw([covered], { expand: RIGHT }), MESSAGES.noHole],
    ]
    for (const [label, action, message] of cases) {
      check(`${label}: the dispatch is refused with the reason`, await dispatchAction(action), {
        status: 'rejected',
        reason: message,
      })
      check(
        `${label}: describeAction reports the reason`,
        actionDescription('job-redraw', action),
        {
          ...actionDescription('job-redraw'),
          available: false,
          unavailableReason: message,
        },
      )
    }
    check('nothing was sent for the refused dispatches', fetchCalls, 0)
    check('a free frame is available', isAvailable(redraw([free], { expand: RIGHT })), true)

    // -- the action schema's frame ------------------------------------------
    const reasonOf = (action: Action) => {
      const d = actionDescription('job-redraw', action)
      return d.ok ? (d.unavailableReason ?? null) : d.error
    }
    const valid = (expand: unknown) =>
      describeAction('job-redraw', { ...redraw([free]), expand }).ok
    check('the schema takes an integer frame', valid(RIGHT), true)
    check('the schema takes a cropped side', valid({ ...RIGHT, left: -1 }), true)
    check('the schema refuses a fractional side', valid({ ...RIGHT, top: 1.5 }), false)
    check('the schema refuses a missing side', valid({ left: 0, top: 0, right: 8 }), false)
    check('the schema refuses an unknown key', valid({ ...RIGHT, grow: 1 }), false)
    const described = describeAction('job-redraw')
    const properties = (described.ok ? described.jsonSchema['properties'] : undefined) as
      | Record<string, { enum?: string[]; required?: string[] }>
      | undefined
    check(
      'the schema lists the expand variant',
      properties?.['variant']?.enum?.includes('expand'),
      true,
    )
    check('the schema requires every side of the frame', properties?.['expand']?.required, [
      'left',
      'top',
      'right',
      'bottom',
    ])

    // -- the session frame, used when the action names none ---------------
    session.replaceSelection([free.id])
    await nextTick()
    check('without a session frame the action adds no area', await dispatchAction(redraw([free])), {
      status: 'rejected',
      reason: MESSAGES.noExtension,
    })
    check('the snapshot has no frame while it adds nothing', snapshot().expandFrame, null)
    frame.setExtension(free.id, NARROW)
    check('the session frame is used: too narrow', reasonOf(redraw([free])), MESSAGES.tooNarrow)
    check('the snapshot reports a refused frame', snapshot().expandFrame, {
      spriteId: free.id,
      extension: NARROW,
      plan: null,
      refusal: 'too-narrow',
    })
    // The 64 px sprite is too small to crop at all.
    for (const [extension, refusal] of [
      [{ ...ZERO, left: -8 }, 'no-extension'],
      [{ ...RIGHT, left: -8 }, 'no-picture'],
    ] as const) {
      frame.setExtension(free.id, extension)
      check(`the snapshot reports ${refusal}`, snapshot().expandFrame, {
        spriteId: free.id,
        extension,
        plan: null,
        refusal,
      })
    }
    frame.setExtension(free.id, { ...ZERO, right: 64, bottom: 32 })
    check('the session frame is used: available', isAvailable(redraw([free])), true)
    check(
      "the action's own frame wins over the session frame",
      reasonOf(redraw([free], { expand: ZERO })),
      MESSAGES.noExtension,
    )
    const planned = planExpand(64, 64, { right: 64, bottom: 32 })
    check(
      'the snapshot reports the frame and its render plan',
      snapshot().expandFrame,
      planned.ok
        ? {
            spriteId: free.id,
            extension: { left: 0, top: 0, right: 64, bottom: 32 },
            plan: {
              render: planned.plan.render,
              scale: planned.plan.scale,
              window: planned.plan.window,
            },
            refusal: null,
          }
        : 'plan refused',
    )
    check(
      "another sprite's action does not use this frame",
      reasonOf(redraw([covered])),
      MESSAGES.noExtension,
    )
    session.replaceSelection([covered.id])
    await nextTick()
    check('selecting another sprite clears the snapshot frame', snapshot().expandFrame, null)
    check('nothing was sent while asking', fetchCalls, 0)
  } finally {
    globalThis.fetch = realFetch
    checkpoints.modelsInfo.value = savedModels
    prefs.lastGenerationMode.value = savedMode
    frame.reset()
    session.replaceSelection(savedSelection)
    for (const sprite of added) doc.removeSprite(sprite.id)
  }

  return results
}
