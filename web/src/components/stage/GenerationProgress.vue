<!--
  GenerationProgress.vue — the generating sprite's progress: what runs, how
  far it is, how to cancel it (@doc docs/frontend/job-effects.md#progress).

  Ordinary DOM between the stage and the panels, so it keeps one readable
  size and stays upright at any zoom or rotation. It sits just below the
  sprite and moves up into the picture where the window or the Generation
  Panel leaves no room. The position is read from the live Konva node every
  frame while a job runs: a drag moves that node without going through Vue.
-->
<template>
  <div
    v-if="view"
    ref="rootEl"
    class="generation-progress"
    :style="{
      transform: `translate(${place?.x ?? 0}px, ${place?.y ?? 0}px)`,
      visibility: place ? 'visible' : 'hidden',
    }"
  >
    <div class="line">
      <span class="label">{{ view.label }}</span>
      <span class="steps">{{ view.steps }}</span>
      <HotkeyHint id="cancel-work" />
    </div>
    <div
      class="track"
      role="progressbar"
      aria-label="Generation progress"
      :aria-valuenow="view.fraction === null ? undefined : Math.round(view.fraction * 100)"
    >
      <div
        class="fill"
        :class="{ unknown: view.fraction === null }"
        :style="view.fraction === null ? {} : { width: `${view.fraction * 100}%` }"
      ></div>
    </div>
    <div v-if="hiddenByScreening" class="note">Hidden by SFW mode</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type Konva from 'konva'
import HotkeyHint from '@/components/chrome/HotkeyHint.vue'
import { progressView } from '@/application/generationModes'
import { useJobsStore } from '@/composables/useJobsStore'
import { useStageBridge } from '@/composables/useStageBridge'
import { useViewport } from '@/composables/useViewport'
import { placeBelow, type ScreenRect } from '@/canvas/progressPlacement'

const jobs = useJobsStore()
const { viewport } = useViewport()

// A cancelled job's sprite is gone while its last step still runs: nothing
// to attach to, and the submit button says "Cancelling…".
const job = computed(() => (jobs.cancelling.value ? null : jobs.activeJob.value))
const view = computed(() => (job.value ? progressView(job.value, jobs.progress.value) : null))
const hiddenByScreening = computed(
  () => job.value !== null && jobs.hiddenPreviewSpriteId.value === job.value.targetSpriteId,
)

const rootEl = ref<HTMLElement | null>(null)
const place = ref<{ x: number; y: number } | null>(null)
let frame: number | null = null

function spriteRect(): ScreenRect | null {
  const id = job.value?.targetSpriteId
  const node = useStageBridge().activeStage()?.findOne<Konva.Group>(`.sprite-${id}`)
  return node?.isVisible() ? node.getClientRect({ skipStroke: true, skipShadow: true }) : null
}

function follow(): void {
  frame = requestAnimationFrame(follow)
  const el = rootEl.value
  const rect = spriteRect()
  const panel = document.querySelector('.generation-panel')?.getBoundingClientRect() ?? null
  const size = el ? { width: el.offsetWidth, height: el.offsetHeight } : null
  const next = rect && size ? placeBelow(rect, size, viewport, panel) : null
  if (next?.x !== place.value?.x || next?.y !== place.value?.y) place.value = next
}

function stop(): void {
  if (frame !== null) cancelAnimationFrame(frame)
  frame = null
  place.value = null
}

watch(
  () => job.value?.id ?? null,
  (id) => {
    stop()
    if (id !== null) follow()
  },
  { immediate: true },
)
onUnmounted(stop)
</script>

<style scoped>
.generation-progress {
  position: absolute;
  top: 0;
  left: 0;
  box-sizing: border-box;
  width: 220px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  color: #ddd;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.line {
  display: flex;
  align-items: center;
  gap: 8px;
}
.steps {
  flex: 1;
}
.line :deep(kbd) {
  padding: 0 5px;
  border: 1px solid #444;
  border-radius: 4px;
  color: #aaa;
  font: inherit;
  font-size: 11px;
}
.track {
  height: 6px;
  border-radius: 3px;
  overflow: hidden;
  background: #333;
}
.fill {
  height: 100%;
  border-radius: 3px;
  background: #2f5cff;
  transition: width 0.2s ease-out;
}
.fill.unknown {
  width: 35%;
  animation: progress-slide 1.4s ease-in-out infinite alternate;
}
@keyframes progress-slide {
  from {
    transform: translateX(0);
  }
  to {
    transform: translateX(186%);
  }
}
@media (prefers-reduced-motion: reduce) {
  .fill.unknown {
    animation: none;
  }
}
.note {
  color: #ffb44f;
  font-size: 11px;
}
</style>
