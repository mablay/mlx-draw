// hotkeys/registry.ts
//
// The single central hotkey table (@doc docs/frontend/hotkeys.md): actions
// with their DEFAULT combos, scope, dialog group, and an availability
// condition evaluated at keydown against live store state. The combo a
// binding actually answers to is its effective combo from
// src/hotkeys/config.ts (the user's override, else the default) — read it
// there, never `defaultCombo` directly, so every display stays in step with
// the user's configuration. Consumed by useHotkeyDispatch (window wiring),
// the hold gestures (the `hold` entries) and the shortcuts dialog.
// Tool-scoped POINTER bindings live in src/tools/*.ts.
//
// Dispatch tries bindings in scope precedence order (session scopes first,
// `global` last), then in table order within a scope; availability
// predicates do the remaining gating (e.g. `m` only when the brush tool is
// active AND the paint mode is a mask mode).
//
// Document and job intents resolve their payload from the current
// selection/preferences and dispatch through the application action
// registry (src/application/actions.ts) — a binding never builds a command
// or writes the document itself, so a hotkey and a panel affordance
// produce identical state. A dispatching binding's availability is exactly
// its resolved action's availability, so the hotkey can never dispatch an
// intent dispatchAction would reject. Pure preference/chrome handlers
// (tool switching, brush settings, panel toggles, Magic Mask session keys)
// stay direct: they are session/preference state, not document
// transitions.
//
// Combo notes: the dispatcher matches the modifier set exactly and
// normalizes ctrl into 'meta' before matching, so tables never declare
// 'ctrl'. `key` is matched case-insensitively ('z' covers event.key 'Z'
// under shift), so redo-before-undo ordering is unnecessary — undo stays
// first for readability.

import type { HotkeyBinding } from '@/types/hotkey'
import { isMaskMode } from '@/types/brush'
import type { SpriteId } from '@/types/canvas'
import type { Action } from '@/types/action'
import { currentGenerationParams, dispatchAction, isAvailable } from '@/application/actions'
import { needsControlnet, redrawVariantForMode } from '@/application/generationModes'
import { useAppMenu } from '@/composables/useAppMenu'
import { useDescribe } from '@/composables/useDescribe'
import { useJobsStore } from '@/composables/useJobsStore'
import { useLivePreview } from '@/composables/useLivePreview'
import { useModelsDialog } from '@/composables/useModelsDialog'
import { featureStatus, requireFeature } from '@/composables/useFeatures'
import { useHotkeysDialog } from '@/composables/useHotkeysDialog'
import { useProjectBrowser } from '@/composables/useProjectBrowser'
import { useMagicMask } from '@/composables/useMagicMask'
import { useCrop } from '@/composables/useCrop'
import { useTurn3d } from '@/composables/useTurn3d'
import { selectBrushMode, toggleBrushMask } from '@/composables/useBrushMode'
import { useLiquify } from '@/composables/useLiquify'
import { requestTool } from '@/composables/useToolSwitch'
import type { LiquifyMode } from '@/types/liquify'
import { useAreaPatch } from '@/composables/useAreaPatch'
import { useObjectPick } from '@/composables/useObjectPick'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs, type ReplaceAreaTool } from '@/composables/useUiPrefs'

// Brush size nudge (`, / .`): multiplicative steps over the persisted
// sizeRatio, clamped to the Brush Settings Panel slider range.
const BRUSH_SIZE_NUDGE_FACTOR = 1.1
const BRUSH_SIZE_RATIO_MIN = 0.02
const BRUSH_SIZE_RATIO_MAX = 1

function nudgeBrushSize(factor: number): void {
  const settings = useUiPrefs().lastBrushSettings
  const next = Math.min(
    BRUSH_SIZE_RATIO_MAX,
    Math.max(BRUSH_SIZE_RATIO_MIN, settings.value.sizeRatio * factor),
  )
  settings.value = { ...settings.value, sizeRatio: next }
}

/**
 * Refining with a settled live mask — the gate all Magic Mask apply
 * bindings share (Enter and `r` open Remove's grow step, `i` Isolate's,
 * `c` applies Copy).
 * In-flight predictions are excluded because applying would consume a mask
 * about to change.
 */
function magicMaskApplyReady(): boolean {
  const mm = useMagicMask()
  return mm.state.value === 'refining' && mm.points.value.length >= 1 && !mm.requestInFlight.value
}

/**
 * Remove and Isolate keys (Enter, `r`, `i`): open the grow step from
 * refining, or act in it while no fill is running. Both need the LaMa
 * weights.
 */
function magicMaskRemovalReady(): boolean {
  const mm = useMagicMask()
  if (!mm.canRemove()) return false
  return magicMaskApplyReady() || (mm.state.value === 'removing' && !mm.removalBusy.value)
}

/** Liquify's mode keys, live only while a session is: `w b p c e r`. */
function liquifyModeBindings(): HotkeyBinding[] {
  const keys: [LiquifyMode, string, string][] = [
    ['warp', 'w', 'push pixels along the drag'],
    ['bloat', 'b', 'push away from the brush centre'],
    ['pucker', 'p', 'pull toward the brush centre'],
    ['twirl', 'c', 'rotate about the brush centre'],
    ['smooth', 'e', 'relax the distortion'],
    ['restore', 'r', 'pull back toward the original'],
  ]
  return keys.map(([mode, key, what]) => ({
    id: `liquify-mode-${mode}` as const,
    defaultCombo: { key, modifiers: [] },
    scope: 'liquify',
    group: 'Liquify',
    description: `Liquify: ${mode} — ${what}`,
    available: () => useLiquify().active.value,
    run: () => useLiquify().setMode(mode),
  }))
}

/** One key of the Replace area scope, live while a sprite's area is edited. */
function areaBinding(
  id: HotkeyBinding['id'],
  defaultCombo: HotkeyBinding['defaultCombo'],
  description: string,
  run: (spriteId: SpriteId) => void,
  available: (spriteId: SpriteId) => boolean = () => true,
): HotkeyBinding {
  const edited = () => useReplaceArea().editing.value?.id
  return {
    id,
    defaultCombo,
    scope: 'replace-area',
    group: 'Replace area',
    description,
    available: () => {
      const spriteId = edited()
      return spriteId !== undefined && available(spriteId)
    },
    run: () => {
      const spriteId = edited()
      if (spriteId !== undefined) run(spriteId)
    },
  }
}

function chooseAreaTool(tool: ReplaceAreaTool): void {
  useUiPrefs().replaceAreaTool.value = tool
}

const areaBrushChosen = (): boolean => useUiPrefs().replaceAreaTool.value === 'brush'

/**
 * Replace area keys (@doc docs/frontend/replace-area.md#keys): the brush
 * tool's letters stay in Replace, and undo takes back area edits before it
 * falls through to the document.
 */
const replaceAreaBindings: readonly HotkeyBinding[] = [
  areaBinding(
    'replace-area-brush',
    { key: 'b', modifiers: [] },
    'Replace area: select with the brush',
    () => chooseAreaTool('brush'),
  ),
  areaBinding(
    'replace-area-brush-alt',
    { key: 'v', modifiers: [] },
    'Replace area: select with the brush (the mask key)',
    () => chooseAreaTool('brush'),
  ),
  areaBinding(
    'replace-area-object',
    { key: 'o', modifiers: [] },
    'Replace area: pick objects (click adds, alt-click takes out)',
    () => chooseAreaTool('object'),
  ),
  areaBinding(
    'replace-area-flip',
    { key: 'x', modifiers: [] },
    'Replace area: switch the brush between Add and Erase',
    () => {
      const { erasing } = useReplaceArea()
      erasing.value = areaBrushChosen() ? !erasing.value : true
      chooseAreaTool('brush')
    },
  ),
  areaBinding(
    'replace-area-cycle-object',
    { key: 'tab', modifiers: [] },
    'Replace area: next size of the object under the pointer',
    () => useObjectPick().cycle(),
    () => useObjectPick().canCycle(),
  ),
  areaBinding(
    'replace-area-undo',
    { key: 'z', modifiers: ['meta'] },
    'Replace area: undo the last change of the area',
    (id) => useReplaceArea().undo(id),
    (id) => useReplaceArea().canUndo(id),
  ),
  areaBinding(
    'replace-area-redo',
    { key: 'z', modifiers: ['meta', 'shift'] },
    'Replace area: redo the next change of the area',
    (id) => useReplaceArea().redo(id),
    (id) => useReplaceArea().canRedo(id),
  ),
  areaBinding(
    'replace-area-size-smaller',
    { key: ',', modifiers: [] },
    'Replace area: make the brush smaller',
    () => nudgeBrushSize(1 / BRUSH_SIZE_NUDGE_FACTOR),
    areaBrushChosen,
  ),
  areaBinding(
    'replace-area-size-larger',
    { key: '.', modifiers: [] },
    'Replace area: make the brush larger',
    () => nudgeBrushSize(BRUSH_SIZE_NUDGE_FACTOR),
    areaBrushChosen,
  ),
  ignoringRepeat(
    areaBinding(
      'replace-area-patch',
      { key: 'p', modifiers: [] },
      'Patch the area: continue the surrounding picture over it, without a prompt',
      (spriteId) => void dispatchAction({ type: 'replace-area-patch', spriteId }),
      (spriteId) => isAvailable({ type: 'replace-area-patch', spriteId }),
    ),
  ),
]

/** Selection ids in array (= z) order — the order hotkey payloads carry. */
function selectedIdsInZOrder(): SpriteId[] {
  const session = useSessionState()
  return useDocumentReader()
    .sprites.value.filter((sprite) => session.selectedSpriteIds.value.has(sprite.id))
    .map((sprite) => sprite.id)
}

/**
 * Build a document/job binding: availability is the resolved action's
 * availability (the registry owns the per-intent gates) and `run`
 * dispatches it — the binding itself never touches commands or stores.
 */
function bindingFor(
  id: HotkeyBinding['id'],
  defaultCombo: HotkeyBinding['defaultCombo'],
  group: HotkeyBinding['group'],
  description: string,
  action: () => Action,
): HotkeyBinding {
  return {
    id,
    defaultCombo,
    scope: 'global',
    group,
    description,
    available: () => isAvailable(action()),
    run: () => void dispatchAction(action()),
  }
}

/**
 * One physical press runs the binding once: the browser's repeats of a held
 * key are swallowed. For actions that select the next sprite, where a held
 * key would otherwise work through the whole stack.
 */
function ignoringRepeat(binding: HotkeyBinding): HotkeyBinding {
  return {
    ...binding,
    run: (ctx) => {
      if (!ctx.event.repeat) binding.run(ctx)
    },
  }
}

/**
 * The redraw binding also answers while the redraw needs the Replace
 * feature and it is not enabled: it then opens the feature dialog.
 */
function redrawBinding(...args: Parameters<typeof bindingFor>): HotkeyBinding {
  const binding = bindingFor(...args)
  const lacksFeature = (): boolean => {
    const status = featureStatus('replace')
    const prefs = useUiPrefs()
    const params = prefs.lastGenerationParams.value
    return (
      needsControlnet(redrawVariantForMode(prefs.lastGenerationMode.value), params) &&
      useSessionState().selectedSpriteIds.value.size > 0 &&
      status !== 'ready' &&
      status !== 'unknown'
    )
  }
  return {
    ...binding,
    available: () => lacksFeature() || binding.available(),
    run: (context) => {
      if (lacksFeature()) requireFeature('replace')
      else binding.run(context)
    },
  }
}

/** Stop whatever heavy work runs: the generation, a patch, the Describe request, a live preview. */
export function cancelRunningWork(): void {
  useDescribe().cancelDescribe()
  useAreaPatch().cancel()
  useLivePreview().clear()
  const cancel: Action = { type: 'job-cancel-active' }
  if (isAvailable(cancel)) void dispatchAction(cancel)
}

export const hotkeyBindings: readonly HotkeyBinding[] = [
  // Esc closes the open menu before any session cancel below sees it.
  {
    id: 'app-menu-close',
    scope: 'menu',
    group: 'Menu',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Close the burger menu',
    // The Models and shortcuts dialogs (opened from menu rows) handle their own Esc first.
    available: () =>
      useAppMenu().open.value && !useModelsDialog().open.value && !useHotkeysDialog().open.value,
    run: () => useAppMenu().closeMenu(),
  },
  // Magic Mask session keys. Their scope ranks above `global`, so the
  // refining `backspace`/`enter`/`r`/`i`/`c` pre-empt the always-available
  // bindings (`r` is the 3D Turn tool), the selection-gated bake-clip, and
  // delete-selected. While removing, `enter` and the action's key apply and
  // `escape` returns to refining: the grow step is its own scope above the
  // session's, so it sees `escape` before the session-cancel entry does.
  // Without a live session every predicate below is false and the table
  // behaves exactly as if the block were absent. Session keys are not
  // document intents — they stay direct.
  {
    id: 'magic-mask-cycle-candidate',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'tab', modifiers: [] },
    description: 'Cycle the Magic Mask selection size while one point is placed',
    available: () => useMagicMask().canCycleCandidate(),
    run: () => useMagicMask().cycleCandidate(),
  },
  {
    id: 'magic-mask-remove-point',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'backspace', modifiers: [] },
    description: 'Remove the last Magic Mask point (an emptied set returns to aiming)',
    available: () => useMagicMask().state.value === 'refining',
    run: () => useMagicMask().removeLastPoint(),
  },
  {
    id: 'magic-mask-apply-default',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'enter', modifiers: [] },
    description: 'Magic Mask: Remove (open the grow step, or apply it while removing)',
    available: magicMaskRemovalReady,
    run: () => void useMagicMask().applyDefault(),
  },
  {
    id: 'magic-mask-remove',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'r', modifiers: [] },
    description:
      "Magic Mask: Remove — fill the selection with the picture's own continuation, in a patch sprite",
    available: magicMaskRemovalReady,
    run: () => void useMagicMask().removalKey('remove'),
  },
  {
    id: 'magic-mask-isolate',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'i', modifiers: [] },
    description:
      'Magic Mask: Isolate — lift the object onto its own sprite and fill the picture behind it',
    available: magicMaskRemovalReady,
    run: () => void useMagicMask().removalKey('isolate'),
  },
  {
    id: 'magic-mask-copy',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'c', modifiers: [] },
    description: 'Magic Mask: Copy the flattened picture inside the mask into one new sprite',
    available: magicMaskApplyReady,
    run: () => void useMagicMask().applyCopy(),
  },
  {
    id: 'magic-mask-removing-back',
    scope: 'magic-mask-removing',
    group: 'Magic Mask',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Leave the Magic Mask grow step and return to refining',
    available: () => useMagicMask().state.value === 'removing',
    run: () => useMagicMask().backToRefining(),
  },
  {
    id: 'magic-mask-cancel',
    scope: 'magic-mask',
    group: 'Magic Mask',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Cancel the Magic Mask session',
    available: () => useMagicMask().active.value,
    run: () => useMagicMask().cancel(),
  },
  // 3D Turn session keys: like the Magic Mask block, gated on a live
  // session so they pre-empt the always-available bindings below (⌫ would
  // delete the selection, ⏎ has no other plain binding).
  {
    id: 'turn-3d-reset',
    scope: 'turn-3d',
    group: '3D Turn',
    defaultCombo: { key: 'backspace', modifiers: [] },
    description: 'Reset the 3D Turn to the identity pose',
    available: () => useTurn3d().state.value === 'turning',
    run: () => useTurn3d().reset(),
  },
  {
    id: 'turn-3d-apply',
    scope: 'turn-3d',
    group: '3D Turn',
    defaultCombo: { key: 'enter', modifiers: [] },
    description: 'Apply the 3D Turn as a new sprite',
    available: () => useTurn3d().state.value === 'turning',
    run: () => {
      const action = useTurn3d().currentAction()
      if (action) void dispatchAction(action)
    },
  },
  {
    id: 'turn-3d-cancel',
    scope: 'turn-3d',
    group: '3D Turn',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Cancel the 3D Turn session',
    available: () => useTurn3d().active.value,
    run: () => useTurn3d().cancel(),
  },
  // Liquify session keys: gated on a live session so they pre-empt the
  // global bindings below (mode letters, ⌫, ⏎, ⌘Z and the size nudges).
  ...liquifyModeBindings(),
  {
    id: 'liquify-undo',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: 'z', modifiers: ['meta'] },
    description: 'Liquify: undo the last stroke',
    available: () => useLiquify().state.value === 'editing',
    run: () => useLiquify().undoStroke(),
  },
  {
    id: 'liquify-redo',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: 'z', modifiers: ['meta', 'shift'] },
    description: 'Liquify: redo the next stroke',
    available: () => useLiquify().state.value === 'editing',
    run: () => useLiquify().redoStroke(),
  },
  {
    id: 'liquify-reset',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: 'backspace', modifiers: [] },
    description: 'Liquify: back to the original picture (redo brings the strokes back)',
    available: () => useLiquify().state.value === 'editing',
    run: () => useLiquify().reset(),
  },
  {
    id: 'liquify-apply',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: 'enter', modifiers: [] },
    description: 'Apply the Liquify session',
    available: () => useLiquify().state.value === 'editing',
    run: () => {
      const action = useLiquify().currentAction()
      if (action && action.strokes.length > 0) void dispatchAction(action)
    },
  },
  {
    id: 'liquify-cancel',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Cancel the Liquify session',
    available: () => useLiquify().active.value,
    run: () => useLiquify().cancel(),
  },
  {
    id: 'liquify-size-smaller',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: ',', modifiers: [] },
    description: 'Liquify: make the brush smaller',
    available: () => useLiquify().active.value,
    run: () => useLiquify().nudgeSize(1 / BRUSH_SIZE_NUDGE_FACTOR),
  },
  {
    id: 'liquify-size-larger',
    scope: 'liquify',
    group: 'Liquify',
    defaultCombo: { key: '.', modifiers: [] },
    description: 'Liquify: make the brush larger',
    available: () => useLiquify().active.value,
    run: () => useLiquify().nudgeSize(BRUSH_SIZE_NUDGE_FACTOR),
  },
  ...replaceAreaBindings,
  // Tool switching, brush settings, and panel toggles are
  // preference/session state — direct handlers, not document intents.
  {
    id: 'crop-reset',
    scope: 'crop',
    group: 'Crop',
    defaultCombo: { key: 'backspace', modifiers: [] },
    description: 'Crop: back to the whole sprite',
    // Live for the whole tool: ⌫ must not delete the sprite being cropped.
    available: () => useCrop().active.value,
    run: () => useCrop().reset(),
  },
  {
    id: 'crop-apply',
    scope: 'crop',
    group: 'Crop',
    defaultCombo: { key: 'enter', modifiers: [] },
    description: 'Apply the crop',
    available: () => useCrop().plan.value !== null,
    run: () => {
      const action = useCrop().currentAction()
      if (action) void dispatchAction(action)
    },
  },
  {
    id: 'crop-cancel',
    scope: 'crop',
    group: 'Crop',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Leave the Crop tool without cropping',
    available: () => useCrop().active.value,
    run: () => useCrop().cancel(),
  },
  {
    id: 'select-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 's', modifiers: [] },
    description: 'Switch to the select tool',
    available: () => true,
    run: () => void requestTool('select'),
  },
  // Brush mode keys: each selects its paint mode AND switches to the
  // brush tool, so one press from any tool means "paint / erase / mask
  // now". `v` in a mask mode flips reveal ↔ hide; from any other mode it
  // enters the mask in reveal.
  {
    id: 'brush-paint',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'b', modifiers: [] },
    description: 'Brush: paint the sprite content',
    available: () => true,
    run: () => selectBrushMode('paint'),
  },
  {
    id: 'brush-erase',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'x', modifiers: [] },
    description: 'Brush: erase the sprite content (eraser)',
    available: () => true,
    run: () => selectBrushMode('erase'),
  },
  {
    id: 'brush-mask',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'v', modifiers: [] },
    description: 'Brush: paint the alpha mask (again: flip reveal ↔ hide)',
    available: () => true,
    run: toggleBrushMask,
  },
  {
    id: 'empty-sprite-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'e', modifiers: [] },
    description: 'Switch to the empty-sprite tool',
    available: () => true,
    run: () => void requestTool('empty-sprite'),
  },
  {
    // Plain `c` composites the clip space into an empty sprite.
    id: 'crop-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'c', modifiers: ['shift'] },
    description: 'Crop the selected sprite (Crop tool)',
    available: () => !useCrop().active.value,
    run: () => void requestTool('crop'),
  },
  {
    id: 'entity-mask-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 't', modifiers: [] },
    description: 'Switch to the entity-mask tool',
    available: () => true,
    run: () => void requestTool('entity-mask'),
  },
  {
    // `r` (free, and a plain key on German layouts too).
    id: 'turn-3d-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'r', modifiers: [] },
    description: 'Turn the selected sprite in 3D (3D Turn tool)',
    available: () => !useTurn3d().active.value,
    run: () => void requestTool('turn-3d'),
  },
  {
    id: 'generate-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'g', modifiers: [] },
    description:
      'Generate or redraw: opens the Generation Panel, asking for a sprite if none is selected',
    available: () => true,
    run: () => void requestTool('generate'),
  },
  {
    // `t` is the Magic Mask tool's key; `k` is free on common layouts.
    id: 'text-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'k', modifiers: [] },
    description: 'Place and edit text boxes (Text tool)',
    available: () => true,
    run: () => void requestTool('text'),
  },
  {
    id: 'liquify-tool',
    scope: 'global',
    group: 'Tools',
    defaultCombo: { key: 'l', modifiers: [] },
    description: 'Liquify the selected sprite, or a dragged rect (Liquify tool)',
    available: () => !useLiquify().active.value,
    run: () => void requestTool('liquify'),
  },
  bindingFor(
    'undo',
    { key: 'z', modifiers: ['meta'] },
    'History & project',
    'Undo the last command',
    () => ({
      type: 'history-undo',
    }),
  ),
  bindingFor(
    'redo',
    { key: 'z', modifiers: ['meta', 'shift'] },
    'History & project',
    'Redo the last undone command',
    () => ({ type: 'history-redo' }),
  ),
  {
    id: 'toggle-mask-view',
    scope: 'brush',
    group: 'Brush',
    defaultCombo: { key: 'm', modifiers: [] },
    description: 'Toggle the mask view (rubylith tint of the target’s alpha mask)',
    available: () =>
      useSessionState().activeTool.value === 'brush' &&
      isMaskMode(useUiPrefs().lastBrushMode.value),
    run: () => {
      const session = useSessionState()
      session.maskViewVisible.value = !session.maskViewVisible.value
    },
  },
  {
    // A hold gesture: useEyedropperGesture arms on keydown and disarms on
    // keyup of this combo's key. The dispatcher never runs it; a live entry
    // only keeps lower scopes from answering the same key.
    id: 'eyedropper-hold',
    scope: 'brush',
    group: 'Brush',
    kind: 'hold',
    defaultCombo: { key: 'w', modifiers: [] },
    description: 'Hold to pick a paint color from the canvas (eyedropper)',
    available: () => useSessionState().activeTool.value === 'brush',
    run: () => {},
  },
  {
    // `,` / `.` instead of `[` / `]`: direct unmodified keys on German
    // QWERTZ and US layouts alike — bracket punctuation would need
    // AltGr/Option and arrive carrying `alt`, which never matches.
    id: 'brush-size-smaller',
    scope: 'brush',
    group: 'Brush',
    defaultCombo: { key: ',', modifiers: [] },
    description: 'Make the brush smaller',
    available: () => useSessionState().activeTool.value === 'brush',
    run: () => nudgeBrushSize(1 / BRUSH_SIZE_NUDGE_FACTOR),
  },
  {
    id: 'brush-size-larger',
    scope: 'brush',
    group: 'Brush',
    defaultCombo: { key: '.', modifiers: [] },
    description: 'Make the brush larger',
    available: () => useSessionState().activeTool.value === 'brush',
    run: () => nudgeBrushSize(BRUSH_SIZE_NUDGE_FACTOR),
  },
  ignoringRepeat(
    bindingFor(
      'delete-selected',
      { key: 'backspace', modifiers: [] },
      'Selection & sprites',
      'Delete the selected sprites',
      () => ({
        type: 'sprite-delete',
        spriteIds: [...useSessionState().selectedSpriteIds.value],
      }),
    ),
  ),
  bindingFor(
    'duplicate-selected',
    { key: 'd', modifiers: [] },
    'Selection & sprites',
    'Duplicate the selected sprites',
    () => ({
      type: 'sprite-duplicate',
      spriteIds: [...useSessionState().selectedSpriteIds.value],
    }),
  ),
  // Copy and cut write the system clipboard from inside the key press —
  // the browser only lets a focused page with a fresh user gesture write
  // it. Paste is the browser's own paste event, not a table entry
  // (@doc docs/frontend/clipboard.md#pasting).
  bindingFor(
    'copy-selected',
    { key: 'c', modifiers: ['meta'] },
    'Selection & sprites',
    'Copy the selected sprites',
    () => ({
      type: 'sprites-copy',
      spriteIds: [...useSessionState().selectedSpriteIds.value],
    }),
  ),
  ignoringRepeat(
    bindingFor(
      'cut-selected',
      { key: 'x', modifiers: ['meta'] },
      'Selection & sprites',
      'Cut the selected sprites',
      () => ({
        type: 'sprites-cut',
        spriteIds: [...useSessionState().selectedSpriteIds.value],
      }),
    ),
  ),
  // ⇧D, the variant of duplicate: an empty sprite exactly over the one
  // selected sprite, to sketch on before a redraw. With 0 or 2+ selected
  // the action names no sprite, so it is unavailable.
  bindingFor(
    'empty-above-selected',
    { key: 'd', modifiers: ['shift'] },
    'Selection & sprites',
    'Create an empty sprite exactly over the selected sprite',
    () => {
      const selected = [...useSessionState().selectedSpriteIds.value]
      const spriteId = selected.length === 1 ? selected[0]! : ('' as SpriteId)
      return { type: 'sprite-create-empty-above', spriteId }
    },
  ),
  bindingFor(
    'flatten-selected',
    { key: 'f', modifiers: [] },
    'Selection & sprites',
    'Flatten the selected sprite (bake the visible footprint into its pixels)',
    () => {
      const [id] = [...useSessionState().selectedSpriteIds.value]
      return { type: 'sprite-flatten', spriteId: id! }
    },
  ),
  // ⌘E / ⌘⇧E (merge, as in Photoshop): the merged sprite replaces the
  // selection; the shift variant keeps the sources.
  bindingFor(
    'merge-selected',
    { key: 'e', modifiers: ['meta'] },
    'Selection & sprites',
    'Merge the selected sprites into one new sprite (sources are deleted)',
    () => ({
      type: 'sprite-merge',
      spriteIds: selectedIdsInZOrder(),
      keepSources: false,
    }),
  ),
  bindingFor(
    'merge-selected-keep',
    { key: 'e', modifiers: ['meta', 'shift'] },
    'Selection & sprites',
    'Merge the selected sprites into one new sprite (sources are kept)',
    () => ({
      type: 'sprite-merge',
      spriteIds: selectedIdsInZOrder(),
      keepSources: true,
    }),
  ),
  bindingFor(
    'bake-clip-into-empty',
    { key: 'c', modifiers: [] },
    'Selection & sprites',
    'Composite the clip canvas space into the selected empty sprite',
    () => {
      const [id] = [...useSessionState().selectedSpriteIds.value]
      return { type: 'sprite-bake-clip', spriteId: id! }
    },
  ),
  // ⌘I rather than a plain letter: inverting is destructive on the mask
  // and plain `i` would sit next to the other single-key select-tool
  // actions. Inverting twice returns to the original mask, so the flip
  // is its own inverse.
  bindingFor(
    'invert-sprite-mask',
    { key: 'i', modifiers: ['meta'] },
    'Selection & sprites',
    'Invert the alpha mask of the selected sprites',
    () => ({
      type: 'sprite-invert-mask',
      spriteIds: [...useSessionState().selectedSpriteIds.value],
    }),
  ),
  {
    id: 'toggle-selection-visibility',
    scope: 'global',
    group: 'Selection & sprites',
    defaultCombo: { key: 'h', modifiers: [] },
    description: 'Hide or show the selected sprites',
    // One target state for the whole selection: any visible member hides
    // all, an all-hidden selection shows all. Per-sprite flips would keep
    // a mixed selection permanently mixed. One press, one undoable
    // visibility command; sprites already at the target are excluded by
    // the command factory (a press that changes nothing builds nothing).
    available: () => isAvailable(toggleSelectionVisibilityAction()),
    run: () => void dispatchAction(toggleSelectionVisibilityAction()),
  },
  bindingFor(
    'save-project',
    { key: 's', modifiers: ['meta'] },
    'History & project',
    'Save the project (to its file in the projects folder, else as a download)',
    () => ({ type: 'project-save' }),
  ),
  // ⌘O replaces Chromium's open-file; like ⌘S it is chrome, not a document
  // intent: it only opens the project browser.
  {
    id: 'open-project',
    scope: 'global',
    group: 'History & project',
    defaultCombo: { key: 'o', modifiers: ['meta'] },
    description: 'Open a project from the projects folder',
    available: () => true,
    run: () => useProjectBrowser().openBrowser(),
  },
  bindingFor('zoom-to-fit', { key: '0', modifiers: [] }, 'View', 'Zoom to fit all content', () => ({
    type: 'viewport-zoom-fit',
  })),
  bindingFor(
    'zoom-fit-selection',
    { key: '1', modifiers: [] },
    'View',
    'Zoom to fit the selected sprites',
    () => ({
      type: 'viewport-zoom-fit-selection',
      spriteIds: [...useSessionState().selectedSpriteIds.value],
    }),
  ),
  {
    // A hold gesture, shown by ResolutionMapOverlay (@doc docs/frontend/resolution-map.md).
    id: 'resolution-map-hold',
    scope: 'global',
    group: 'View',
    kind: 'hold',
    defaultCombo: { key: 'z', modifiers: [] },
    description: 'Hold to show the resolution map (where the picture is fine or coarse)',
    available: () => true,
    run: () => {},
  },
  // One press, one undoable `reorderSprites` command: the block-aware
  // planner reproduces the swap / edge-clamp / whole-block nudge semantics
  // against a draft order and commits the permutation once.
  bindingFor(
    'send-backward',
    { key: ',', modifiers: [] },
    'Selection & sprites',
    'Send the selected sprites one step back in z-order',
    () => ({ type: 'zorder-nudge', step: -1 }),
  ),
  bindingFor(
    'bring-forward',
    { key: '.', modifiers: [] },
    'Selection & sprites',
    'Bring the selected sprites one step forward in z-order',
    () => ({ type: 'zorder-nudge', step: 1 }),
  ),
  bindingFor(
    'generate-selected',
    { key: 'enter', modifiers: ['meta'] },
    'Generation',
    'Generate from the selected sprite (GenerationPanel params)',
    () => {
      const [id] = [...useSessionState().selectedSpriteIds.value]
      return { type: 'job-generate', spriteId: id!, params: currentGenerationParams() }
    },
  ),
  redrawBinding(
    'redraw-selected',
    { key: 'enter', modifiers: ['alt'] },
    'Generation',
    'Refine, Replace, Blend or Expand the selection, whichever the Generation panel shows (Refine while it shows Generate); 2+ sprites refine the selection-bbox',
    () => ({
      type: 'job-redraw',
      spriteIds: [...useSessionState().selectedSpriteIds.value],
      params: currentGenerationParams(),
      variant: redrawVariantForMode(useUiPrefs().lastGenerationMode.value),
    }),
  ),
  // Session scopes and the menu rank above `global`, so Esc first leaves
  // them and the next press cancels. A held key must not do both.
  ignoringRepeat({
    id: 'cancel-work',
    scope: 'global',
    group: 'Generation',
    defaultCombo: { key: 'escape', modifiers: [] },
    description: 'Cancel the running generation, patch or Describe, or hide the live preview',
    // The Models dialog handles its own Esc.
    available: () =>
      !useModelsDialog().open.value &&
      (useDescribe().describing.value ||
        useAreaPatch().busy.value ||
        useLivePreview().shown.value !== null ||
        useJobsStore().generationBusy.value),
    run: cancelRunningWork,
  }),
  // ⌘G / ⌘⇧G hijack Chromium's ⌘G find-again / ⌘⇧G find-previous (the
  // same precedent as ⌘S hijacking save-page). Grouping needs 2+ sprites; ungrouping needs at least
  // one grouped member in the selection.
  bindingFor(
    'group-selected',
    { key: 'g', modifiers: ['meta'] },
    'Selection & sprites',
    'Group the selected sprites into one contiguous z-block',
    () => ({
      // Array order = z-order, so the ids are passed in document order.
      type: 'group-create',
      spriteIds: selectedIdsInZOrder(),
    }),
  ),
  bindingFor(
    'ungroup-selected',
    { key: 'g', modifiers: ['meta', 'shift'] },
    'Selection & sprites',
    'Ungroup the selected sprites (they become loose rows in place)',
    () => ({
      type: 'group-move-sprites',
      spriteIds: selectedIdsInZOrder(),
      targetGroupId: null,
      targetIndex: null,
    }),
  ),
]

/** The `h` press's intent: one uniform target state for the whole selection. */
function toggleSelectionVisibilityAction(): Action {
  const session = useSessionState()
  const anyVisible = useDocumentReader().sprites.value.some(
    (sprite) => session.selectedSpriteIds.value.has(sprite.id) && sprite.visible,
  )
  return {
    type: 'sprite-toggle-visibility',
    spriteIds: [...session.selectedSpriteIds.value],
    visible: !anyVisible,
  }
}
