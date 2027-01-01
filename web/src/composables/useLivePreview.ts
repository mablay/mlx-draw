// composables/useLivePreview.ts
//
// The rough picture shown while the user types a Generate prompt
// (@doc docs/frontend/live-preview.md). It is drawn over the selected sprite
// and is never part of the document: no history, no save, no export. After a
// submit it covers the pending sprite until that sprite's first own preview.
//
// Module-level state: the panel asks for previews, the canvas draws them, and
// the generation effect runtime hands them over.

import { computed, ref, shallowRef, toRaw, watch } from 'vue'
import { nextSeed } from '@/application/seed'
import { openLivePreview, type LivePreviewStream } from '@/backend/livePreview'
import { resolveEffort, schedule } from '@/backend/quality'
import { computeDims } from '@/backend/sizes'
import { isEffectivelyVisible } from '@/canvas/document'
import { sourceFittingTransform } from '@/canvas/sprite'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import type { useUiPrefs } from '@/composables/useUiPrefs'
import type { CanvasSprite, RasterSurface, SpriteId } from '@/types/canvas'

const picture = shallowRef<ImageBitmap | null>(null)
/** The sprite the picture lies on. */
const hostId = ref<SpriteId | null>(null)
/** After a submit: the pending sprite's placeholder, which the picture covers
 *  for as long as it is the sprite's content. */
const placeholder = shallowRef<RasterSurface | null>(null)
/** Why there is no clear picture, for the panel's switch. */
const problem = ref<string | null>(null)

type Prefs = ReturnType<typeof useUiPrefs>

/** The panel's own preferences: another instance would see what the user
 *  typed only after the next tick. */
let form: Prefs | null = null

let stream: LivePreviewStream | null = null
/** The last request, so that a space at the end does not ask again. */
let asked = ''

function stop(): void {
  stream?.close()
  stream = null
  asked = ''
}

function clear(): void {
  stop()
  picture.value = null
  hostId.value = null
  placeholder.value = null
  problem.value = null
}

function connect(): LivePreviewStream {
  return openLivePreview({
    onPicture(bitmap, hidden) {
      // The replaced bitmap is left to the garbage collector: the canvas may
      // still draw it once more.
      picture.value = bitmap
      problem.value = hidden ? 'Hidden by SFW mode' : null
    },
    onError(message) {
      problem.value = message
    },
    onLost() {
      stream = null
      asked = ''
    },
  })
}

/** The one selected sprite while Generate could use it, else null. */
function selectedTarget(): CanvasSprite | null {
  const session = useSessionState()
  if (!form?.livePreview.value || session.activeTool.value !== 'generate') return null
  if (form.lastGenerationMode.value !== 'generate') return null
  const [id, ...others] = session.selectedSpriteIds.value
  if (id === undefined || others.length > 0) return null
  return useDocumentReader().sprites.value.find((s) => s.id === id) ?? null
}

/** Ask for a preview of the current form. Called when the user edits the prompt. */
function request(): void {
  if (!form) return
  const params = form.lastGenerationParams.value
  const target = selectedTarget()
  const jobRuns = useDocumentReader().sprites.value.some((s) => s.status.kind === 'pending')
  if (jobRuns) return
  if (!target || params.model === '' || params.prompt.trim() === '') {
    clear()
    return
  }
  if (hostId.value !== target.id || placeholder.value !== null) clear()
  hostId.value = target.id
  const args = {
    mode: 'generate' as const,
    model: params.model,
    prompt: params.prompt.trimEnd(),
    seed: nextSeed(params),
    // The submission's own; the preview runs its fixed steps instead.
    schedule: { ...schedule, steps: resolveEffort(params.effort) },
    ...computeDims(target.content.width, target.content.height),
    sfw: form.sfwMode.value,
  }
  const key = JSON.stringify(args)
  if (key === asked) return
  stream ??= connect()
  asked = key
  stream.request(args)
}

/** The submission of `sourceId` inserted `pending`: keep the picture on it
 *  until it has one of its own. */
function handOver(sourceId: SpriteId, pending: CanvasSprite): void {
  if (hostId.value !== sourceId || picture.value === null || placeholder.value !== null) {
    clear()
    return
  }
  stop()
  hostId.value = pending.id
  placeholder.value = toRaw(pending.content)
}

/** The picture and its place on the canvas, while it shows. */
const shown = computed(() => {
  const image = picture.value
  const doc = useDocumentReader()
  const host = doc.sprites.value.find((s) => s.id === hostId.value)
  if (!image || !host) return null
  if (placeholder.value !== null) {
    const covered = host.status.kind === 'pending' && toRaw(host.content) === placeholder.value
    if (!covered || !isEffectivelyVisible(doc.document.value, host)) return null
  }
  const { width, height } = image
  return { image, width, height, ...sourceFittingTransform(host, width, height) }
})

/**
 * End the preview when what it belongs to changes, and renew it when the seed
 * or the model does. Called once, in the panel's setup, with its preferences.
 */
function followForm(prefs: Prefs): void {
  form = prefs
  const session = useSessionState()
  const belongs = (): boolean => selectedTarget()?.id === hostId.value
  watch(
    () => [
      session.activeTool.value,
      prefs.lastGenerationMode.value,
      [...session.selectedSpriteIds.value].join(),
      prefs.livePreview.value,
    ],
    () => {
      if (hostId.value !== null && !belongs()) clear()
    },
  )
  // A picture made before the switch may be one the mode would hide.
  watch(prefs.sfwMode, clear)
  watch(
    () => {
      const { model, seed, seedMode } = prefs.lastGenerationParams.value
      return [model, seed, seedMode].join()
    },
    () => {
      if (hostId.value !== null && placeholder.value === null && belongs()) request()
    },
  )
}

export function useLivePreview() {
  return { shown, problem, request, clear, handOver, followForm }
}
