// composables/useReplacePreview.ts
//
// The always-on preview of a Replace or Blend redraw: while the Generate
// tool is active in Replace or Blend mode with exactly one idle sprite
// selected, the stage tints exactly the change mask a submission would send
// (@doc docs/backend/replace.md#shapes-that-work), on a reduced copy, and
// outlines the crop the backend will render
// (@doc docs/backend/replace.md#the-extract) with a dashed line. Refine's
// own tint (composables/useChangeMaskPreview) shows only while the user
// adjusts or points at its controls; this one needs no gesture, because
// Replace and Blend have no controls that shape the mask.
//
// The shape depends on the sprite's mask, its raster size, the mode and the
// scene's bounds in the sprite's frame (the crop stays inside the picture,
// @doc docs/frontend/redraw-modes.md#the-crop), so it is rebuilt only when
// one of those changes: a mask edit replaces the mask surface (brush stroke
// commit, undo, redo, invert), a different sprite is selected, the mode
// switches, or the sprite or the picture around it moves. A refused shape
// (empty mask, Blend without an edge) shows nothing.
//
// Module-level cache: every caller shares the last built shape.

import { computed } from 'vue'
import { changeMaskSurface } from '@/canvas/changeMask'
import { spriteWorldTransform } from '@/canvas/geometry'
import {
  reducedReplaceShape,
  sceneBoundsInSource,
  type ReplaceCrop,
  type ReplaceShapeKind,
  type SelectionBox,
} from '@/canvas/replaceMask'
import { sourceFittingTransform } from '@/canvas/sprite'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs, type GenerationPanelMode } from '@/composables/useUiPrefs'
import type { CanvasSprite, RasterSurface, SpriteId, Transform, Vector2 } from '@/types/canvas'
import type { ToolId } from '@/types/tool'

/** The sprite a Replace or Blend tint is shown for, and which shape. */
export interface ReplaceTintTarget {
  sprite: CanvasSprite
  kind: ReplaceShapeKind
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
  const mask = sprite.mask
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
  const built = reducedReplaceShape(sprite, kind, scene)
  const shape = built.ok
    ? { crop: built.shape.crop, surface: changeMaskSurface(built.shape.mask) }
    : null
  cache = { spriteId: sprite.id, mask, width, height, kind, scene: sceneKey, shape }
  return shape
}

export function useReplacePreview() {
  const doc = useDocumentReader()
  const session = useSessionState()
  const prefs = useUiPrefs()

  const target = computed(() =>
    replaceTintTarget(
      session.activeTool.value,
      prefs.lastGenerationMode.value,
      session.selectedSpriteIds.value,
      doc.sprites.value,
    ),
  )

  // Rebuilds only when the mask identity, the raster size, the kind or the
  // scene's bounds in the sprite's frame change; the crop stays inside the
  // scene, so moving the sprite or the picture around it can move the crop.
  const shape = computed(() => {
    const t = target.value
    if (!t) return null
    void t.sprite.mask
    void t.sprite.content.width
    void t.sprite.content.height
    return shapeFor(t, sceneBoundsInSource(doc.document.value, t.sprite))
  })

  /** The tint's source, its world placement and the crop's outline, while shown. */
  const tint = computed(() => {
    const t = target.value
    const s = shape.value
    if (!t || !s) return null
    void t.sprite.transform.x
    void t.sprite.transform.y
    void t.sprite.transform.scaleX
    void t.sprite.transform.scaleY
    void t.sprite.transform.rotation
    const placement = replaceTintPlacement(t.sprite, s.crop, s.surface.width, s.surface.height)
    return { surface: s.surface, ...placement }
  })

  return { target, tint }
}
