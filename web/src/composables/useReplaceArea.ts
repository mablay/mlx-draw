// composables/useReplaceArea.ts
//
// The Replace area as session state (@doc docs/frontend/replace-area.md):
// per sprite, a selection surface in the sprite's own pixels, with its own
// undo history. It is never part of the document and never touches the
// sprite's alpha mask. Edits replace the surface, so its identity names one
// state of the area.
//
// `targetFor` is the one answer to "what would Patch or Replace on this
// sprite work on", read by the canvas, the panel, the hotkeys and the
// actions. In order:
//
// 1. the sprite's own area, once it holds anything;
// 2. for a Patch or Replace result: the source and area it was made from, so
//    the same area runs again, with the earlier results of it hidden;
// 3. for an empty sprite that was never edited: its mask, the whole rect
//    unless the user painted it.
//
// A quarter turn of a sprite's rasters turns its area along; a crop replaces
// its pixel grid and drops the area; loading another document drops everything. Module singleton.

import { computed, effectScope, ref, shallowReactive, watch, type Ref } from 'vue'
import { isCompositeEmpty } from '@/canvas/bounds'
import { turnRaster, type QuarterTurns } from '@/canvas/orientation'
import { createRasterSurface } from '@/canvas/raster'
import { invertArea } from '@/canvas/replaceArea'
import { maskSelection } from '@/canvas/replaceMask'
import {
  onSpriteRastersReplaced,
  onSpriteRastersTurned,
  useDocumentStore,
} from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs, type GenerationPanelMode } from '@/composables/useUiPrefs'
import type { CanvasSprite, Document, RasterSurface, SpriteId } from '@/types/canvas'

/** One sprite's edited area; a null surface is an area never edited. */
interface AreaState {
  surface: RasterSurface | null
  undo: readonly (RasterSurface | null)[]
  redo: readonly (RasterSurface | null)[]
}

/** What a Patch or Replace result was made from. */
interface Attempt {
  sourceId: SpriteId
  area: RasterSurface
  kind: 'patch' | 'replace'
}

/** What Patch and Replace work on for a selected sprite. */
export interface ReplaceTarget {
  /** The sprite whose pixels and frame the area is in. */
  source: CanvasSprite
  area: RasterSurface
  /** The visible earlier results of the same area, hidden while it runs again. */
  hide: SpriteId[]
  /** Set when an unpainted result runs its own area again: how it was made. */
  rerunOf: Attempt['kind'] | null
}

/** Undo steps kept per sprite. */
const HISTORY_CAP = 30

const areas = shallowReactive(new Map<SpriteId, AreaState>())
const attempts = shallowReactive(new Map<SpriteId, Attempt>())
/** Whether the brush takes area away instead of adding it. */
const erasing = ref(false)

/** The panel's mode, read through one lasting preference ref. */
let mode: Ref<GenerationPanelMode> | null = null

let started = false
function start(): void {
  if (started) return
  started = true
  onSpriteRastersTurned(turnAreas)
  onSpriteRastersReplaced(dropAreas)
  const doc = useDocumentStore()
  effectScope(true).run(() => {
    mode = useUiPrefs().lastGenerationMode
    watch(
      () => doc.document.value,
      () => {
        areas.clear()
        attempts.clear()
      },
      { flush: 'sync' },
    )
  })
}

function spriteById(id: SpriteId): CanvasSprite | undefined {
  return useDocumentStore().sprites.value.find((o) => o.id === id)
}

/** `surface` when it is still the size of `sprite`'s raster, else null. */
function fitting(sprite: CanvasSprite, surface: RasterSurface | null): RasterSurface | null {
  if (!surface) return null
  const { width, height } = sprite.content
  return surface.width === width && surface.height === height ? surface : null
}

function hasSelection(surface: RasterSurface): boolean {
  return maskSelection(surface).box !== null
}

const emptyContent = new WeakMap<RasterSurface, boolean>()
/** Whether the sprite's content holds no pixels; scanned once per content surface. */
function isEmptySprite(sprite: CanvasSprite): boolean {
  let empty = emptyContent.get(sprite.content)
  if (empty === undefined) {
    empty = isCompositeEmpty(sprite.content)
    emptyContent.set(sprite.content, empty)
  }
  return empty
}

/** The area `sprite` itself holds: the edited one, or an empty sprite's starting area. */
function ownArea(sprite: CanvasSprite): RasterSurface | null {
  const state = areas.get(sprite.id)
  const edited = fitting(sprite, state?.surface ?? null)
  if (edited) return edited
  if (attempts.has(sprite.id) || !isEmptySprite(sprite)) return null
  return sprite.mask
}

/** See the header; null when nothing is selected to work on. */
function targetFor(spriteId: SpriteId): ReplaceTarget | null {
  const sprite = spriteById(spriteId)
  if (!sprite) return null
  const own = ownArea(sprite)
  if (own && hasSelection(own)) return { source: sprite, area: own, hide: [], rerunOf: null }
  const attempt = attempts.get(spriteId)
  const source = attempt ? spriteById(attempt.sourceId) : undefined
  if (!attempt || !source || source.status.kind !== 'idle') return null
  if (!fitting(source, attempt.area)) return null
  return { source, area: attempt.area, hide: visibleAttemptsOf(attempt), rerunOf: attempt.kind }
}

function visibleAttemptsOf({ sourceId, area }: Attempt): SpriteId[] {
  return useDocumentStore()
    .sprites.value.filter((sprite) => {
      const other = attempts.get(sprite.id)
      return sprite.visible && other?.area === area && other.sourceId === sourceId
    })
    .map((sprite) => sprite.id)
}

/** Remembers what a Patch or Replace result was made from, so it can run again. */
function recordAttempt(resultId: SpriteId, target: ReplaceTarget, kind: Attempt['kind']): void {
  attempts.set(resultId, { sourceId: target.source.id, area: target.area, kind })
}

/** Sets a sprite's area as one undoable edit. Ignored for a surface of the wrong size. */
function setArea(spriteId: SpriteId, surface: RasterSurface): void {
  const sprite = spriteById(spriteId)
  if (!sprite || !fitting(sprite, surface)) return
  const state = areas.get(spriteId)
  areas.set(spriteId, {
    surface,
    undo: [...(state?.undo ?? []), state?.surface ?? null].slice(-HISTORY_CAP),
    redo: [],
  })
}

/**
 * The surface an edit of `sprite` starts from. Adding to an area the user
 * never edited starts a fresh one, so an empty sprite's whole-rect start does
 * not swallow the first stroke; every other edit works on what is shown.
 */
function editBase(sprite: CanvasSprite, adding: boolean): RasterSurface {
  const edited = fitting(sprite, areas.get(sprite.id)?.surface ?? null)
  const base = edited ?? (adding ? null : ownArea(sprite))
  return base ?? createRasterSurface(sprite.content.width, sprite.content.height)
}

function clear(spriteId: SpriteId): void {
  const sprite = spriteById(spriteId)
  const own = sprite ? ownArea(sprite) : null
  if (!sprite || !own || !hasSelection(own)) return
  setArea(spriteId, createRasterSurface(sprite.content.width, sprite.content.height))
}

function invert(spriteId: SpriteId): void {
  const sprite = spriteById(spriteId)
  if (sprite) setArea(spriteId, invertArea(editBase(sprite, false)))
}

/** Selects what the sprite's alpha mask shows: a cut-out's shape, a plain picture's rect. */
function selectSpriteShape(spriteId: SpriteId): void {
  const sprite = spriteById(spriteId)
  if (sprite) setArea(spriteId, sprite.mask)
}

function canUndo(spriteId: SpriteId): boolean {
  return (areas.get(spriteId)?.undo.length ?? 0) > 0
}

function canRedo(spriteId: SpriteId): boolean {
  return (areas.get(spriteId)?.redo.length ?? 0) > 0
}

function undo(spriteId: SpriteId): void {
  const state = areas.get(spriteId)
  if (!state || state.undo.length === 0) return
  areas.set(spriteId, {
    surface: state.undo[state.undo.length - 1] ?? null,
    undo: state.undo.slice(0, -1),
    redo: [...state.redo, state.surface],
  })
}

function redo(spriteId: SpriteId): void {
  const state = areas.get(spriteId)
  if (!state || state.redo.length === 0) return
  areas.set(spriteId, {
    surface: state.redo[state.redo.length - 1] ?? null,
    undo: [...state.undo, state.surface],
    redo: state.redo.slice(0, -1),
  })
}

/** Turns a sprite's area, its history and the areas of its results along with its rasters. */
function turnAreas(spriteId: SpriteId, turns: QuarterTurns): void {
  // One turned copy per surface, so results of one area keep sharing it.
  const turned = new Map<RasterSurface, RasterSurface>()
  const turn = (surface: RasterSurface): RasterSurface => {
    const known = turned.get(surface)
    if (known) return known
    const next = turnRaster(surface, turns)
    turned.set(surface, next)
    return next
  }
  const turnAll = (list: readonly (RasterSurface | null)[]) => list.map((s) => (s ? turn(s) : null))
  const state = areas.get(spriteId)
  if (state) {
    areas.set(spriteId, {
      surface: state.surface ? turn(state.surface) : null,
      undo: turnAll(state.undo),
      redo: turnAll(state.redo),
    })
  }
  for (const [id, attempt] of attempts) {
    if (attempt.sourceId === spriteId) attempts.set(id, { ...attempt, area: turn(attempt.area) })
  }
}

/**
 * Drops a sprite's area and the reruns made from it. A new raster can have
 * the old one's size and still show another part of the picture.
 */
function dropAreas(spriteId: SpriteId): void {
  areas.delete(spriteId)
  for (const [id, attempt] of attempts) {
    if (attempt.sourceId === spriteId) attempts.delete(id)
  }
}

/**
 * The sprite whose area the pointer edits: the Generate tool in Replace mode
 * with exactly one idle sprite selected, else null.
 */
const editing = computed<CanvasSprite | null>(() => {
  if (!mode) return null
  const session = useSessionState()
  if (session.activeTool.value !== 'generate') return null
  if (mode.value !== 'replace') return null
  const ids = session.selectedSpriteIds.value
  if (ids.size !== 1) return null
  const [id] = ids
  const sprite = id ? spriteById(id) : undefined
  return sprite?.status.kind === 'idle' ? sprite : null
})

export function useReplaceArea() {
  start()
  return {
    editing,
    erasing,
    ownArea,
    targetFor,
    recordAttempt,
    setArea,
    editBase,
    clear,
    invert,
    selectSpriteShape,
    canUndo,
    canRedo,
    undo,
    redo,
  }
}

/** `doc` as it reads with `hidden` sprites not shown: the scene a repeated run works on. */
export function documentWithout(doc: Document, hidden: readonly SpriteId[]): Document {
  if (hidden.length === 0) return doc
  return {
    ...doc,
    sprites: doc.sprites.map((o) => (hidden.includes(o.id) ? { ...o, visible: false } : o)),
  }
}
