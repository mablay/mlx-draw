// hotkeys/config.ts
//
// The user's hotkey configuration (@doc docs/frontend/hotkeys.md#user-configuration):
// effective combos = the user's overrides over the registry defaults. Every
// consumer — the dispatcher, the eyedropper gesture, keycap hints, tooltips
// and the shortcuts dialog — reads combos through `comboFor`, so a rebind
// reaches all of them at once.
//
// Persistence: only overrides are stored (localStorage, the same mechanism
// as the UI preferences), so a changed default still reaches every binding
// the user never touched. `null` marks a binding the user left unbound.
// Stored data is sanitized on read: unknown ids, malformed combos and a
// foreign version are dropped, `ctrl` folds into `meta`.
//
// Conflicts are same-combo-within-one-scope only; a session scope taking a
// key from a broader scope is the intended precedence, reported as a note.

import { useLocalStorage } from '@vueuse/core'
import type { HotkeyBinding, HotkeyCombo, HotkeyId, HotkeyScope } from '@/types/hotkey'
import type { ModifierKey } from '@/types/pointer-bindings'
import { sameModifiers } from '@/types/pointer-bindings'
import { hotkeyBindings } from './registry'

export const HOTKEY_STORAGE_KEY = 'mlxdraw-hotkey-overrides'
const STORAGE_VERSION = 1

type Overrides = Partial<Record<HotkeyId, HotkeyCombo | null>>

interface StoredOverrides {
  version: number
  overrides: Overrides
}

const bindingById = new Map<HotkeyId, HotkeyBinding>(hotkeyBindings.map((b) => [b.id, b]))

/** Canonical modifier order — stored and compared combos always use it. */
const MODIFIER_ORDER: readonly ModifierKey[] = ['shift', 'alt', 'meta']

/** Keys that are modifiers themselves (or no real key) — capture keeps waiting on them. */
const NON_KEYS = new Set([
  'shift',
  'alt',
  'meta',
  'control',
  'os',
  'altgraph',
  'capslock',
  'fn',
  'fnlock',
  'hyper',
  'super',
  'dead',
  'process',
  'unidentified',
])

/** Combos the browser keeps to itself (close/quit/new tab/window) — a page never receives them. */
const BROWSER_RESERVED: readonly HotkeyCombo[] = [
  { key: 'w', modifiers: ['meta'] },
  { key: 'q', modifiers: ['meta'] },
  { key: 't', modifiers: ['meta'] },
  { key: 'n', modifiers: ['meta'] },
  { key: 't', modifiers: ['shift', 'meta'] },
  { key: 'n', modifiers: ['shift', 'meta'] },
]

/**
 * Lower-case key, `ctrl` folded into `meta`, modifiers deduplicated in
 * canonical order. Null for anything that is not a usable combo.
 */
function normalizeCombo(raw: unknown): HotkeyCombo | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { key, modifiers } = raw as { key?: unknown; modifiers?: unknown }
  if (typeof key !== 'string' || key.length === 0) return null
  if (!Array.isArray(modifiers)) return null
  const set = new Set<ModifierKey>()
  for (const m of modifiers) {
    if (m === 'ctrl' || m === 'meta') set.add('meta')
    else if (m === 'shift' || m === 'alt') set.add(m)
    else return null
  }
  const lower = key.toLowerCase()
  if (NON_KEYS.has(lower)) return null
  return { key: lower, modifiers: MODIFIER_ORDER.filter((m) => set.has(m)) }
}

export function sameCombo(a: HotkeyCombo, b: HotkeyCombo): boolean {
  return a.key === b.key && sameModifiers(a.modifiers, b.modifiers)
}

/** Sanitize whatever storage holds into a valid override table. */
export function sanitizeStoredOverrides(raw: unknown): StoredOverrides {
  const empty: StoredOverrides = { version: STORAGE_VERSION, overrides: {} }
  if (typeof raw !== 'object' || raw === null) return empty
  const { version, overrides } = raw as { version?: unknown; overrides?: unknown }
  if (version !== STORAGE_VERSION || typeof overrides !== 'object' || overrides === null) {
    return empty
  }
  const clean: Overrides = {}
  for (const [id, value] of Object.entries(overrides)) {
    if (!bindingById.has(id as HotkeyId)) continue
    if (value === null) {
      clean[id as HotkeyId] = null
      continue
    }
    const combo = normalizeCombo(value)
    if (combo) clean[id as HotkeyId] = combo
  }
  return { version: STORAGE_VERSION, overrides: clean }
}

const storage = useLocalStorage<StoredOverrides>(
  HOTKEY_STORAGE_KEY,
  { version: STORAGE_VERSION, overrides: {} },
  {
    serializer: {
      read: (text) => {
        try {
          return sanitizeStoredOverrides(JSON.parse(text))
        } catch {
          return sanitizeStoredOverrides(null)
        }
      },
      write: (value) => JSON.stringify(value),
    },
  },
)

function writeOverrides(next: Overrides): void {
  storage.value = { version: STORAGE_VERSION, overrides: next }
}

function bindingOf(id: HotkeyId): HotkeyBinding {
  const binding = bindingById.get(id)
  if (!binding) throw new Error(`unknown hotkey id: ${id}`)
  return binding
}

/** The combo `id` answers to now (reactive): the override, else the default; null when unbound. */
export function comboFor(id: HotkeyId): HotkeyCombo | null {
  const overrides = storage.value.overrides
  if (id in overrides) return overrides[id] ?? null
  return bindingOf(id).defaultCombo
}

export function isModified(id: HotkeyId): boolean {
  return id in storage.value.overrides
}

/** Assign `combo` to `id`. Assigning the default drops the override. */
export function setCombo(id: HotkeyId, combo: HotkeyCombo): void {
  const normalized = normalizeCombo(combo)
  if (!normalized) throw new Error(`invalid hotkey combo for ${id}`)
  const next: Overrides = { ...storage.value.overrides }
  if (sameCombo(normalized, bindingOf(id).defaultCombo)) delete next[id]
  else next[id] = normalized
  writeOverrides(next)
}

/** Leave `id` without a key. */
export function unbind(id: HotkeyId): void {
  writeOverrides({ ...storage.value.overrides, [id]: null })
}

/** Back to the shipped default. */
export function resetHotkey(id: HotkeyId): void {
  const next: Overrides = { ...storage.value.overrides }
  delete next[id]
  writeOverrides(next)
}

export function resetAllHotkeys(): void {
  writeOverrides({})
}

/** Other bindings in the same scope already answering to `combo`. */
export function conflictsFor(id: HotkeyId, combo: HotkeyCombo): HotkeyBinding[] {
  const scope = bindingOf(id).scope
  return hotkeyBindings.filter((other) => {
    if (other.id === id || other.scope !== scope) return false
    const current = comboFor(other.id)
    return current !== null && sameCombo(current, combo)
  })
}

/**
 * The broader scopes a scope's keys take precedence over while it is live.
 * Sessions run under their own tool, so the brush scope is never live
 * alongside one; only `global` (and the Magic Mask session under its
 * grow step) can be overridden.
 */
const BROADER_SCOPES: Record<HotkeyScope, readonly HotkeyScope[]> = {
  menu: ['global'],
  'magic-mask-removing': ['magic-mask', 'global'],
  'magic-mask': ['global'],
  'turn-3d': ['global'],
  liquify: ['global'],
  crop: ['global'],
  'replace-area': ['global'],
  brush: ['global'],
  global: [],
}

/** Bindings in broader scopes that `id`'s combo takes over while `id`'s scope is live. */
export function overriddenBy(id: HotkeyId): HotkeyBinding[] {
  const combo = comboFor(id)
  if (!combo) return []
  const broader = BROADER_SCOPES[bindingOf(id).scope]
  return hotkeyBindings.filter((other) => {
    if (!broader.includes(other.scope)) return false
    const current = comboFor(other.id)
    return current !== null && sameCombo(current, combo)
  })
}

/** Why `combo` cannot be used, or null when it can. */
export function refusalReason(combo: HotkeyCombo): string | null {
  if (BROWSER_RESERVED.some((reserved) => sameCombo(reserved, combo))) {
    return 'The browser keeps this combination for itself, so the app never receives it.'
  }
  return null
}

/** Pressed modifiers, ctrl folded into meta (platform-agnostic), in canonical order. */
function eventModifiers(event: KeyboardEvent): readonly ModifierKey[] {
  const modifiers: ModifierKey[] = []
  if (event.shiftKey) modifiers.push('shift')
  if (event.altKey) modifiers.push('alt')
  if (event.metaKey || event.ctrlKey) modifiers.push('meta')
  return modifiers
}

/** The event as a combo, or null for a lone modifier / dead key. */
export function comboFromEvent(event: KeyboardEvent): HotkeyCombo | null {
  return normalizeCombo({ key: event.key, modifiers: eventModifiers(event) })
}

/** True when `event` is the effective combo of `id` (for element-local key handlers). */
export function matchesHotkey(event: KeyboardEvent, id: HotkeyId): boolean {
  const combo = comboFor(id)
  const pressed = comboFromEvent(event)
  return combo !== null && pressed !== null && sameCombo(combo, pressed)
}
