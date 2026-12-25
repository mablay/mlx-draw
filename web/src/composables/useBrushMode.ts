// composables/useBrushMode.ts
//
// The brush's mode switches, shared by the mode hotkeys and the Floating
// Toolbox buttons so a key press and a button click always do the same
// thing. Each one selects a paint mode AND makes the brush the active tool.

import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { isMaskMode, type BrushPaintMode } from '@/types/brush'

/** Select a brush paint mode and make the brush the active tool. */
export function selectBrushMode(mode: BrushPaintMode): void {
  useUiPrefs().lastBrushMode.value = mode
  useSessionState().setActiveTool('brush')
}

/**
 * The mask control: while the brush is already painting the mask it flips
 * reveal ↔ hide; from any other tool or mode it enters the mask in reveal.
 */
export function toggleBrushMask(): void {
  const inMask =
    useSessionState().activeTool.value === 'brush' && isMaskMode(useUiPrefs().lastBrushMode.value)
  const current = useUiPrefs().lastBrushMode.value
  selectBrushMode(inMask && current === 'mask-reveal' ? 'mask-hide' : 'mask-reveal')
}
