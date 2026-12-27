// composables/useStagePointerHover.ts
//
// Container-relative pointer hover state for the stage overlay layers
// that need the "over the canvas, not over chrome" signal plus the
// current screen point (brush cursor ring, eyedropper magnifier). Listeners
// live on the stage's DOM container: its pointerenter/pointerleave pair
// is the exact over/not-over signal, since panels are DOM siblings
// above the stage and entering one fires pointerleave. The screen point
// is container-relative — the same space `stage.getIntersection`
// consumes for hit tests.
//
// The container is resolved after a tick: vue-konva swaps the stage's
// detached placeholder container for the real DOM wrapper in the Stage
// component's own onMounted, which runs after a child overlay's —
// grabbing stage.container() in a child's onMounted would bind to a div
// that never enters the DOM (works after HMR remount, dead on fresh
// load). Resolving via the layer's getStage() is safe in child
// onMounted: the stage node exists since setup.

import { nextTick, onMounted, onUnmounted, ref, type Ref } from 'vue'
import type Konva from 'konva'

export interface StagePointerHover {
  pointerOverCanvas: Ref<boolean>
  pointerScreen: Ref<{ x: number; y: number } | null>
  /** The bound container, for overlays that style it (cursor hiding). */
  container: Ref<HTMLElement | null>
}

export function useStagePointerHover(
  getStage: () => Konva.Stage | null | undefined,
): StagePointerHover {
  const pointerOverCanvas = ref(false)
  const pointerScreen = ref<{ x: number; y: number } | null>(null)
  const container = ref<HTMLElement | null>(null)

  let boundContainer: HTMLElement | null = null
  let disposed = false

  function onPointerEnter(): void {
    pointerOverCanvas.value = true
  }

  function onPointerMove(event: PointerEvent): void {
    const bound = boundContainer
    if (!bound) return
    const rect = bound.getBoundingClientRect()
    pointerOverCanvas.value = true
    pointerScreen.value = { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  function onPointerLeave(): void {
    pointerOverCanvas.value = false
  }

  function unbindContainer(): void {
    const bound = boundContainer
    boundContainer = null
    if (!bound) return
    bound.removeEventListener('pointerenter', onPointerEnter)
    bound.removeEventListener('pointermove', onPointerMove)
    bound.removeEventListener('pointerleave', onPointerLeave)
  }

  onMounted(async () => {
    await nextTick()
    if (disposed) return
    const stage = getStage()
    if (!stage) return
    boundContainer = stage.container()
    container.value = boundContainer
    boundContainer.addEventListener('pointerenter', onPointerEnter)
    boundContainer.addEventListener('pointermove', onPointerMove)
    boundContainer.addEventListener('pointerleave', onPointerLeave)
  })

  onUnmounted(() => {
    disposed = true
    unbindContainer()
  })

  return { pointerOverCanvas, pointerScreen, container }
}
