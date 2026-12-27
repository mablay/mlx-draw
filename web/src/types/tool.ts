// types/tool.ts
//
// The shape of a Tool — what its bindings look like, what context its
// handlers receive, what it must produce on activate/deactivate. Pure types
// and small helpers; the actual tool implementations live in src/tools/.

import type Konva from 'konva'
import type { SpriteId } from './canvas'
import type { ModifierKey, PointerEventKind, PointerTarget, SessionKind } from './pointer-bindings'

export interface PointerSessionContext {
  readonly event: PointerEvent
  readonly kind: PointerEventKind
  readonly target: PointerTarget
  readonly modifiers: readonly ModifierKey[]
  readonly targetId: SpriteId | null
  readonly worldPoint: { x: number; y: number }
  readonly stage: Konva.Stage
}

export interface ActivePointerSession {
  update(event: PointerEvent, worldPoint: { x: number; y: number }): void
  end(): void
}

export type PointerHandler = (
  ctx: PointerSessionContext,
  modifiers?: readonly ModifierKey[] | undefined,
  target?: PointerTarget | undefined,
) => ActivePointerSession | void

interface Binding {
  target: PointerTarget
  event: PointerEventKind
  modifiers: readonly ModifierKey[]
  session: SessionKind
  description: string
  handler: PointerHandler
}

export type ToolId =
  | 'select'
  | 'brush'
  | 'empty-sprite'
  | 'crop'
  | 'entity-mask'
  | 'turn-3d'
  | 'liquify'
  | 'generate'
  | 'text'

export interface Tool {
  id: ToolId
  /**
   * make tool bindings explicit, don't hide them behind factories.
   * define the binding handler in separate functions.
   * The binding array should be a compact representation of
   * all bindings.
   */
  bindings: readonly Binding[]
  onActivate?(): void
  onDeactivate?(): void
}
