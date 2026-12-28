// composables/useReplacePreview.ts
//
// What a Replace, Blend or Patch would cover, shown on the canvas while the
// pointer is over the Generation Panel
// (@doc docs/frontend/replace-area.md#what-the-canvas-shows). For Replace
// and Blend that is exactly the change mask a submission would send, with
// Replace's strip fainter beside it
// (@doc docs/backend/replace.md#shapes-that-work), on a reduced copy, with
// the crop the backend renders as a dashed outline
// (@doc docs/backend/replace.md#the-extract). Over the Patch button it is
// the area a patch would fill. A run that ends under a resting pointer
// changes the selected sprite and stays quiet until the pointer enters the
// panel again, so the result shows clean.
//
// The shape depends on the selection (Replace's area, Blend's alpha mask),
// the sprite's raster size, the mode and the scene's bounds in the sprite's
// frame (the crop stays inside the picture,
// @doc docs/frontend/redraw-modes.md#the-crop), so it is rebuilt only when
// one of those changes. A refused shape (nothing selected, Blend without an
// edge) shows nothing.
//
// Module-level state: every caller shares the hover and the last built shape.

import { computed, ref } from 'vue'
import { changeTintSurface } from '@/canvas/changeMask'
import { spriteWorldTransform } from '@/canvas/geometry'
import {
  reducedReplaceShape,
  sceneBoundsInSource,
  type ReplaceCrop,
  type ReplaceShapeKind,
  type SelectionBox,
} from '@/canvas/replaceMask'
import { sourceFittingTransform } from '@/canvas/sprite'
import { useAreaPatch } from '@/composables/useAreaPatch'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { documentWithout, useReplaceArea } from '@/composables/useReplaceArea'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs, type GenerationPanelMode } from '@/composables/useUiPrefs'
import type { CanvasSprite, RasterSurface, SpriteId, Transform, Vector2 } from '@/types/canvas'
import type { ToolId } from '@/types/tool'

/** The sprite a Replace or Blend tint is shown for, and which shape. */
export interface ReplaceTintTarget {
  sprite: CanvasSprite
  kind: ReplaceShapeKind
  /** What is selected on it, when not its alpha mask. */
  selection?: RasterSurface
}

/**
 * The single idle sprite a Replace or Blend would act on: the Generate tool
 * in Replace or Blend mode with exactly one idle sprite selected, else null.
 * A pending sprite (the running job's result) shows no tint.
 */
export function replaceTintTarget(
  tool: ToolId,
  mode: GenerationPanelMode,
  selectedIds: ReadonlySet<SpriteId>,
  sprites: readonly CanvasSprite[],
): ReplaceTintTarget | null {
  if (tool !== 'generate') return null
  if (mode !== 'replace' && mode !== 'blend') return null
  if (selectedIds.size !== 1) return null
  const [id] = selectedIds
  const sprite = sprites.find((o) => o.id === id)
  if (!sprite || sprite.status.kind !== 'idle') return null
  return { sprite, kind: mode }
}

/** Where a shape of `width`×`height` over `crop` lies in the world, and the crop's outline. */
export interface ReplaceTintPlacement {
  /** The mask's world placement: the result sprite's, at this resolution. */
  transform: Transform
  /** The crop's four world corners, clockwise from its top-left in the sprite's frame. */
  outline: Vector2[]
}

/**
 * Place a shape over `crop` in the world: the same source-fitting transform
 * the result sprite takes, at the shape's resolution, and the crop's
 * corners through the sprite's own transform (rotation included).
 */
export function replaceTintPlacement(
  sprite: CanvasSprite,
  crop: ReplaceCrop,
  width: number,
  height: number,
): ReplaceTintPlacement {
  const m = crop.margins
  const right = sprite.content.width + m.right
  const bottom = sprite.content.height + m.bottom
  const world = spriteWorldTransform(sprite)
  return {
    transform: sourceFittingTransform(sprite, width, height, m),
    outline: [
      world.point({ x: -m.left, y: -m.top }),
      world.point({ x: right, y: -m.top }),
      world.point({ x: right, y: bottom }),
      world.point({ x: -m.left, y: bottom }),
    ],
  }
}

/** The last built shape and the inputs it was built from. */
interface ShapeCache {
  spriteId: SpriteId
  mask: RasterSurface
  width: number
  height: number
  kind: ReplaceShapeKind
  /** The scene's bounds in the sprite's frame, as a key. */
  scene: string
  shape: { crop: ReplaceCrop; surface: RasterSurface } | null
}

let cache: ShapeCache | null = null

/**
 * The reduced shape for `target`, rebuilt only when its mask, size, kind or
 * the scene's bounds in its frame changed.
 */
function shapeFor(target: ReplaceTintTarget, scene: SelectionBox | null): ShapeCache['shape'] {
  const { sprite, kind } = target
  const mask = target.selection ?? sprite.mask
  const { width, height } = sprite.content
  const sceneKey = scene
    ? [scene.x0, scene.y0, scene.x1, scene.y1].map((v) => Math.round(v)).join(',')
    : ''
  if (
    cache &&
    cache.spriteId === sprite.id &&
    cache.mask === mask &&
    cache.width === width &&
    cache.height === height &&
    cache.kind === kind &&
    cache.scene === sceneKey
  ) {
    return cache.shape
  }
  const built = reducedReplaceShape(sprite, kind, scene, mask)
  const shape = built.ok
    ? { crop: built.shape.crop, surface: changeTintSurface(built.shape.mask) }
    : null
  cache = { spriteId: sprite.id, mask, width, height, kind, scene: sceneKey, shape }
  return shape
}

/** The part of the panel the pointer is over. */
export type PanelHover = 'panel' | 'patch' | null

const hover = ref<PanelHover>(null)
/** The selection the pointer entered the panel with. */
const entered = ref('')

const selectionKey = (): string => [...useSessionState().selectedSpriteIds.value].join(',')

/** Reports the pointer over the panel; `null` when it left. */
function setHover(next: PanelHover): void {
  if (hover.value === null && next !== null) entered.value = selectionKey()
  hover.value = next
}

export function useReplacePreview() {
  const doc = useDocumentReader()
  const session = useSessionState()
  const prefs = useUiPrefs()

  /** Where the pointer is, or null while the preview stays quiet. */
  const shownFor = computed<PanelHover>(() =>
    hover.value !== null && entered.value === selectionKey() ? hover.value : null,
  )

  const target = computed(() =>
    replaceTintTarget(
      session.activeTool.value,
      prefs.lastGenerationMode.value,
      session.selectedSpriteIds.value,
      doc.sprites.value,
    ),
  )

  // Rebuilds only when the selection, the raster size, the kind or the
  // scene's bounds in the sprite's frame change; the crop stays inside the
  // scene, so moving the sprite or the picture around it can move the crop.
  const covered = computed(() => {
    const t = target.value
    if (!t || shownFor.value === null) return null
    if (t.kind !== 'replace') {
      const shape = shapeFor(t, sceneBoundsInSource(doc.document.value, t.sprite))
      return shape && { sprite: t.sprite, shape }
    }
    // An unpainted result shows the source and area it runs again.
    const run = useReplaceArea().targetFor(t.sprite.id)
    if (!run) return null
    const shape = shapeFor(
      { sprite: run.source, kind: 'replace', selection: run.area },
      sceneBoundsInSource(documentWithout(doc.document.value, run.hide), run.source),
    )
    return shape && { sprite: run.source, shape }
  })

  /** The tint's source, its world placement and the crop's outline, while shown. */
  const tint = computed(() => {
    const t = target.value
    if (t?.kind === 'replace' && shownFor.value === 'patch') {
      const patch = useAreaPatch().preview(t.sprite.id)
      return patch && { ...patch, outline: null }
    }
    const c = covered.value
    if (!c) return null
    const { surface, crop } = c.shape
    return { surface, ...replaceTintPlacement(c.sprite, crop, surface.width, surface.height) }
  })

  return { target, tint, setHover }
}
