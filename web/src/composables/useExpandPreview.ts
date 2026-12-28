// composables/useExpandPreview.ts
//
// The canvas side of Expand: whether the frame and its handles show, the
// render plan for the session frame, and the tint of the hole a submission
// would send, with its strip fainter beside it, from the reduced build (at most 256 px on its longest side).
// The frame shows while the Generate tool is active in Expand mode with
// exactly one idle sprite selected; the tint follows the frame live during
// a drag and is cut to the frame (the render's surplus beyond it is cut
// from the result too). The frame's outline is the tint's outline: no crop
// outline is drawn. (@doc docs/frontend/expand.md#seeing-the-new-area-before-submitting)
//
// One reduced build serves the tint and the panel's availability check: it
// is a computed over the selected sprite, the session frame and the scene
// the build reads, so it rebuilds once per change of any of them (a frame
// drag rebuilds once per rendered frame at most), and every reader in that
// tick shares it. A build for another sprite or frame (an automation
// action's own frame) runs anew.
//
// Module singleton: the computeds live in a detached scope started on
// first use.

import { computed, effectScope, type ComputedRef } from 'vue'
import { changeTintSurface } from '@/canvas/changeMask'
import { expandTintPlacement, type ExpandTintPlacement } from '@/canvas/expandHandles'
import { reducedExpandMask } from '@/canvas/expandMask'
import { planExpand, type ExpandPlan, type ExpandPlanResult } from '@/canvas/expandPlan'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useSessionState } from '@/composables/useSessionState'
import { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, Document, RasterSurface, SpriteId } from '@/types/canvas'

/** The reduced hole build's result, as `reducedExpandMask` returns it. */
type ReducedExpandHole = ReturnType<typeof reducedExpandMask>

/** The Expand tint while it is shown. */
interface ExpandTint extends ExpandTintPlacement {
  surface: RasterSurface
}

interface ExpandPreviewState {
  /** The single idle sprite in Expand mode, whatever the tool; null otherwise. */
  sprite: ComputedRef<CanvasSprite | null>
  /** Whether the frame and its handles show: `sprite` with the Generate tool active. */
  frameShown: ComputedRef<boolean>
  /** The plan for `sprite` and the session frame; null without a sprite. */
  planned: ComputedRef<ExpandPlanResult | null>
  /** The reduced hole for that plan; null without a sprite or a plan. */
  hole: ComputedRef<ReducedExpandHole | null>
  /** The tint's surface and placement while the frame shows and the hole is not empty. */
  tint: ComputedRef<ExpandTint | null>
}

let state: ExpandPreviewState | null = null

function createState(): ExpandPreviewState {
  const doc = useDocumentReader()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const frame = useExpandFrame()

  const sprite = computed(() => {
    if (prefs.lastGenerationMode.value !== 'expand') return null
    const ids = session.selectedSpriteIds.value
    if (ids.size !== 1) return null
    const [id] = ids
    const found = doc.sprites.value.find((o) => o.id === id)
    return found && found.status.kind === 'idle' ? found : null
  })

  const frameShown = computed(
    () => sprite.value !== null && session.activeTool.value === 'generate',
  )

  const planned = computed(() => {
    const s = sprite.value
    if (!s) return null
    return planExpand(s.content.width, s.content.height, frame.extensionFor(s.id))
  })

  // Reads the scene through the sized extract, so it tracks every sprite
  // property the flattened render reads (placement, visibility, surfaces).
  const hole = computed(() => {
    const s = sprite.value
    const p = planned.value
    if (!s || !p || !p.ok) return null
    return reducedExpandMask(doc.document.value, s.id, p.plan)
  })

  const surface = computed(() => {
    const h = hole.value
    return h && h.ok ? changeTintSurface(h.mask) : null
  })

  const tint = computed(() => {
    const s = sprite.value
    const p = planned.value
    const img = surface.value
    if (!frameShown.value || !s || !p || !p.ok || !img) return null
    void s.transform.x
    void s.transform.y
    void s.transform.scaleX
    void s.transform.scaleY
    void s.transform.rotation
    return { surface: img, ...expandTintPlacement(s, p.plan, img.width, img.height) }
  })

  return { sprite, frameShown, planned, hole, tint }
}

/** Whether two extensions are the same on every side. */
function sameExtension(a: ExpandPlan['extension'], b: ExpandPlan['extension']): boolean {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
}

export function useExpandPreview(): ExpandPreviewState & {
  reducedHole: (doc: Document, spriteId: SpriteId, plan: ExpandPlan) => ReducedExpandHole
} {
  state ??= effectScope(true).run(createState)!
  const shared = state

  /**
   * `reducedExpandMask` with the shared build: the session's build when it
   * is for the same sprite and frame, else a build of its own.
   */
  function reducedHole(doc: Document, spriteId: SpriteId, plan: ExpandPlan): ReducedExpandHole {
    const s = shared.sprite.value
    const p = shared.planned.value
    if (s && s.id === spriteId && p && p.ok && sameExtension(p.plan.extension, plan.extension)) {
      const h = shared.hole.value
      if (h) return h
    }
    return reducedExpandMask(doc, spriteId, plan)
  }

  return { ...shared, reducedHole }
}
