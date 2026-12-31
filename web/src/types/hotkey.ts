// types/hotkey.ts
//
// Pure types for the central hotkey system — what a binding looks like,
// what context its action receives, its scope and dialog group
// (@doc docs/frontend/hotkeys.md#scopes-and-precedence). Mirrors
// types/tool.ts: types here, the default binding table in
// src/hotkeys/registry.ts, the user's effective combos in
// src/hotkeys/config.ts and the window wiring in
// src/composables/useHotkeyDispatch.ts.
//
// Dispatch-time note: hotkeys normalize `ctrl` into `meta` — the dispatcher
// maps metaKey OR ctrlKey onto 'meta' (platform-agnostic, matching how the
// original undo/redo listener behaved) — so binding tables never declare
// 'ctrl' in `combo.modifiers`.

import type { ModifierKey } from './pointer-bindings'

export type HotkeyId =
  | 'undo'
  | 'redo'
  | 'select-tool'
  | 'brush-paint'
  | 'brush-erase'
  | 'brush-mask'
  | 'empty-sprite-tool'
  | 'crop-tool'
  | 'crop-reset'
  | 'crop-apply'
  | 'crop-cancel'
  | 'entity-mask-tool'
  | 'turn-3d-tool'
  | 'turn-3d-reset'
  | 'turn-3d-apply'
  | 'turn-3d-cancel'
  | 'generate-tool'
  | 'text-tool'
  | 'liquify-tool'
  | 'liquify-mode-warp'
  | 'liquify-mode-bloat'
  | 'liquify-mode-pucker'
  | 'liquify-mode-twirl'
  | 'liquify-mode-smooth'
  | 'liquify-mode-restore'
  | 'liquify-undo'
  | 'liquify-redo'
  | 'liquify-reset'
  | 'liquify-apply'
  | 'liquify-cancel'
  | 'liquify-size-smaller'
  | 'liquify-size-larger'
  | 'replace-area-brush'
  | 'replace-area-brush-alt'
  | 'replace-area-object'
  | 'replace-area-flip'
  | 'replace-area-cycle-object'
  | 'replace-area-undo'
  | 'replace-area-redo'
  | 'replace-area-size-smaller'
  | 'replace-area-size-larger'
  | 'replace-area-patch'
  | 'magic-mask-cycle-candidate'
  | 'magic-mask-remove-point'
  | 'magic-mask-apply-default'
  | 'magic-mask-remove'
  | 'magic-mask-isolate'
  | 'magic-mask-removing-back'
  | 'magic-mask-copy'
  | 'magic-mask-cancel'
  | 'app-menu-close'
  | 'toggle-mask-view'
  | 'brush-size-smaller'
  | 'brush-size-larger'
  | 'toggle-selection-visibility'
  | 'save-project'
  | 'open-project'
  | 'zoom-to-fit'
  | 'zoom-fit-selection'
  | 'send-backward'
  | 'bring-forward'
  | 'generate-selected'
  | 'redraw-selected'
  | 'cancel-work'
  | 'delete-selected'
  | 'duplicate-selected'
  | 'copy-selected'
  | 'cut-selected'
  | 'empty-above-selected'
  | 'flatten-selected'
  | 'merge-selected'
  | 'merge-selected-keep'
  | 'bake-clip-into-empty'
  | 'invert-sprite-mask'
  | 'group-selected'
  | 'ungroup-selected'
  | 'eyedropper-hold'
  | 'resolution-map-hold'

/**
 * The context a binding is live in. Dispatch tries scopes in
 * HOTKEY_SCOPE_PRECEDENCE order, so a key bound in a session scope pre-empts
 * the same key in a broader scope; two bindings conflict only when they share
 * a combo within one scope.
 */
export type HotkeyScope =
  | 'menu'
  | 'magic-mask-removing'
  | 'magic-mask'
  | 'turn-3d'
  | 'liquify'
  | 'crop'
  | 'replace-area'
  | 'brush'
  | 'global'

export const HOTKEY_SCOPE_PRECEDENCE: readonly HotkeyScope[] = [
  'menu',
  'magic-mask-removing',
  'magic-mask',
  'turn-3d',
  'liquify',
  'crop',
  'replace-area',
  'brush',
  'global',
]

/** Plain-language name of each scope, for the shortcuts dialog. */
export const HOTKEY_SCOPE_LABELS: Record<HotkeyScope, string> = {
  menu: 'the open menu',
  'magic-mask-removing': 'the Magic Mask grow step (Remove, Isolate)',
  'magic-mask': 'a Magic Mask session',
  'turn-3d': 'a 3D Turn session',
  liquify: 'a Liquify session',
  crop: 'the Crop tool',
  'replace-area': 'selecting a Replace area',
  brush: 'the brush tool',
  global: 'everywhere',
}

/** Section heading in the shortcuts dialog, listed in this order. */
export type HotkeyGroup =
  | 'Tools'
  | 'Brush'
  | 'Selection & sprites'
  | 'Generation'
  | 'Replace area'
  | 'View'
  | 'History & project'
  | 'Magic Mask'
  | 'Liquify'
  | 'Crop'
  | '3D Turn'
  | 'Menu'

export const HOTKEY_GROUP_ORDER: readonly HotkeyGroup[] = [
  'Tools',
  'Brush',
  'Selection & sprites',
  'Generation',
  'Replace area',
  'View',
  'History & project',
  'Magic Mask',
  'Liquify',
  'Crop',
  '3D Turn',
  'Menu',
]

export interface HotkeyCombo {
  /** event.key, matched case-insensitively ('z' matches 'Z' under shift). */
  key: string
  /** Exact required modifier set ('meta' already covers ctrl, see header). */
  modifiers: readonly ModifierKey[]
}

export interface HotkeyContext {
  readonly event: KeyboardEvent
}

export interface HotkeyBinding {
  id: HotkeyId
  /** The shipped combo; the effective one (user override or this) comes from hotkeys/config.ts. */
  defaultCombo: HotkeyCombo
  scope: HotkeyScope
  group: HotkeyGroup
  /**
   * 'press' (default) runs once at keydown through the dispatcher. 'hold'
   * bindings are armed while their key is down (composables/useHoldHotkey.ts);
   * the dispatcher only lets a live one pre-empt lower scopes.
   */
  kind?: 'press' | 'hold'
  /** Cheat-sheet-ready text, like tool bindings' description. */
  description: string
  /**
   * Evaluated at keydown against reactive state. False → binding skipped
   * without preventDefault (and the scan continues, allowing future
   * same-combo/different-condition bindings).
   */
  available: () => boolean
  /** The action — usually builds+pushes a command; tool-state actions (x) are allowed too. */
  run: (ctx: HotkeyContext) => void
}
