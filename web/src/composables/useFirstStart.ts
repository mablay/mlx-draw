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

/** Models offered on a first start; ids and sizes are those of the backend's
 *  bundled catalog, so the choice shows without waiting for the network. */
export const RECOMMENDED_MODELS = [
  {
    id: 'juggernaut-xl-ragnarok',
    title: 'Juggernaut XL Ragnarok',
    summary: 'A versatile model, strongest in realistic pictures. A good first choice.',
    sizeBytes: 7_105_350_162,
  },
  {
    id: 'realvisxl-v5.0',
    title: 'RealVisXL V5.0',
    summary: 'Tuned for photographs: people, places and light look more realistic.',
    sizeBytes: 6_938_065_488,
  },
] as const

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
  await ready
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
