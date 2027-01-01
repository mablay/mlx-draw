// src/selfchecks/generation-modes.spec.ts
//
// Self-check fixtures for the Generation Panel's five modes: the stored
// mode read back (the former `redraw` as Refine), the fields each mode
// shows, the redraw a mode and the redraw hotkey run, the mode a result's
// provenance restores, the busy labels, and the redraw action's variant
// rules.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import {
  busyLabel,
  generationPanelFields,
  jobActivityLabel,
  needsControlnet,
  panelModeForProvenance,
  redrawVariantForMode,
  resolveRefine,
  restoredRetain,
} from '@/application/generationModes'
import { dispatchAction, isAvailable } from '@/application/actions'
import { createEmptySprite } from '@/canvas/sprite'
import { useDocumentStore } from '@/composables/useDocumentStore'
import {
  readGenerationPanelMode,
  useUiPrefs,
  type GenerationPanelMode,
} from '@/composables/useUiPrefs'
import { hotkeyBindings } from '@/hotkeys/registry'
import type { Action } from '@/types/action'
import type { GenerationParams, GenerationProvenance } from '@/types/canvas'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const MODE_KEY = 'mlxdraw-last-generation-mode'
const PARAMS_KEY = 'mlxdraw-last-generation-params'

const PARAMS: GenerationParams = { prompt: 'p', seed: 1, seedMode: 'fixed', model: 'm' }

function provenance(patch: Partial<GenerationProvenance>): GenerationProvenance {
  return {
    mode: 'redraw',
    prompt: 'p',
    model: 'm',
    seed: 1,
    seedMode: 'fixed',
    parentSpriteId: null,
    ...patch,
  }
}

export async function runGenerationModesSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  // Stored mode: known values as is, the former name of Refine as Refine,
  // anything else as the default.
  check('stored redraw reads as refine', readGenerationPanelMode('redraw'), 'refine')
  for (const mode of ['generate', 'refine', 'replace', 'blend', 'expand'] as const) {
    check(`stored ${mode} reads as itself`, readGenerationPanelMode(mode), mode)
  }
  check('unknown stored mode reads as generate', readGenerationPanelMode('sketch'), 'generate')
  check('missing stored mode reads as generate', readGenerationPanelMode(null), 'generate')

  // The migration runs when the preference is read.
  const prefs = useUiPrefs()
  const modeBefore = prefs.lastGenerationMode.value
  try {
    localStorage.setItem(MODE_KEY, 'redraw')
    const reread = useUiPrefs()
    check('a stored redraw is read back as refine', reread.lastGenerationMode.value, 'refine')
    // The preference writes storage on the next tick.
    await nextTick()
    check('the migration writes refine back', localStorage.getItem(MODE_KEY), 'refine')
  } finally {
    prefs.lastGenerationMode.value = modeBefore
  }

  // Settings the panel no longer has are dropped, the others stay.
  const paramsBefore = prefs.lastGenerationParams.value
  try {
    const stored = {
      ...PARAMS,
      retainPercent: 65,
      controlnetActivePercent: 50,
      layoutGuidePercent: 50,
    }
    localStorage.setItem(PARAMS_KEY, JSON.stringify(stored))
    check('unknown stored settings are dropped', useUiPrefs().lastGenerationParams.value, {
      ...PARAMS,
      retainPercent: 65,
    })
  } finally {
    prefs.lastGenerationParams.value = paramsBefore
  }

  // Fields per mode: Refine alone shows its own fields, Generate its preview switch.
  check('refine fields', generationPanelFields('refine'), {
    retain: true,
    padding: true,
    band: true,
    autoColor: true,
    livePreview: false,
  })
  for (const mode of ['generate', 'replace', 'blend', 'expand'] as const) {
    check(`${mode} fields`, generationPanelFields(mode), {
      retain: false,
      padding: false,
      band: false,
      autoColor: false,
      livePreview: mode === 'generate',
    })
  }
  // Hold layout: off, Retain sets the start as ever; on, the start is fixed
  // and the Layout guide sets the steps the ControlNet runs in.
  const refine = (patch: Partial<GenerationParams>) => {
    const r = resolveRefine({ ...PARAMS, effort: undefined, ...patch })
    return [r.retainPercent, r.effort, r.guideSteps ?? null, r.controlnet ?? null]
  }
  check('no ControlNet by default', refine({ retainPercent: 70 }), [70, 4, null, null])
  check('off ignores the guide', refine({ retainPercent: 70, holdLayoutPercent: 50 }), [
    70,
    4,
    null,
    null,
  ])
  check(
    'on starts at 30 %',
    refine({ holdLayout: true, holdLayoutPercent: 50, retainPercent: 90 }),
    [30, 4, 2, { strength: 0.5, endAt: 0.5 }],
  )
  check('on defaults to 70 % of the steps', refine({ holdLayout: true }), [
    30,
    4,
    3,
    { strength: 0.5, endAt: 0.75 },
  ])
  check('on keeps a chosen effort', refine({ holdLayout: true, effort: 9 })[1], 9)
  check('on has at least one step', refine({ holdLayout: true, holdLayoutPercent: 5 })[2], 1)
  check(
    'the share follows the effort',
    refine({ holdLayout: true, holdLayoutPercent: 50, effort: 8 })[2],
    4,
  )
  // Every slider position survives being stored as a share.
  const drifted: string[] = []
  for (let effort = 1; effort <= 12; effort++) {
    for (let steps = 1; steps <= effort; steps++) {
      const held = { ...PARAMS, effort, holdLayout: true }
      const once = resolveRefine({ ...held, holdLayoutPercent: (steps / effort) * 100 })
      const twice = resolveRefine({ ...held, holdLayoutPercent: once.holdLayoutPercent })
      if (once.guideSteps !== steps || twice.guideSteps !== steps) {
        drifted.push(`${steps} / ${effort}`)
      }
    }
  }
  check('stored shares give the same steps', drifted, [])
  check(
    'who needs the ControlNet',
    [
      needsControlnet('generate', { ...PARAMS, holdLayout: true }),
      needsControlnet('refine', PARAMS),
      needsControlnet('refine', { ...PARAMS, holdLayout: true }),
      needsControlnet('replace', PARAMS),
    ],
    [false, false, true, true],
  )

  // Selecting a result: Retain and the guide never overwrite each other.
  const held = { ...PARAMS, retainPercent: 65, holdLayout: true, holdLayoutPercent: 80 }
  check(
    'a held result brings its guide back',
    restoredRetain(provenance({ retainPercent: 30, holdLayoutPercent: 50 }), {
      ...held,
      holdLayout: false,
    }),
    { retainPercent: 65, holdLayout: true, holdLayoutPercent: 50 },
  )
  check(
    'a plain result turns the switch off',
    restoredRetain(provenance({ retainPercent: 40 }), held),
    {
      retainPercent: 40,
      holdLayout: false,
      holdLayoutPercent: 80,
    },
  )
  check(
    'a Replace result changes nothing',
    restoredRetain(provenance({ variant: 'replace' }), held),
    {
      retainPercent: 65,
      holdLayout: true,
      holdLayoutPercent: 80,
    },
  )

  // The redraw a mode runs (the panel's redraw hotkey and the prompt's
  // keydown): the mode itself, Refine while Generate shows.
  const modes: GenerationPanelMode[] = ['generate', 'refine', 'replace', 'blend', 'expand']
  check('redraw variant per mode', modes.map(redrawVariantForMode), [
    'refine',
    'refine',
    'replace',
    'blend',
    'expand',
  ])
  check('busy labels', modes.map(busyLabel), [
    'Generating…',
    'Refining…',
    'Replacing…',
    'Blending…',
    'Expanding…',
  ])
  check(
    'job notices name the activity',
    [null, 'refine', 'replace', 'blend', 'expand'].map((v) => jobActivityLabel(v as never)),
    ['Generation', 'Refine', 'Replace', 'Blend', 'Expand'],
  )

  // The redraw hotkey builds its action from the panel's mode.
  const redrawBinding = hotkeyBindings.find((b) => b.id === 'redraw-selected')
  check('the redraw hotkey is bound', redrawBinding !== undefined, true)

  // Provenance restores the mode.
  check(
    'text-to-image restores generate',
    panelModeForProvenance(provenance({ mode: 'text-to-image' })),
    'generate',
  )
  check('redraw without variant restores refine', panelModeForProvenance(provenance({})), 'refine')
  for (const variant of ['refine', 'replace', 'blend', 'expand'] as const) {
    check(
      `redraw ${variant} restores ${variant}`,
      panelModeForProvenance(provenance({ variant })),
      variant,
    )
  }

  // The redraw action's variant rules: Replace and Blend take one id and no
  // extend; Refine keeps the selection-bbox path. Explicit variants here; an
  // omitted one follows the panel's mode (replace-availability checks).
  const doc = useDocumentStore()
  const tf = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
  const FRAME_RIGHT = { left: 0, top: 0, right: 32, bottom: 0 }
  const a = createEmptySprite(32, 32, tf)
  const b = createEmptySprite(32, 32, tf)
  doc.addSprite(a)
  doc.addSprite(b)
  try {
    const redraw = (patch: Partial<Extract<Action, { type: 'job-redraw' }>>): Action => ({
      type: 'job-redraw',
      spriteIds: [a.id],
      params: PARAMS,
      ...patch,
    })
    check('refine of one sprite is available', isAvailable(redraw({ variant: 'refine' })), true)
    check(
      'refine of two sprites is available',
      isAvailable(redraw({ spriteIds: [a.id, b.id], variant: 'refine' })),
      true,
    )
    check('replace of one sprite is available', isAvailable(redraw({ variant: 'replace' })), true)
    check(
      'replace of two sprites is unavailable',
      isAvailable(redraw({ spriteIds: [a.id, b.id], variant: 'replace' })),
      false,
    )
    check(
      'blend with extend is unavailable',
      isAvailable(redraw({ variant: 'blend', extend: true })),
      false,
    )
    check(
      'refine with extend stays available',
      isAvailable(redraw({ variant: 'refine', extend: false })),
      true,
    )
    // An empty sprite's mask is fully set: Blend is refused with the
    // shape's own reason before anything is sent.
    const blended = await dispatchAction(redraw({ variant: 'blend' }))
    check('a blend of a fully set mask is refused with its reason', blended, {
      status: 'rejected',
      reason: "This sprite's mask has no edge to blend",
    })
    // Expand runs with the frame it names (or the session frame): a zero
    // frame, several sprites and a frame outside Expand are refused before
    // anything is sent.
    check(
      'expand with a zero frame is refused with its reason',
      await dispatchAction(redraw({ variant: 'expand' })),
      { status: 'rejected', reason: 'Drag an edge of the frame outward' },
    )
    check(
      'expand of two sprites is refused with its reason',
      await dispatchAction(
        redraw({ spriteIds: [a.id, b.id], variant: 'expand', expand: FRAME_RIGHT }),
      ),
      { status: 'rejected', reason: 'Select a single sprite to Expand' },
    )
    check(
      'a frame outside Expand is unavailable',
      isAvailable(redraw({ variant: 'refine', expand: FRAME_RIGHT })),
      false,
    )
    check(
      'expand with a frame is available',
      isAvailable(redraw({ variant: 'expand', expand: FRAME_RIGHT })),
      true,
    )
  } finally {
    doc.removeSprite(a.id)
    doc.removeSprite(b.id)
  }

  return results
}
