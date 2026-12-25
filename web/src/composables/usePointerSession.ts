// composables/usePointerSession.ts
//
// Modifier-gesture live-value reflection. This composable is the actual
// writer: while a gesture is
// active, `update()` writes the in-progress property value back to
// `useUiPrefs().lastBrushSettings`, so the brush panel's slider moves
// live (it's bound directly to that ref via the panel). The mapping is
// screen-space delta → ±1.0 over ±200px, clamped to [0, 1] — large enough
// to cover a comfortable full-swing drag without being twitchy.
//
// Decision rule (per brush.ts's PointerSession doc): at pointerdown, the
// binding that matched the active modifier combo decides whether this is
// a gesture — that decision is owned by the brush tool, not this
// composable. The brush binding owns the gesture lifetime; this
// composable just runs the value math + holds the reactive state the HUD
// reads.

import { computed, reactive } from 'vue'
import { useSessionState } from './useSessionState'
import { useUiPrefs } from './useUiPrefs'
import {
  defaultBrushGestureBindings,
  type BrushAdjustableProperty,
  type BrushGesture,
  type PointerSession,
} from '@/types/brush'

function comboFor(
  event: PointerEvent | KeyboardEvent | MouseEvent,
): keyof typeof defaultBrushGestureBindings | null {
  if (event.altKey && event.shiftKey) return 'alt+shift'
  if (event.altKey && event.metaKey) return 'alt+meta'
  if (event.altKey) return 'alt'
  return null
}

function propertyFor(combo: keyof typeof defaultBrushGestureBindings): BrushAdjustableProperty {
  return defaultBrushGestureBindings[combo]
}

// ±200px of pointer travel -> ±1.0 of property value. Large enough to
// feel deliberate (a flick won't blow past the end), small enough that
// one full sweep covers the full range.
const GESTURE_TRAVEL_FOR_FULL_RANGE = 200

/** Which `BrushSettings` field each adjustable property writes to. */
function fieldFor(property: BrushAdjustableProperty): 'sizeRatio' | 'hardness' | 'opacity' {
  if (property === 'size') return 'sizeRatio'
  if (property === 'hardness') return 'hardness'
  return 'opacity'
}

interface RunningGesture {
  gesture: BrushGesture
  currentPointer: { x: number; y: number }
}

const running = reactive<{ gesture: RunningGesture | null }>({ gesture: null })

export function usePointerSession() {
  const session = useSessionState()
  const prefs = useUiPrefs()

  const isGesture = computed(() => session.pointerSession.value?.kind === 'gesture')
  const liveGesture = computed(() => running.gesture)
  const activeProperty = computed<BrushAdjustableProperty | null>(() => {
    const g = running.gesture
    return g ? g.gesture.property : null
  })
  const delta = computed<{ x: number; y: number }>(() => {
    const g = running.gesture
    if (!g) return { x: 0, y: 0 }
    return {
      x: g.currentPointer.x - g.gesture.startPointer.x,
      y: g.currentPointer.y - g.gesture.startPointer.y,
    }
  })

  /**
   * Decide at pointerdown. The session stays a `gesture` for the rest of the
   * pointer interaction even if the modifier is released mid-drag — see
   * brush.ts's PointerSession doc.
   */
  function begin(event: PointerEvent | MouseEvent, currentValue: number): PointerSession {
    const combo = comboFor(event)
    if (!combo) {
      // Not a modifier gesture — this composable only owns modifier
      // gestures, so a non-combo pointerdown returns a no-op stroke
      // session shape so downstream consumers see a stable interface.
      const stroke: PointerSession = {
        kind: 'stroke',
        stroke: {
          target: { kind: 'sprite-alpha', spriteId: '' as never, mode: 'reveal' },
          settings: { sizeRatio: 0.1, hardness: 0.8, opacity: 1 },
          lastStampPoint: { x: 0, y: 0 },
          scratch: {
            width: 0,
            height: 0,
            canvas: document.createElement('canvas'),
            ctx: null as never,
            markDirty() {},
          },
        },
      }
      void currentValue
      return stroke
    }
    const property = propertyFor(combo)
    const gesture: BrushGesture = {
      property,
      startValue: currentValue,
      startPointer: { x: event.clientX, y: event.clientY },
    }
    const ps: PointerSession = { kind: 'gesture', gesture }
    running.gesture = {
      gesture,
      currentPointer: { x: event.clientX, y: event.clientY },
    }
    session.setPointerSession(ps)
    return ps
  }

  function update(event: PointerEvent | MouseEvent): void {
    const g = running.gesture
    if (!g) return
    g.currentPointer = { x: event.clientX, y: event.clientY }
    const { gesture, currentPointer } = g
    const dx = currentPointer.x - gesture.startPointer.x
    const next = Math.min(1, Math.max(0, gesture.startValue + dx / GESTURE_TRAVEL_FOR_FULL_RANGE))
    const field = fieldFor(gesture.property)
    prefs.lastBrushSettings.value = { ...prefs.lastBrushSettings.value, [field]: next }
  }

  function end(): void {
    running.gesture = null
    session.setPointerSession(null)
  }

  return {
    isGesture,
    liveGesture,
    activeProperty,
    delta,
    begin,
    update,
    end,
  }
}
