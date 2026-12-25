// composables/useChangeMaskPreview.ts
//
// The live preview of a single-sprite redraw's change mask
// (@doc docs/frontend/redraw-change-mask.md#seeing-the-mask): the same
// builder the submission uses, run on a reduced copy of the selected
// sprite's mask so it follows the controls live. The Generation Panel reads
// the strongest value and whether Extend is needed (the band is clipped at
// the rect) or active; the stage tints the mask while the user adjusts a
// redraw control or points at the redraw controls. While the target is
// extended (composables/useRedrawExtension) the preview covers its rect
// grown by the margins the band needs, as the redraw will.
//
// Module singleton: the panel writes the visibility flags, the stage layer
// reads the tint.

import { computed, ref } from 'vue'
import { bandFitMargins, changeMaskSurface, reducedChangeMask } from '@/canvas/changeMask'
import type { SpriteMargins } from '@/types/canvas'
import { spriteWorldTransform } from '@/canvas/geometry'
import { useRedrawExtension, useRedrawTarget } from '@/composables/useRedrawExtension'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { DEFAULT_PADDING_PERCENT, DEFAULT_REDRAW_BAND, type RedrawBand } from '@/types/canvas'

/** How long the tint stays after the last control change, in ms. */
const ADJUST_LINGER_MS = 900

const hovering = ref(false)
const adjusting = ref(false)
let adjustTimer: ReturnType<typeof setTimeout> | null = null

/** The band the redraw will use: the persisted one, defaults filled in. */
function resolvedBand(band: Partial<RedrawBand> | undefined): RedrawBand {
  return { ...DEFAULT_REDRAW_BAND, ...band }
}

export function useChangeMaskPreview() {
  const prefs = useUiPrefs()
  const extension = useRedrawExtension()

  /** The single idle sprite a Refine would act on, in Refine mode. */
  const target = useRedrawTarget()

  const band = computed(() => resolvedBand(prefs.lastGenerationParams.value.band))
  const paddingPercent = computed(
    () => prefs.lastGenerationParams.value.paddingPercent ?? DEFAULT_PADDING_PERCENT,
  )

  /** The margins the band needs beyond the target's own rect; null when it fits. */
  const fitMargins = computed<SpriteMargins | null>(() => {
    const sprite = target.value
    if (!sprite) return null
    // Reading the mask identity keeps the margins in step with mask edits.
    void sprite.mask
    return bandFitMargins(sprite, band.value, paddingPercent.value)
  })

  /** Whether the target's redraw is extended to fit its band. */
  const extended = computed(
    () => target.value !== null && extension.extendedSpriteId.value === target.value.id,
  )

  const preview = computed(() => {
    const sprite = target.value
    if (!sprite) return null
    void sprite.mask
    const margins = extended.value ? fitMargins.value : null
    const reduced = reducedChangeMask(
      sprite,
      band.value,
      paddingPercent.value,
      margins ?? undefined,
    )
    return { sprite, margins, ...reduced }
  })

  /** The strongest change anywhere, in [0, 1]; null without a target. */
  const strongest = computed(() => preview.value?.mask.max ?? null)

  /** Extend is offered while the band is clipped at the rect, or while it is active. */
  const extendOffered = computed(() => extended.value || fitMargins.value !== null)

  const visible = computed(() => preview.value !== null && (hovering.value || adjusting.value))

  /** The tint's source and world placement, while it is shown. */
  const tint = computed(() => {
    const p = preview.value
    if (!p || !visible.value) return null
    const m = p.margins
    const origin = spriteWorldTransform(p.sprite).point({ x: -(m?.left ?? 0), y: -(m?.top ?? 0) })
    return {
      surface: changeMaskSurface(p.mask),
      transform: {
        x: origin.x,
        y: origin.y,
        scaleX: p.sprite.transform.scaleX * p.sx,
        scaleY: p.sprite.transform.scaleY * p.sy,
        rotation: p.sprite.transform.rotation,
      },
    }
  })

  function setHovering(value: boolean): void {
    hovering.value = value
  }

  /** A redraw control changed: show the tint for a moment. */
  function noteAdjusting(): void {
    adjusting.value = true
    if (adjustTimer !== null) clearTimeout(adjustTimer)
    adjustTimer = setTimeout(() => {
      adjusting.value = false
      adjustTimer = null
    }, ADJUST_LINGER_MS)
  }

  return {
    target,
    band,
    strongest,
    extendOffered,
    extended,
    tint,
    setHovering,
    noteAdjusting,
  }
}
