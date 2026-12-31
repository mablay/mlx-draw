// composables/useSessionState.ts
//
// Session-only UI state per @doc docs/frontend/panels.md: reset on reload.
// Holds the active tool and current selection. The
// pointer-session shape that brushes used to expose here is now owned by
// the tool's onDeactivate (see src/tools/brush-tool.ts); switching tools
// is the dispatcher's job, not this composable's.

import { ref } from 'vue'
import type { SpriteId } from '@/types/canvas'
import type { PointerSession } from '@/types/brush'
import type { ToolId } from '@/types/tool'
import { recordSessionEvent } from '@/application/journal'

export type ActiveTool = ToolId

const activeTool = ref<ActiveTool>('empty-sprite')
const selectedSpriteIds = ref<ReadonlySet<SpriteId>>(new Set())
const pointerSession = ref<PointerSession | null>(null)
// Mask view (rubylith) toggle, flipped by the `m` hotkey while the brush
// tool paints sprite alpha. Presentation state — the MaskViewLayer renders
// from it, turns it on when the brush enters a mask mode and off when it
// leaves (tool switch or mode change), so it never outlives the state it
// visualizes.
const maskViewVisible = ref(false)
// Hold-`w` eyedropper gesture (brush tool): armed while the key is down.
// Presentation state — the EyedropperMagnifier renders from it, the brush
// cursor ring yields to it, and the brush tool's paint binding samples the
// composited pixel on pointerdown while it's armed. The gesture composable
// resets it on keyup, tool switch, and window blur, so it never outlives
// the key press.
const eyedropperActive = ref(false)
// Resolution map, shown while its key (default `z`) or its button is held
// (@doc docs/frontend/resolution-map.md).
const resolutionMapVisible = ref(false)

// Session metadata journaling (application/journal.ts): selection, active
// tool, and pointer-session changes are journal metadata only — they never
// advance the committed document revision.

function selectionSummary(ids: ReadonlySet<SpriteId>): string {
  return `selection (${ids.size}) = [${[...ids].join(', ')}]`
}

function pointerSummary(session: PointerSession | null): string {
  if (!session) return 'pointer session ended'
  if (session.kind === 'gesture') return `pointer gesture (${session.gesture.property})`
  const target = session.stroke.target
  const layer = target.kind === 'sprite-content' ? 'content' : `mask (${target.mode})`
  return `pointer stroke on sprite ${target.spriteId} layer ${layer}`
}

export function useSessionState() {
  function setActiveTool(tool: ActiveTool): void {
    activeTool.value = tool
    recordSessionEvent('active-tool', `active tool = ${tool}`)
  }

  /** The tool a just loaded document starts with: select when it has sprites
   * to work on, else empty sprite, the only thing there is to do. */
  function setInitialTool(hasSprites: boolean): void {
    setActiveTool(hasSprites ? 'select' : 'empty-sprite')
  }

  function replaceSelection(ids: Iterable<SpriteId>): void {
    selectedSpriteIds.value = new Set(ids)
    recordSessionEvent('selection', selectionSummary(selectedSpriteIds.value))
  }

  function addToSelection(id: SpriteId): void {
    const next = new Set(selectedSpriteIds.value)
    next.add(id)
    selectedSpriteIds.value = next
    recordSessionEvent('selection', selectionSummary(selectedSpriteIds.value))
  }

  function removeFromSelection(id: SpriteId): void {
    const next = new Set(selectedSpriteIds.value)
    next.delete(id)
    selectedSpriteIds.value = next
    recordSessionEvent('selection', selectionSummary(selectedSpriteIds.value))
  }

  function toggleSelection(id: SpriteId): void {
    const next = new Set(selectedSpriteIds.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    selectedSpriteIds.value = next
    recordSessionEvent('selection', selectionSummary(selectedSpriteIds.value))
  }

  function clearSelection(): void {
    selectedSpriteIds.value = new Set()
    recordSessionEvent('selection', selectionSummary(selectedSpriteIds.value))
  }

  function setPointerSession(session: PointerSession | null): void {
    pointerSession.value = session
    recordSessionEvent('pointer-session', pointerSummary(session))
  }

  return {
    activeTool,
    selectedSpriteIds,
    pointerSession,
    maskViewVisible,
    eyedropperActive,
    resolutionMapVisible,
    setActiveTool,
    setInitialTool,
    replaceSelection,
    addToSelection,
    removeFromSelection,
    toggleSelection,
    clearSelection,
    setPointerSession,
  }
}
