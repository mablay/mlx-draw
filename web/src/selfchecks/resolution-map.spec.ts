// src/selfchecks/resolution-map.spec.ts
//
// Dev-only self-check for the resolution map: which sprites count, how
// resolution maps to colour, what is painted where, the hold key,
// and the Sprites Panel's button.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import { createEmptyDocument } from '@/canvas/document'
import { buildResolutionMap, resolutionColor, drawResolutionMap } from '@/canvas/resolutionMap'
import { createRasterSurface } from '@/canvas/raster'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { neutralEffects } from '@/canvas/effects'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, SpriteId } from '@/types/canvas'

interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

/** A 100 px square sprite; `paintedWidth` columns from the left are opaque. */
function square(id: string, x: number, scale: number, paintedWidth = 100): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(100, 100)
  triplet.composite.ctx.clearRect(0, 0, 100, 100)
  triplet.composite.ctx.fillRect(0, 0, paintedWidth, 100)
  return assembleSprite(triplet, {
    id: id as SpriteId,
    name: null,
    transform: { x, y: 0, scaleX: scale, scaleY: scale, rotation: 0 },
    opacity: 1,
    effects: neutralEffects(),
    visible: true,
    status: { kind: 'idle' },
    provenance: null,
  })
}

export async function runResolutionMapSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, actual: unknown, expected: unknown): void {
    const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)]
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  // -- the map -------------------------------------------------------------

  const base = square('zd-base', 0, 2)
  const fine = square('zd-fine', 0, 0.5, 50)
  const tiny = square('zd-tiny', 150, 0.02)
  const empty = square('zd-empty', 0, 100, 0)
  const hidden = { ...square('zd-hidden', 0, 50), visible: false }
  const map = buildResolutionMap({
    ...createEmptyDocument(),
    sprites: [base, fine, tiny, empty, hidden],
  })
  check(
    'empty and hidden sprites are left out',
    map.shapes.map((shape) => shape.sprite.id),
    ['zd-base', 'zd-fine', 'zd-tiny'],
  )
  check('resolution is relative to the coarsest shown sprite', Math.round(map.maxResolution), 100)
  check('an empty document has a map', buildResolutionMap(createEmptyDocument()).maxResolution, 1)

  check(
    'the ends of the ramp',
    [resolutionColor(1, 16), resolutionColor(16, 16)],
    ['rgb(13, 8, 135)', 'rgb(240, 249, 33)'],
  )
  check('each doubling is one equal step', resolutionColor(4, 16), 'rgb(204, 71, 120)')

  const surface = createRasterSurface(220, 220)
  drawResolutionMap(surface.ctx, map, { panX: 10, panY: 10, zoom: 1 })
  const at = (x: number, y: number): string => {
    const [r, g, b, a] = surface.ctx.getImageData(x, y, 1, 1).data
    return a === 0 ? 'clear' : `rgb(${r}, ${g}, ${b})`
  }
  check(
    'the coarse sprite is painted at its place',
    at(100, 150),
    resolutionColor(1, map.maxResolution),
  )
  check('the fine sprite lies on top', at(20, 30), resolutionColor(4, map.maxResolution))
  check('its erased half shows the sprite below', at(50, 30), resolutionColor(1, map.maxResolution))
  check('a tiny sprite is a visible dot', at(163, 12), resolutionColor(100, map.maxResolution))
  check('nothing is painted outside', at(215, 215), 'clear')

  // -- the key ---------------------------------------------------------------

  const { resolutionMapVisible } = useSessionState()
  const key = (type: string, init: KeyboardEventInit, target: EventTarget = window): void => {
    target.dispatchEvent(new KeyboardEvent(type, { ...init, bubbles: true, cancelable: true }))
  }
  const overlay = (): boolean => document.querySelector('.resolution-map') !== null
  const prefs = useUiPrefs()
  const pinnedBefore = prefs.spritesPanelPinned.value
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  try {
    key('keydown', { key: 'z' })
    await nextTick()
    check('holding the key shows the map', [resolutionMapVisible.value, overlay()], [true, true])
    key('keyup', { key: 'z' })
    await nextTick()
    check('releasing it removes the map', [resolutionMapVisible.value, overlay()], [false, false])

    key('keydown', { key: 'z' })
    key('keyup', { key: 'Meta' })
    check('releasing Command ends the hold', resolutionMapVisible.value, false)

    key('keydown', { key: 'z' }, textarea)
    check('text fields keep the key', resolutionMapVisible.value, false)

    // -- the button ----------------------------------------------------------

    prefs.spritesPanelPinned.value = true
    await nextTick()
    const button = document.querySelector('[aria-label="Hold to show the resolution map"]')
    button?.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))
    await nextTick()
    check('pressing the button shows the map', overlay(), true)
    window.dispatchEvent(new PointerEvent('pointerup'))
    await nextTick()
    check('releasing anywhere removes it', overlay(), false)
    button?.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true }))
    check('a right-click does nothing', resolutionMapVisible.value, false)
  } finally {
    prefs.spritesPanelPinned.value = pinnedBefore
    textarea.remove()
    resolutionMapVisible.value = false
  }
  return results
}
