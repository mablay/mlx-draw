// composables/usePanelVisibility.ts
//
// Encapsulates the five panel-lifecycle categories from @doc docs/frontend/panels.md as small
// reusable helpers. The "auto-hide unless pinned" rule
// lives here once instead of being re-implemented per component.
//
// Helpers:
//   - useToolDrivenPanel    — visible iff activeTool is one of the listed tools
//   - useTargetDrivenPanel  — visible iff targetIsActive; pinnable to override
//   - useSessionDrivenPanel — visible iff pointerSession is a gesture

import { computed, type ComputedRef, type Ref } from 'vue'
import type { ActiveTool } from './useSessionState'
import type { PointerSession } from '@/types/brush'

export interface PanelVisibility {
  visible: ComputedRef<boolean>
  isPinned?: ComputedRef<boolean>
  togglePin?: () => void
  toggle?: () => void
}

export function useToolDrivenPanel(
  activeTool: Ref<ActiveTool>,
  tools: ActiveTool[],
): PanelVisibility {
  const visible = computed(() => tools.includes(activeTool.value))
  return { visible }
}

export function useTargetDrivenPanel(
  targetIsActive: ComputedRef<boolean> | (() => boolean),
  pinned?: Ref<boolean>,
): PanelVisibility {
  const isPinned = computed(() => pinned?.value ?? false)
  const target = typeof targetIsActive === 'function' ? targetIsActive : () => targetIsActive.value
  const visible = computed(() => isPinned.value || target())
  function togglePin(): void {
    if (pinned !== undefined) pinned.value = !pinned.value
  }
  return { visible, isPinned, togglePin }
}

export function useSessionDrivenPanel(pointerSession: Ref<PointerSession | null>): PanelVisibility {
  const visible = computed(() => pointerSession.value?.kind === 'gesture')
  return { visible }
}
