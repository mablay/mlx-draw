// application/commit.ts
//
// The prepared-command entry into the single command stack — the second
// of the two application entry points (next to `dispatchAction`, see
// src/application/actions.ts). UI paths that already produced a
// raster-backed command (brush strokes, decoded image imports, Magic Mask
// cut-outs) commit through here instead of touching the command stack or
// a `push*` wrapper directly.
//
// This module is application-internal: only application code and the
// raster-heavy pointer paths import it. Ordinary document edits route
// through semantic actions instead, so their intents stay serializable
// and their availability stays registry-owned.

import type { AnyCommand, CommittedCommand } from '@/types/command'
import { useCommandStack } from '@/composables/useCommandStack'

/**
 * Validate the structural invariants every command must satisfy before it
 * enters the stack. A violation is a programming error, not a user-facing
 * rejection — it throws.
 */
function assertValidCommand(command: AnyCommand): void {
  if (!command.id) throw new Error('commitPreparedCommand: command has no id')
  if (typeof command.exec !== 'function' || typeof command.undo !== 'function') {
    throw new Error(`commitPreparedCommand: command ${String(command.id)} lacks exec/undo`)
  }
  for (const field of ['createdSpriteIds', 'deletedSpriteIds', 'modifiedSpriteIds'] as const) {
    if (!Array.isArray(command[field])) {
      throw new Error(`commitPreparedCommand: command ${String(command.id)} lacks ${field}`)
    }
  }
}

/**
 * Push one prepared command onto the single command stack, after the
 * common invariant checks. `null` (a factory's no-op result — an
 * unchanged transform, an edge-clamped reorder) commits nothing: no
 * history entry, and `null` is returned. The stack runs the initial `exec`
 * and applies the command's declared selection policy (see
 * useCommandStack); the committed command's metadata is returned so
 * callers (action handlers, the agent bridge) can report affected ids
 * without re-deriving them from stack state. No history bookkeeping lives
 * outside the stack.
 */
export function commitPreparedCommand(command: AnyCommand | null): CommittedCommand | null {
  if (!command) return null
  assertValidCommand(command)
  return useCommandStack().push(command)
}
