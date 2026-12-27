// types/pointer-bindings.ts
//
// Pure type layer describing what the dispatcher sees on the canvas.
// Tables of bindings live in the per-tool files (src/tools/<id>.ts), not
// here — this file is just the dispatch-time source of truth for the
// vocabulary tools speak in.

export type PointerTarget = 'canvas' | 'sprite' | 'selection-handle'
export type PointerEventKind = 'click' | 'drag' | 'wheel'

export type ModifierKey = 'shift' | 'alt' | 'meta' | 'ctrl'

export type SessionKind =
  | 'select-replace'
  | 'select-add'
  | 'select-clear'
  | 'select-and-maybe-drag'
  | 'marquee-select'
  | 'marquee-add'
  | 'marquee-remove'
  | 'move-selection'
  | 'pan'
  | 'zoom'
  | 'draw-empty-sprite-bbox'
  | 'draw-text-box'
  | 'magic-mask-frame'
  | 'magic-mask-points'
  | 'turn-3d-orbit'
  | 'turn-3d-roll'
  | 'turn-3d-move'
  | 'liquify-frame'
  | 'liquify-stroke'
  | 'crop-pick'
  | 'paint-stroke'
  | 'replace-area'
  | 'adjust-brush-size'
  | 'adjust-brush-hardness'
  | 'adjust-brush-opacity'

export function modifiersFromEvent(event: PointerEvent | MouseEvent): readonly ModifierKey[] {
  const out: ModifierKey[] = []
  if (event.shiftKey) out.push('shift')
  if (event.altKey) out.push('alt')
  if (event.metaKey) out.push('meta')
  if (event.ctrlKey) out.push('ctrl')
  return out
}

export function sameModifiers(a: readonly ModifierKey[], b: readonly ModifierKey[]): boolean {
  return a.length === b.length && a.every((m) => b.includes(m))
}
