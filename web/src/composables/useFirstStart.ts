// composables/useFirstStart.ts
//
// First start (@doc docs/frontend/models-dialog.md#first-start): on page load
// the app looks for an image model once. Without a backend it says so and
// keeps trying; without an image model it asks the user to choose one. Closing
// the dialog leaves the app usable; the next page load asks again while no model is installed.

import { computed, ref, watch } from 'vue'
import type { ModelInstallInfo } from '@/backend/base'
import { useCheckpoints } from './useCheckpoints'
import { useModelsDialog } from './useModelsDialog'
import { useSetupCheck } from './useSetupCheck'
import { useUiPrefs } from './useUiPrefs'

const RETRY_MS = 5000
/** A firewall lets requests hang instead of failing them. */
const ANSWER_MS = 5000

interface RecommendedModel {
  id: string
  title: string
  summary: string
  sizeBytes: number
  /** Pages about the model: where it is downloaded from, then its creator's. */
  links: { label: string; url: string }[]
}

/** Models offered on a first start; ids, sizes and download pages are those of
 *  the backend's bundled catalog, so the choice shows without waiting for the
 *  network. The first one is preselected. */
export const RECOMMENDED_MODELS: readonly RecommendedModel[] = [
  {
    id: 'juggernaut-xl-ragnarok',
    title: 'Juggernaut XL Ragnarok',
    summary: 'Realistic pictures, and most other styles if you name them. A good first choice.',
    sizeBytes: 7_105_350_162,
    links: [{ label: 'Hugging Face', url: 'https://huggingface.co/Kandoo/Juggernaut-XL-Ragnarok' }],
  },
  {
    id: 'nova-anime-xl-il-v18',
    title: 'Nova Anime XL',
    summary: 'Colourful anime and illustration.',
    sizeBytes: 6_939_094_236,
    links: [
      { label: 'Hugging Face', url: 'https://huggingface.co/frankjoshua/novaAnimeXL_ilV180' },
      { label: 'Civitai', url: 'https://civitai.com/models/376130' },
    ],
  },
  {
    id: 'dynavision-xl-v0.6.1',
    title: 'DynaVision XL',
    summary: 'People and characters in the look of 3D animated films.',
    sizeBytes: 6_938_041_130,
    links: [
      { label: 'Hugging Face', url: 'https://huggingface.co/Simplicity-Ai/DynaVisionXL' },
      { label: 'Civitai', url: 'https://civitai.com/models/122606' },
    ],
  },
]

type FirstStartStep = 'offline' | 'choose' | 'installing'

// -- module-singleton state ---------------------------------------------------

/** The backend did not answer yet since the page was loaded. */
const offline = ref(false)
/** The page load found no image model and the user has not closed the dialog. */
const asking = ref(false)

const { localModels, modelsInfo, refresh, refreshLocal, ready } = useCheckpoints()

const hasImageModel = computed(
  () => modelsInfo.value?.models.some((m) => m.architecture === 'sdxl') ?? false,
)
const install = computed<ModelInstallInfo | null>(() => modelsInfo.value?.install ?? null)

const step = computed<FirstStartStep | null>(() => {
  if (offline.value) return 'offline'
  if (!asking.value) return null
  return install.value?.status === 'downloading' ? 'installing' : 'choose'
})
/** The model dialog is up; the notice about a missing backend blocks nothing. */
const blocking = computed(() => asking.value && !offline.value)

function close(): void {
  offline.value = false
  asking.value = false
}

function browseAll(): void {
  close()
  useModelsDialog().openModels()
}

/** Look for an image model. Runs once per page load, wired in App.vue. */
export async function startFirstStart(): Promise<void> {
  const setupCheck = useSetupCheck()
  await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, ANSWER_MS))])
  if (modelsInfo.value === null) offline.value = true
  while (modelsInfo.value === null) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    if (modelsInfo.value !== null) break
    // Also tells the menu's Backend section that the backend answers.
    await Promise.all([setupCheck.probeBackend(), refreshLocal()])
    // The catalog could not be loaded either; nothing here waits for it.
    if (modelsInfo.value !== null) void refresh()
  }
  offline.value = false
  asking.value = !hasImageModel.value
  selectAnyModel()
}

/** With models installed but none ever selected, the first one is selected. */
function selectAnyModel(): void {
  const { lastGenerationParams } = useUiPrefs()
  const first = localModels.value.find((m) => m.architecture === 'sdxl')
  if (lastGenerationParams.value.model !== '' || !first) return
  lastGenerationParams.value = { ...lastGenerationParams.value, model: first.value }
}

watch(hasImageModel, (has) => {
  if (has) asking.value = false
})

export function useFirstStart() {
  return { step, blocking, install, close, browseAll }
}
