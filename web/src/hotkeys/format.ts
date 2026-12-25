// hotkeys/format.ts
//
// One display form for combos (@doc docs/frontend/hotkeys.md#displaying-shortcuts):
// macOS glyphs in Apple's order (⌥ ⇧ ⌘, then the key), named keys as
// symbols, letters upper-case. Keycap hints and tooltips use hotkeyLabel so
// they always show the user's effective combo.

import type { HotkeyCombo, HotkeyId } from '@/types/hotkey'
import type { ModifierKey } from '@/types/pointer-bindings'
import { comboFor } from './config'

const MODIFIER_GLYPHS: [ModifierKey, string][] = [
  ['alt', '⌥'],
  ['shift', '⇧'],
  ['meta', '⌘'],
]

const KEY_NAMES: Record<string, string> = {
  escape: 'esc',
  enter: '⏎',
  backspace: '⌫',
  delete: '⌦',
  tab: '⇥',
  ' ': 'Space',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  home: 'Home',
  end: 'End',
  pageup: 'PgUp',
  pagedown: 'PgDn',
}

function formatKey(key: string): string {
  const named = KEY_NAMES[key]
  if (named) return named
  // Function keys and other named keys keep their capitalised name.
  if (key.length > 1) return key.charAt(0).toUpperCase() + key.slice(1)
  return key.toUpperCase()
}

export function formatCombo(combo: HotkeyCombo): string {
  const glyphs = MODIFIER_GLYPHS.filter(([m]) => combo.modifiers.includes(m)).map(([, g]) => g)
  return glyphs.join('') + formatKey(combo.key)
}

/** The effective combo of `id` for display; '' when the user left it unbound. */
export function hotkeyLabel(id: HotkeyId): string {
  const combo = comboFor(id)
  return combo ? formatCombo(combo) : ''
}

/** `label (combo)` for tooltips, or just the label when unbound. */
export function titleWithHotkey(label: string, id: HotkeyId): string {
  const key = hotkeyLabel(id)
  return key ? `${label} (${key})` : label
}
