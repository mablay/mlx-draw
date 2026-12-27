// composables/useAreaBrush.ts
//
// The Replace area's brush (@doc docs/frontend/replace-area.md#the-brush):
// one running stroke on the edited sprite's area, stamped by the same local
// rasterizer as every other stroke (tools/brush-stroke). It shares the brush
// size with the brush tool; edge and strength are fixed, because a redraw
// replaces every touched pixel completely and a soft edge would select more
// than it shows. A finished stroke is one undoable area edit, never a
// document command. Module singleton.

import { shallowRef } from 'vue'
import { maskSelection } from '@/canvas/replaceMask'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { beginLocalStroke, type LocalStrokeRasterizer } from '@/tools/brush-stroke'
import { clampBrushSettings, type BrushSettings } from '@/types/brush'
import type { CanvasSprite, RasterSurface, SpriteId, Vector2 } from '@/types/canvas'

/** A running stroke, as the overlay draws it. Replaced on every added point. */
interface LiveAreaStroke {
  spriteId: SpriteId
  /** The area the stroke started from. */
  base: RasterSurface
  erasing: boolean
  rasterizer: LocalStrokeRasterizer
}

const live = shallowRef<LiveAreaStroke | null>(null)

function areaBrushSettings(sizeRatio: number): BrushSettings {
  return clampBrushSettings({ sizeRatio, hardness: 1, opacity: 1 })
}

function rasterize(
  sprite: CanvasSprite,
  base: RasterSurface,
  local: Vector2,
  erasing: boolean,
  sizeRatio: number,
): LocalStrokeRasterizer {
  return beginLocalStroke(
    { kind: 'sprite-alpha', spriteId: sprite.id, mode: erasing ? 'erase' : 'reveal' },
    areaBrushSettings(sizeRatio),
    '',
    base,
    local,
  )
}

/** Commits a stroke; erasing where nothing is selected changes nothing. */
function commit(
  spriteId: SpriteId,
  base: RasterSurface,
  erasing: boolean,
  rasterizer: LocalStrokeRasterizer,
): boolean {
  if (erasing && maskSelection(base).box === null) return false
  const { after } = rasterizer.finish()
  after.markDirty()
  useReplaceArea().setArea(spriteId, after)
  return true
}

function begin(sprite: CanvasSprite, local: Vector2): void {
  const area = useReplaceArea()
  const erasing = area.erasing.value
  const base = area.editBase(sprite, !erasing)
  const { sizeRatio } = useUiPrefs().lastBrushSettings.value
  live.value = {
    spriteId: sprite.id,
    base,
    erasing,
    rasterizer: rasterize(sprite, base, local, erasing, sizeRatio),
  }
}

function addPoints(points: Vector2[]): void {
  const stroke = live.value
  if (!stroke) return
  stroke.rasterizer.addPoints(points)
  live.value = { ...stroke }
}

function end(): void {
  const stroke = live.value
  if (!stroke) return
  live.value = null
  commit(stroke.spriteId, stroke.base, stroke.erasing, stroke.rasterizer)
}

function cancel(): void {
  live.value = null
}

/** One whole stroke at once, for automation; false when it changed nothing. */
function stroke(
  sprite: CanvasSprite,
  points: readonly Vector2[],
  erasing: boolean,
  sizeRatio: number,
): boolean {
  const [first, ...rest] = points
  if (!first) return false
  const base = useReplaceArea().editBase(sprite, !erasing)
  const rasterizer = rasterize(sprite, base, first, erasing, sizeRatio)
  rasterizer.addPoints(rest)
  return commit(sprite.id, base, erasing, rasterizer)
}

export function useAreaBrush() {
  return { live, begin, addPoints, end, cancel, stroke }
}
