// composables/useViewport.ts
//
// Module-singleton session state for the canvas viewport: the stage
// container's pixel size, registered by CanvasStage's ResizeObserver via
// setSize, plus the zoom actions the `0` / `1` hotkeys call. The fit math
// lives here — not inside CanvasStage — so the hotkey registry can drive
// it without owning stage geometry, shared between fit-all and
// fit-selection.
//
// Coordinate mapping (the same inversion wheel-zoom uses in CanvasStage):
// screen = world * zoom + pan, so world = (screen - pan) / zoom.

import { reactive } from 'vue'
import type { SpriteId, WorldBounds } from '@/types/canvas'
import { selectedContentBounds, visibleContentBounds } from '@/canvas/bounds'
import { useDocumentStore } from './useDocumentStore'

/**
 * The viewport's zoom range, shared by the wheel and the fit actions. The
 * upper end keeps a margin before double precision shows: a few thousand
 * units from the origin, positions are off by half a screen pixel or more
 * from about 1e12.
 */
export const MIN_ZOOM = 0.000_001
export const MAX_ZOOM = 1_000_000_000
/** Share of the tighter viewport axis the fitted content occupies (the padding margin). */
const FIT_VIEWPORT_SHARE = 0.9

/** Shortest side (screen px) a dragged rect needs to count as one. */
const MIN_DRAG_SIDE_PX = 4

const viewport = reactive({ width: 0, height: 0 })

/**
 * Whether a dragged world rect is too small on screen to mean anything. Its
 * size in world units says nothing: it depends on the zoom.
 */
export function isDragTooSmall(width: number, height: number): boolean {
  const { zoom } = useDocumentStore().canvasSettings.value
  return Math.min(width, height) * zoom < MIN_DRAG_SIDE_PX
}

export function useViewport() {
  function setSize(width: number, height: number): void {
    viewport.width = width
    viewport.height = height
  }

  /**
   * Center the given world bounds in the viewport, scaled so the content
   * occupies FIT_VIEWPORT_SHARE of the tighter axis (within
   * the zoom range). Shared by zoomToFit and zoomToFitSelection.
   */
  function applyFit(bounds: WorldBounds): void {
    const doc = useDocumentStore()
    const zoom = Math.min(
      MAX_ZOOM,
      Math.max(
        MIN_ZOOM,
        FIT_VIEWPORT_SHARE *
          Math.min(viewport.width / bounds.width, viewport.height / bounds.height),
      ),
    )
    doc.setPanZoom(
      viewport.width / 2 - (bounds.x + bounds.width / 2) * zoom,
      viewport.height / 2 - (bounds.y + bounds.height / 2) * zoom,
      zoom,
    )
  }

  /**
   * Center the union bounds of all visible, non-pending sprites in the
   * viewport. No-op on an empty canvas or before the stage has reported a
   * size.
   */
  function zoomToFit(): void {
    if (viewport.width <= 0 || viewport.height <= 0) return
    const bounds = visibleContentBounds(useDocumentStore().document.value)
    if (!bounds) return
    applyFit(bounds)
  }

  /**
   * Center and fit the union bounds of the selected visible, non-pending
   * sprites — the sprites' visible footprints (non-transparent composite
   * pixels), not their full raster rects, via selectedContentBounds. Same
   * fit math as zoomToFit. No-op when the selection contains no pixels or
   * before the stage has reported a size.
   */
  function zoomToFitSelection(selectedIds: ReadonlySet<SpriteId>): void {
    if (viewport.width <= 0 || viewport.height <= 0) return
    const bounds = selectedContentBounds(useDocumentStore().document.value, selectedIds)
    if (!bounds) return
    applyFit(bounds)
  }

  return { viewport, setSize, zoomToFit, zoomToFitSelection }
}
