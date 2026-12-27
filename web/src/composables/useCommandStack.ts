// composables/useCommandStack.ts
//
// Module-singleton command stack runtime. Push truncates the redo branch
// (linear undo, per @doc docs/commands.md). Undo/redo keyboard dispatch lives
// in the central hotkey system (src/hotkeys/registry.ts, wired by
// useHotkeyDispatch) — no window listeners here.
//
// The stack owns every transition's bookkeeping centrally: after each exec
// (initial push and redo) and each undo it applies the command's declared
// selection policy — selection is never written inside `exec`/`undo`
// closures. An `undo` that reports the 'nonRedoable' outcome is consumed
// and discards the whole redo branch (see `UndoOutcome` in
// types/command.ts).
//
// Each completed transition is journaled (application/journal.ts) and its
// committed command metadata is returned to the caller, so the application
// entry points can report affected ids without re-deriving them. The journal
// record happens only after the whole transition is coherent (selection
// policy applied, stack bookkeeping done).

import { computed, reactive } from 'vue'
import {
  committedMetadata,
  emptyCommandStack,
  type AnyCommand,
  type CommandStack,
  type CommittedCommand,
  type SelectionPolicy,
  type UndoOutcome,
} from '@/types/command'
import { recordDocumentTransition } from '@/application/journal'
import { useDocumentStore } from './useDocumentStore'
import { useSessionState } from './useSessionState'

// Pragmatic cap: fits "linear undo" semantics from @doc docs/commands.md without
// unbounded memory growth. The trim is FIFO from the bottom of the
// undoable list.
const STACK_CAP = 200

const state = reactive<{ stack: CommandStack }>({ stack: emptyCommandStack() })

/**
 * Apply one declared selection outcome against the live session state.
 * Selection is not part of history — this runs after the document
 * transition, never inside it.
 */
function applySelectionPolicy(policy: SelectionPolicy | undefined): void {
  if (!policy) return
  const session = useSessionState()
  if ('replace' in policy) {
    session.replaceSelection(policy.replace)
  } else if ('clear' in policy) {
    session.clearSelection()
  } else {
    const before = session.selectedSpriteIds.value
    const next = new Set(before)
    for (const id of policy.remove) next.delete(id)
    // Only a selection the removal emptied moves on: deleting an unselected
    // sprite while nothing is selected selects nothing.
    if (before.size > 0 && next.size === 0 && policy.fallback !== null) next.add(policy.fallback)
    session.replaceSelection(next)
  }
}

export function useCommandStack() {
  /**
   * Push one command. Returns the committed command's metadata (a `null`
   * command commits nothing and never reaches here — `commitPreparedCommand`
   * filters that), recorded in the journal only after the exec and the
   * declared selection policy are fully applied.
   */
  function push(command: AnyCommand): CommittedCommand {
    state.stack.undoable.push(command)
    if (state.stack.undoable.length > STACK_CAP) {
      state.stack.undoable.splice(0, state.stack.undoable.length - STACK_CAP)
    }
    state.stack.redoable.length = 0
    command.exec(useDocumentStore().document.value)
    applySelectionPolicy(command.selectionOnExec)
    const metadata = committedMetadata(command)
    recordDocumentTransition(
      'command-exec',
      `${command.kind} created=${metadata.createdSpriteIds.length} deleted=${metadata.deletedSpriteIds.length} modified=${metadata.modifiedSpriteIds.length}`,
      metadata,
    )
    return metadata
  }

  /**
   * Undo the top command. Returns the undone command's metadata, or `null`
   * when the stack is empty. A `'nonRedoable'` undo is still a completed,
   * journaled transition — the command is consumed and the redo branch
   * discarded before the record is written.
   */
  function undo(): CommittedCommand | null {
    const cmd = state.stack.undoable.pop()
    if (!cmd) return null
    const outcome: UndoOutcome = cmd.undo(useDocumentStore().document.value) ?? 'redoable'
    // The undo transitioned the document either way — the declared undo
    // selection policy applies before the outcome branch (a nonRedoable
    // active submission undo restores its source selection like any undo).
    applySelectionPolicy(cmd.selectionOnUndo)
    if (outcome === 'nonRedoable') {
      // Irreversible: the command is consumed and the whole redo branch is
      // discarded so history stays linear.
      state.stack.redoable.length = 0
    } else {
      state.stack.redoable.push(cmd)
    }
    const metadata = committedMetadata(cmd)
    recordDocumentTransition(
      'command-undo',
      `${cmd.kind} (outcome ${outcome}) created=${metadata.createdSpriteIds.length} deleted=${metadata.deletedSpriteIds.length} modified=${metadata.modifiedSpriteIds.length}`,
      metadata,
    )
    return metadata
  }

  /** Redo the top redoable command. Returns its metadata, or `null` on an empty branch. */
  function redo(): CommittedCommand | null {
    const cmd = state.stack.redoable.pop()
    if (!cmd) return null
    cmd.exec(useDocumentStore().document.value)
    state.stack.undoable.push(cmd)
    applySelectionPolicy(cmd.selectionOnExec)
    const metadata = committedMetadata(cmd)
    recordDocumentTransition(
      'command-redo',
      `${cmd.kind} created=${metadata.createdSpriteIds.length} deleted=${metadata.deletedSpriteIds.length} modified=${metadata.modifiedSpriteIds.length}`,
      metadata,
    )
    return metadata
  }

  function clear(): void {
    state.stack = emptyCommandStack()
  }

  const stack = computed(() => state.stack)
  const canUndo = computed(() => state.stack.undoable.length > 0)
  const canRedo = computed(() => state.stack.redoable.length > 0)

  return { stack, canUndo, canRedo, push, undo, redo, clear }
}
