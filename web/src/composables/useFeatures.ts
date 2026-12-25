// composables/useFeatures.ts
//
// Opt-in features (@doc docs/frontend/models-dialog.md#features): each needs
// a large model that is downloaded only after the user enables the feature.
// This module is the one place that knows what a feature is called, whether
// it can be used now, and how to enable it.
//
// A surface that uses a feature calls `requireFeature` first. When the
// feature is not enabled, that opens the feature dialog (state here,
// FeatureDialog.vue shows it) and the caller stops. An unknown status
// (backend unreachable) lets the caller go on, so its own error shows.

import { computed, ref, watch } from 'vue'
import {
  BackendError,
  enableFeatures as requestEnable,
  type FeatureInfo,
  type FeatureKey,
  type SupportAssetState,
} from '@/backend/base'
import { useCheckpoints } from './useCheckpoints'
import { useToastStore } from './useToastStore'
import { useUiPrefs } from './useUiPrefs'

interface FeatureText {
  label: string
  /** What the user gets, one sentence. */
  summary: string
}

const FEATURE_TEXT: Record<FeatureKey, FeatureText> = {
  captions: {
    label: 'Captions and Describe',
    summary: 'Names new sprites by their content and writes a prompt from a picture.',
  },
  voice: {
    label: 'Voice prompt',
    summary: 'Turns speech into a prompt.',
  },
  replace: {
    label: 'Replace, Blend and Expand',
    summary: 'Draws a masked area anew, blends edges and extends a picture beyond its frame.',
  },
  turn3d: {
    label: '3D Turn',
    summary: 'Turns a sprite in space as if it were a solid object.',
  },
}

const FEATURE_KEYS = Object.keys(FEATURE_TEXT) as FeatureKey[]

// -- module-singleton state ---------------------------------------------------

/** The feature the dialog is about, or null while it is closed. */
const asked = ref<FeatureKey | null>(null)
/** An enable request is on its way to the backend. */
const enabling = ref(false)

function infoFor(key: FeatureKey): FeatureInfo | undefined {
  return useCheckpoints().modelsInfo.value?.features?.[key]
}

export function featureStatus(key: FeatureKey): SupportAssetState | 'unknown' {
  return infoFor(key)?.status ?? 'unknown'
}

/** Download progress in whole percent. */
export function featureProgress(info: FeatureInfo): number {
  return Math.min(100, Math.floor((info.downloaded_bytes / info.download_bytes) * 100))
}

/**
 * Whether `key` can be used now. When it is not enabled, still downloading
 * or failed, the feature dialog opens and the answer is false.
 */
export function requireFeature(key: FeatureKey): boolean {
  const status = featureStatus(key)
  if (status === 'ready' || status === 'unknown') return true
  asked.value = key
  return false
}

/**
 * Captions run by themselves after a generation, so the dialog offers them
 * once; after that only an explicit use asks again.
 */
export function offerCaptionsOnce(): void {
  const { captionsOffered } = useUiPrefs()
  if (captionsOffered.value || featureStatus('captions') !== 'missing') return
  captionsOffered.value = true
  asked.value = 'captions'
}

async function enable(keys: FeatureKey[]): Promise<void> {
  if (keys.length === 0 || enabling.value) return
  enabling.value = true
  try {
    await requestEnable(keys)
    // The fresh status starts the download polling.
    await useCheckpoints().refreshLocal()
  } catch (error) {
    const reason = error instanceof BackendError ? `: ${error.message}` : ''
    useToastStore().push(`Could not start the download${reason}`, 'error')
  } finally {
    enabling.value = false
  }
}

function close(): void {
  asked.value = null
}

// A finished download is announced wherever the user is by then.
watch(
  () => FEATURE_KEYS.map(featureStatus),
  (now, before) => {
    FEATURE_KEYS.forEach((key, i) => {
      if (before[i] !== 'downloading') return
      const { label } = FEATURE_TEXT[key]
      if (now[i] === 'ready') useToastStore().push(`${label} is ready to use`)
      if (now[i] === 'failed') useToastStore().push(`${label}: download failed`, 'error')
    })
  },
)

export function useFeatures() {
  const { modelsInfo } = useCheckpoints()
  /** Every feature the backend reports, in display order. */
  const features = computed(() =>
    FEATURE_KEYS.flatMap((key) => {
      const info = modelsInfo.value?.features?.[key]
      return info ? [{ key, ...FEATURE_TEXT[key], ...info }] : []
    }),
  )
  /** The features "Enable all" would download. */
  const notEnabled = computed(() =>
    features.value.filter((f) => f.status === 'missing' || f.status === 'failed'),
  )
  return { asked, enabling, features, notEnabled, enable, close }
}
