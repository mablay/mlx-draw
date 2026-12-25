// composables/useStageBridge.ts
//
// Module-singleton bridge to the live Konva.Stage, registered by
// CanvasStage on mount and cleared on unmount — the same
// register/access pattern the document store used to own, moved out of
// it so the write store stays a pure document surface and stage-tree
// components never need to import it:
//
//  - the document store's write funnel (`recomposite`) reads the
//    registered stage to invalidate per-sprite Konva image caches after
//    recompositing — see `clearSpriteImageCache`;
//  - read-side consumers outside the stage tree (the eyedropper
//    magnifier sampling the world layer's canvas) resolve the stage
//    through `activeStage`.
//
// Pure bridge: no document access, no reactivity — a stage reference is
// an imperative handle, not state the UI renders from.

import type Konva from 'konva'

const stageRef: { current: Konva.Stage | null } = { current: null }

export function useStageBridge() {
  /**
   * Register the live Konva.Stage (or clear it with null). CanvasStage
   * calls this on mount and unmount.
   */
  function setActiveStage(stage: Konva.Stage | null): void {
    stageRef.current = stage
  }

  /** The registered stage, or null while no stage is mounted. */
  function activeStage(): Konva.Stage | null {
    return stageRef.current
  }

  return { setActiveStage, activeStage }
}
