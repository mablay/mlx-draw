// src/selfchecks/replace-availability.spec.ts
//
// Self-check fixtures for when Replace and Blend can run: the reasons and
// their order (several sprites, a pending sprite, the ControlNet support
// asset, the mask's shape, nothing beneath a Blend), the reasons that
// disable the Blend cell, the whole-rect hint, the ControlNet asset in the
// setup check (listed, labelled, never blocking Generate or Refine), and
// the job-redraw action: refused with the same reason before anything is
// sent, an omitted variant following the panel's mode, describeAction
// reporting the reason, and the snapshot reporting the mode.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import { actionDescription, dispatchAction, isAvailable } from '@/application/actions'
import { snapshot } from '@/application/agentBridge'
import {
  disablesBlendCell,
  replaceUnavailableReason,
  replacesWholeRect,
} from '@/application/replaceAvailability'
import type { ModelsInfo, SupportAssetInfo, SupportAssetState } from '@/backend/base'
import { createRasterSurface } from '@/canvas/raster'
import { createEmptySprite } from '@/canvas/sprite'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { SUPPORT_ASSET_LABELS } from '@/composables/useModelsDialog'
import { useSetupCheck } from '@/composables/useSetupCheck'
import { useUiPrefs, type GenerationPanelMode } from '@/composables/useUiPrefs'
import type { Action } from '@/types/action'
import type { CanvasSprite, GenerationParams } from '@/types/canvas'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const PARAMS: GenerationParams = { prompt: 'p', seed: 1, seedMode: 'fixed', model: 'm' }
/** Far from anything else the page's document may hold. */
const FAR = 100_000

function asset(status: SupportAssetState, error: string | null = null): SupportAssetInfo {
  return { status, size_bytes: null, error }
}

function modelsWith(controlnet: SupportAssetInfo): ModelsInfo {
  return {
    models: [],
    installed_catalog_ids: [],
    support_assets: {
      dmd2_lora: asset('ready'),
      taesd_decoder: asset('ready'),
      nsfw_detector: asset('ready'),
      vlm: asset('ready'),
      clip_tokenizers: asset('ready'),
      asr: asset('ready'),
      segmentation: asset('ready'),
      matting: asset('ready'),
      geometry: asset('ready'),
      lama: asset('ready'),
      controlnet,
    },
    features: {},
    disk_usage: { checkpoints_bytes: 0, support_bytes: 0, total_bytes: 0 },
    models_root: '',
    checkpoint_lru_cap: 1,
    size_contract: { alignment: 8, min_area_mp: 0.5, max_area_mp: 1.5 },
  }
}

/** A 64 x 64 sprite at (x, y) whose mask is a soft-edged disc: it has an edge. */
function discSprite(x: number, y: number): CanvasSprite {
  const sprite = createEmptySprite(64, 64, { x, y, scaleX: 1, scaleY: 1, rotation: 0 })
  const mask = createRasterSurface(64, 64)
  const gradient = mask.ctx.createRadialGradient(32, 32, 12, 32, 32, 24)
  gradient.addColorStop(0, 'rgba(255,255,255,1)')
  gradient.addColorStop(1, 'rgba(255,255,255,0)')
  mask.ctx.fillStyle = gradient
  mask.ctx.fillRect(0, 0, 64, 64)
  mask.markDirty()
  sprite.mask = mask
  return sprite
}

/** A 64 x 64 sprite at (x, y) with an empty mask. */
function emptyMaskSprite(x: number, y: number): CanvasSprite {
  const sprite = createEmptySprite(64, 64, { x, y, scaleX: 1, scaleY: 1, rotation: 0 })
  sprite.mask = createRasterSurface(64, 64)
  return sprite
}

export async function runReplaceAvailabilitySelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const doc = useDocumentStore()
  const checkpoints = useCheckpoints()
  const prefs = useUiPrefs()
  const savedModels = checkpoints.modelsInfo.value
  const savedMode = prefs.lastGenerationMode.value
  const realFetch = globalThis.fetch
  let fetchCalls = 0

  // Bottom to top: a plain sprite under `blendable`, then `blendable`
  // (soft disc over it), `alone` (soft disc far from everything), `plain`
  // (a fully set mask), `empty` (an empty mask).
  const under = createEmptySprite(64, 64, { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 })
  const blendable = discSprite(0, 0)
  const alone = discSprite(FAR, FAR)
  const plain = createEmptySprite(64, 64, { x: -FAR, y: FAR, scaleX: 1, scaleY: 1, rotation: 0 })
  const empty = emptyMaskSprite(FAR, -FAR)
  for (const sprite of [under, blendable, alone, plain, empty]) doc.addSprite(sprite)
  const document = () => doc.document.value

  try {
    // -- reasons and their order ----------------------------------------
    const ready = asset('ready')
    const reason = (
      kind: 'replace' | 'blend',
      ids: CanvasSprite[],
      controlnet: SupportAssetInfo | undefined = ready,
    ) =>
      replaceUnavailableReason(
        kind,
        ids.map((s) => s.id),
        document(),
        controlnet,
      )

    check('replace of a soft disc is available', reason('replace', [blendable]), null)
    check('blend of a soft disc over a sprite is available', reason('blend', [blendable]), null)
    check('several sprites come first', reason('replace', [empty, plain], asset('missing')), {
      code: 'several-sprites',
      message: 'Select a single sprite to Replace',
    })
    check(
      'several sprites name the mode',
      reason('blend', [blendable, alone])?.message,
      'Select a single sprite to Blend',
    )

    // A pending sprite: read against a copy of the document in which the
    // empty-mask sprite is still rendering.
    const pendingDoc = {
      ...document(),
      sprites: document().sprites.map((o) =>
        o.id === empty.id
          ? { ...o, status: { kind: 'pending' as const, jobId: 'job-x' as never } }
          : o,
      ),
    }
    check(
      'a pending sprite comes before the asset',
      replaceUnavailableReason('replace', [empty.id], pendingDoc, asset('missing')),
      { code: 'pending', message: 'The selected sprite is still rendering' },
    )

    const label = SUPPORT_ASSET_LABELS['controlnet']
    check('the ControlNet asset is labelled', label, 'Union ControlNet (Replace)')
    check(
      'a downloading asset comes before the mask',
      reason('replace', [empty], asset('downloading')),
      {
        code: 'asset-downloading',
        message: 'Union ControlNet (Replace) is downloading…',
      },
    )
    check(
      'a failed asset gives its error',
      reason('replace', [blendable], asset('failed', 'disk full')),
      {
        code: 'asset-unavailable',
        message: 'Union ControlNet (Replace) is not available: disk full',
      },
    )
    check(
      'a missing asset is unavailable',
      reason('blend', [blendable], asset('missing'))?.message,
      'Union ControlNet (Replace) is not available',
    )
    check('an unknown asset status does not block', reason('replace', [blendable], undefined), null)

    check('an empty mask refuses', reason('replace', [empty]), {
      code: 'empty-mask',
      message: "This sprite's mask is empty: there is nothing to draw anew",
    })
    check('blend of a fully set mask has no edge', reason('blend', [plain]), {
      code: 'no-edge',
      message: "This sprite's mask has no edge to blend",
    })
    check('blend with nothing beneath refuses', reason('blend', [alone]), {
      code: 'nothing-beneath',
      message: 'Nothing beneath this sprite to blend into',
    })
    check('replace with nothing beneath is available', reason('replace', [alone]), null)

    // -- the Blend cell and the whole-rect hint ---------------------------
    check('no edge disables the Blend cell', disablesBlendCell(reason('blend', [plain])), true)
    check(
      'nothing beneath disables the Blend cell',
      disablesBlendCell(reason('blend', [alone])),
      true,
    )
    check(
      'a missing asset leaves the Blend cell enabled',
      disablesBlendCell(reason('blend', [blendable], asset('missing'))),
      false,
    )
    check(
      'several sprites leave the Blend cell enabled',
      disablesBlendCell(reason('blend', [blendable, alone])),
      false,
    )
    check('replace of a fully set mask is allowed', reason('replace', [plain]), null)
    check('a fully set mask redraws the whole rect', replacesWholeRect(plain), true)
    check('a soft disc does not redraw the whole rect', replacesWholeRect(blendable), false)

    // -- the setup check: listed, labelled, never blocking ----------------
    const setup = useSetupCheck()
    for (const status of ['missing', 'downloading', 'failed'] as const) {
      checkpoints.modelsInfo.value = modelsWith(asset(status, status === 'failed' ? 'boom' : null))
      await nextTick()
      const assets = setup.rows.value.find((r) => r.id === 'assets')
      check(`a ${status} ControlNet is listed by its label`, assets?.detail.includes(label!), true)
      check(
        `a ${status} ControlNet never blocks generation`,
        setup.blockers.value.some((b) => b.includes(label!)),
        false,
      )
      check(`a ${status} ControlNet leaves the assets row non-blocking`, assets?.blocking, false)
    }
    checkpoints.modelsInfo.value = modelsWith(asset('ready'))
    await nextTick()
    check(
      'a ready ControlNet counts among all cached assets',
      setup.rows.value.find((r) => r.id === 'assets')?.detail,
      'All required models are installed.',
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
      ...patch,
    })

    checkpoints.modelsInfo.value = modelsWith(asset('downloading'))
    await nextTick()
    fetchCalls = 0
    check(
      'a downloading asset makes replace unavailable',
      isAvailable(redraw([blendable], { variant: 'replace' })),
      false,
    )
    check(
      'a downloading asset keeps refine available',
      isAvailable(redraw([blendable], { variant: 'refine' })),
      true,
    )
    const downloading = await dispatchAction(redraw([blendable], { variant: 'replace' }))
    check('a replace dispatch is refused with the asset reason', downloading, {
      status: 'rejected',
      reason: 'Union ControlNet (Replace) is downloading…',
    })
    check(
      'describeAction reports the asset reason',
      actionDescription('job-redraw', redraw([blendable], { variant: 'replace' })),
      {
        ...actionDescription('job-redraw'),
        available: false,
        unavailableReason: 'Union ControlNet (Replace) is downloading…',
      },
    )

    checkpoints.modelsInfo.value = modelsWith(asset('ready'))
    await nextTick()
    const noEdge = await dispatchAction(redraw([plain], { variant: 'blend' }))
    check('a blend without an edge is refused with its reason', noEdge, {
      status: 'rejected',
      reason: "This sprite's mask has no edge to blend",
    })
    const beneath = await dispatchAction(redraw([alone], { variant: 'blend' }))
    check('a blend with nothing beneath is refused with its reason', beneath, {
      status: 'rejected',
      reason: 'Nothing beneath this sprite to blend into',
    })
    const several = await dispatchAction(redraw([blendable, alone], { variant: 'replace' }))
    check('a replace of two sprites is refused with its reason', several, {
      status: 'rejected',
      reason: 'Select a single sprite to Replace',
    })
    const extend = await dispatchAction(redraw([blendable], { variant: 'blend', extend: true }))
    check('blend with extend is refused with its reason', extend, {
      status: 'rejected',
      reason: 'Extend to fit band applies to Refine only',
    })
    check('nothing was sent for the refused dispatches', fetchCalls, 0)
    check(
      'describeAction of an available candidate gives no reason',
      actionDescription('job-redraw', redraw([blendable], { variant: 'replace' })),
      {
        ...actionDescription('job-redraw'),
        available: true,
      },
    )

    // -- an omitted variant follows the panel's mode ----------------------
    const setMode = async (mode: GenerationPanelMode) => {
      prefs.lastGenerationMode.value = mode
      // Each preference handle syncs through storage on the next tick.
      await nextTick()
      await nextTick()
    }
    await setMode('blend')
    const followsBlend = await dispatchAction(redraw([plain]))
    check('an omitted variant follows Blend', followsBlend, {
      status: 'rejected',
      reason: "This sprite's mask has no edge to blend",
    })
    check('the snapshot reports the panel mode', snapshot().generationMode, 'blend')
    await setMode('replace')
    check(
      'an omitted variant follows Replace (one sprite only)',
      isAvailable(redraw([blendable, alone])),
      false,
    )
    await setMode('generate')
    check(
      'an omitted variant is Refine while the panel shows Generate',
      isAvailable(redraw([blendable, alone])),
      true,
    )
    await setMode('refine')
    check('an omitted variant follows Refine', isAvailable(redraw([plain])), true)
    check('nothing was sent while following the mode', fetchCalls, 0)
  } finally {
    globalThis.fetch = realFetch
    checkpoints.modelsInfo.value = savedModels
    prefs.lastGenerationMode.value = savedMode
    for (const sprite of [under, blendable, alone, plain, empty]) doc.removeSprite(sprite.id)
  }

  return results
}
