// composables/useObjectPick.ts
//
// Object picks for the Replace area
// (@doc docs/frontend/replace-area.md#picking-objects): while Object is
// chosen, hovering the sprite asks the segmenter what lies under the pointer
// and shows the shape a click would add (or, with alt, take out).
//
// The segmenter sees the flattened picture over the sprite's rect, rendered
// in the sprite's own frame, so points and masks map to the sprite's pixels
// by scale alone, at any rotation. That picture is rebuilt when the visible
// scene changes and encoded once per picture.
//
// One request runs at a time and the newest pointer wins. A press uses the
// answer already shown for its exact point, else it asks and applies the
// answer when it arrives; an answer for a picture, sprite or point that is
// no longer current is dropped. Module singleton.

import { computed, effectScope, ref, shallowRef, watch, type ComputedRef } from 'vue'
import { segmentEntity } from '@/backend/segment'
import { maskFromLuminance } from '@/canvas/mask'
import { createRasterSurface } from '@/canvas/raster'
import { extractFlattenedClip } from '@/canvas/render'
import { combineAreas, objectArea } from '@/canvas/replaceArea'
import {
  decodeCandidates,
  encodeScope,
  formatSegmentFailure,
  PAINTED_ALPHA_MIN,
  type MagicMaskLiveMask,
} from '@/composables/magicMaskSteps'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useToastStore } from '@/composables/useToastStore'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, RasterSurface, SpriteId, Vector2 } from '@/types/canvas'

const HOVER_DEBOUNCE_MS = 10

/** The picture the segmenter sees for one sprite. */
interface PickScope {
  sprite: CanvasSprite
  surface: RasterSurface
  encoded: Promise<Blob | null>
}

/** The segmenter's shapes for one point, small to large, built on first use. */
interface PickAnswer {
  scope: PickScope
  point: Vector2
  masks: MagicMaskLiveMask[]
  chosen: number
  shapes: Map<number, RasterSurface | null>
}

const answer = shallowRef<PickAnswer | null>(null)
/** The size chosen with Tab; kept while hovering on, dropped by a pick. Null follows the backend. */
const sizeChoice = ref<number | null>(null)
/** Whether a press would take the object out (alt is held). */
const removing = ref(false)
const busy = ref(false)

let pointer: Vector2 | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let controller: AbortController | null = null
/** Names the newest request; an older one never installs its answer. */
let generation = 0

let scope: ComputedRef<PickScope | null> | null = null

function start(): ComputedRef<PickScope | null> {
  if (scope) return scope
  const doc = useDocumentReader()
  const area = useReplaceArea()
  const prefs = useUiPrefs()
  return (scope = effectScope(true).run(() => {
    const editedId = computed<SpriteId | null>(() =>
      prefs.replaceAreaTool.value === 'object' ? (area.editing.value?.id ?? null) : null,
    )
    const current = computed<PickScope | null>(() => {
      const id = editedId.value
      const sprite = id ? doc.sprites.value.find((o) => o.id === id) : undefined
      if (!sprite) return null
      // A raster edit keeps the composite's identity, so its inputs are read too.
      for (const o of doc.sprites.value) {
        void o.content
        void o.mask
      }
      return scopeOf(sprite)
    })
    // Another sprite, tool or picture: whatever was shown or asked is void.
    watch(current, reset)
    return current
  })!)
}

function scopeOf(sprite: CanvasSprite): PickScope {
  const surface = extractFlattenedClip(useDocumentReader().document.value, sprite.id)
  return { sprite, surface, encoded: encodeScope(surface) }
}

function reset(): void {
  if (timer !== null) clearTimeout(timer)
  timer = null
  controller?.abort()
  controller = null
  generation++
  pointer = null
  answer.value = null
  sizeChoice.value = null
  busy.value = false
}

/** Whether `local` (sprite pixels) lies on the picture. */
function onPicture({ sprite, surface }: PickScope, local: Vector2): boolean {
  const x = Math.floor((local.x / sprite.content.width) * surface.width)
  const y = Math.floor((local.y / sprite.content.height) * surface.height)
  if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) return false
  return (surface.ctx.getImageData(x, y, 1, 1).data[3] ?? 0) >= PAINTED_ALPHA_MIN
}

/** Asks for the object at `point`; null when superseded. Failures throw. */
async function ask(scopeNow: PickScope, point: Vector2): Promise<PickAnswer | null> {
  controller?.abort()
  const mine = new AbortController()
  controller = mine
  const id = ++generation
  busy.value = true
  try {
    const image = await scopeNow.encoded
    if (id !== generation) return null
    if (!image) throw new Error('scope encode failed')
    const { width, height } = scopeNow.sprite.content
    const result = await segmentEntity(
      image,
      [{ x: point.x / width, y: point.y / height, label: 1 }],
      { signal: mine.signal },
    )
    const masks = await decodeCandidates(result)
    if (id !== generation) return null
    const next: PickAnswer = {
      scope: scopeNow,
      point,
      masks,
      chosen: result.chosen,
      shapes: new Map(),
    }
    answer.value = next
    return next
  } catch (err) {
    if (id !== generation) return null
    throw err
  } finally {
    if (id === generation) {
      controller = null
      busy.value = false
    }
  }
}

function indexIn({ masks, chosen }: PickAnswer): number {
  const index = sizeChoice.value ?? chosen
  return Math.min(Math.max(index, 0), masks.length - 1)
}

/** The grown shape a press on `from` would use, in the sprite's own pixels. */
function shapeOf(from: PickAnswer): RasterSurface | null {
  const index = indexIn(from)
  const known = from.shapes.get(index)
  if (known !== undefined) return known
  const mask = from.masks[index]
  let shape: RasterSurface | null = null
  if (mask) {
    const matte = createRasterSurface(mask.width, mask.height)
    maskFromLuminance(matte, mask.surface.canvas, {
      x: 0,
      y: 0,
      width: mask.width,
      height: mask.height,
    })
    const { width, height } = from.scope.sprite.content
    shape = objectArea(matte, width, height)
  }
  from.shapes.set(index, shape)
  return shape
}

const preview = computed(() => {
  const shown = answer.value
  if (!shown || shown.scope !== start().value) return null
  const surface = shapeOf(shown)
  return surface
    ? { sprite: shown.scope.sprite, surface, mode: removing.value ? 'subtract' : 'add' }
    : null
})

/** The pointer over the canvas, in the edited sprite's pixels; null when it left. */
function notePointer(local: Vector2 | null, alt = false): void {
  removing.value = alt
  const scopeNow = start().value
  if (!scopeNow || !local || !onPicture(scopeNow, local)) {
    pointer = null
    // A press still waiting for its answer finishes; only the hover ends.
    if (!busy.value) answer.value = null
    return
  }
  pointer = { ...local }
  arm()
}

function arm(): void {
  if (timer !== null) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    const scopeNow = start().value
    if (!scopeNow || !pointer) return
    if (busy.value) return arm() // the newest pointer goes next
    const shown = answer.value
    if (shown && shown.point.x === pointer.x && shown.point.y === pointer.y) return
    // A failed hover stays quiet; a press reports its own failure.
    void ask(scopeNow, pointer).catch(() => {
      answer.value = null
    })
  }, HOVER_DEBOUNCE_MS)
}

/** Whether Tab belongs to the pick: sizes to go through, or an answer on its way. */
function canCycle(): boolean {
  return busy.value || (answer.value?.masks.length ?? 0) > 1
}

/** Tab: the next size, wrapping. */
function cycle(): void {
  const shown = answer.value
  if (shown && shown.masks.length > 1) sizeChoice.value = (indexIn(shown) + 1) % shown.masks.length
}

/**
 * Adds the object at `local` to `sprite`'s area, or takes it out. Resolves
 * to null when it did, else to the reason; a failed request also toasts.
 */
async function pick(
  sprite: CanvasSprite,
  local: Vector2,
  mode: 'add' | 'subtract',
): Promise<string | null> {
  const hovered = start().value
  const scopeNow = hovered?.sprite.id === sprite.id ? hovered : scopeOf(sprite)
  if (!onPicture(scopeNow, local)) return 'There is no picture at this point'
  if (timer !== null) clearTimeout(timer)
  timer = null
  let found = answer.value
  if (found?.scope !== scopeNow || found.point.x !== local.x || found.point.y !== local.y) {
    try {
      found = await ask(scopeNow, { ...local })
    } catch (err) {
      const reason = formatSegmentFailure(err)
      useToastStore().push(reason, 'error')
      return reason
    }
  }
  if (!found) return 'Another pick replaced this one'
  const shape = shapeOf(found)
  if (!shape) return 'No object found at this point'
  const area = useReplaceArea()
  area.setArea(sprite.id, combineAreas(area.editBase(sprite, mode === 'add'), shape, mode))
  sizeChoice.value = null
  return null
}

export function useObjectPick() {
  start()
  return { preview, busy, notePointer, canCycle, cycle, pick }
}
