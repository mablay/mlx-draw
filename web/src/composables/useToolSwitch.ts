// composables/useToolSwitch.ts
//
// Tool changes the user asks for (toolbox, tool hotkeys). Liquify strokes and
// Magic Mask points exist nowhere but in their session, so while there are
// any, only applying or cancelling leaves it (@doc docs/liquify.md#the-session,
// @doc docs/magic-mask.md#the-session): the request is refused with a hint.
// Sessions that end themselves and project loading set the tool directly
// through useSessionState.

import { computed } from 'vue'
import { hotkeyLabel } from '@/hotkeys/format'
import type { HotkeyId } from '@/types/hotkey'
import { useLiquify } from './useLiquify'
import { useMagicMask } from './useMagicMask'
import { useSessionState, type ActiveTool } from './useSessionState'
import { useToastStore } from './useToastStore'

function withKey(label: string, id: HotkeyId): string {
  const key = hotkeyLabel(id)
  return key ? `${label} (${key})` : label
}

function liquifyHint(): string {
  return `${withKey('Apply', 'liquify-apply')} or ${withKey('cancel', 'liquify-cancel')} Liquify first`
}

/** Refining has several actions to apply; in the grow step the cancel key only goes back. */
function magicMaskHint(): string {
  return useMagicMask().state.value === 'removing'
    ? `${withKey('Apply', 'magic-mask-apply-default')} or cancel Magic Mask first`
    : `Apply or ${withKey('cancel', 'magic-mask-cancel')} Magic Mask first`
}

/** Whether a live session holds work that leaving it would lose. */
export const sessionHasWork = computed(
  () => useLiquify().hasStrokes.value || useMagicMask().hasPoints.value,
)

/** Whether unapplied session work forbids leaving; says so in a toast. */
export function sessionBlocksLeaving(): boolean {
  if (!sessionHasWork.value) return false
  const toast = useToastStore()
  const message = useLiquify().hasStrokes.value ? liquifyHint() : magicMaskHint()
  // A held or repeated key keeps the one toast.
  if (!toast.messages.some((t) => t.message === message)) toast.push(message, 'info')
  return true
}

/** Switch to `tool` unless a session must be finished first; returns whether it is active. */
export function requestTool(tool: ActiveTool): boolean {
  const session = useSessionState()
  if (session.activeTool.value !== tool && sessionBlocksLeaving()) return false
  session.setActiveTool(tool)
  return true
}
