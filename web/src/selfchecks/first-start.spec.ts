// src/selfchecks/first-start.spec.ts
//
// Self-check fixtures for the first start: a missing backend is named and
// waited for, a missing image model is asked for, and an install shows its
// progress, its failure and its end, after which the model is selected.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { ModelInstallInfo, ModelsInfo } from '@/backend/base'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { startFirstStart, useFirstStart } from '@/composables/useFirstStart'
import { useModelsDialog } from '@/composables/useModelsDialog'
import { useToastStore } from '@/composables/useToastStore'
import { useUiPrefs } from '@/composables/useUiPrefs'

interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const NOVA = 'nova-anime-xl-il-v18'

function models(installed: string[], install: Partial<ModelInstallInfo> | null = null): ModelsInfo {
  return {
    models: installed.map((id) => ({
      id,
      filename: `${id}.safetensors`,
      path: '',
      source: 'hf_cache',
      size_bytes: 1,
      architecture: 'sdxl',
      sha256: null,
    })),
    installed_catalog_ids: installed,
    install: install && {
      id: NOVA,
      title: 'Nova Anime XL',
      status: 'downloading',
      download_bytes: 1000,
      downloaded_bytes: 0,
      error: null,
      ...install,
    },
    support_assets: {} as ModelsInfo['support_assets'],
    features: {},
    disk_usage: { checkpoints_bytes: 0, support_bytes: 0, total_bytes: 0 },
    models_root: '',
    checkpoint_lru_cap: 1,
    size_contract: { alignment: 64, min_area_mp: 0.2, max_area_mp: 5 },
  }
}

export async function runFirstStartSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const check = (name: string, actual: unknown, expected: unknown): void => {
    const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)]
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const { modelsInfo, refreshLocal } = useCheckpoints()
  const first = useFirstStart()
  const dialog = useModelsDialog()
  const toasts = useToastStore()
  const params = useUiPrefs().lastGenerationParams
  const saved = { models: modelsInfo.value, params: params.value }
  const realFetch = globalThis.fetch

  let served = models([])
  const posts: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    let body: unknown = served
    if (init?.method === 'POST') {
      posts.push(new URL(url, location.href).pathname)
      served = models([], { downloaded_bytes: 420 })
      body = { id: NOVA, installed: false }
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const card = (): HTMLElement | null => document.querySelector('.first-start-card')
  const press = async (text: string): Promise<void> => {
    const buttons = [...(card()?.querySelectorAll('button') ?? [])]
    buttons.find((b) => b.textContent!.includes(text))?.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await nextTick()
  }
  const poll = async (state: ModelsInfo): Promise<void> => {
    served = state
    await refreshLocal()
    await nextTick()
  }
  const announced = (text: string): boolean => toasts.messages.some((t) => t.message === text)

  try {
    // -- no backend yet -------------------------------------------------------
    first.close()
    modelsInfo.value = null
    params.value = { ...params.value, model: '' }
    const started = startFirstStart()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const notice = document.querySelector('.offline-notice')
    check('a missing backend is named', notice?.textContent?.includes('pnpm serve'), true)
    check('without blocking the app', first.blocking.value, false)
    await started
    await nextTick()
    check('it goes away with the backend', document.querySelector('.offline-notice'), null)

    // -- choosing -------------------------------------------------------------
    check('a missing model is asked for', first.step.value, 'choose')
    check('and blocks the hotkeys', first.blocking.value, true)
    check('three are offered', card()?.querySelectorAll('input[type=radio]').length, 3)
    const links = [...(card()?.querySelectorAll<HTMLAnchorElement>('.model a') ?? [])]
    check(
      'each links to its download page in a new tab',
      links.filter((a) => a.host === 'huggingface.co' && a.target === '_blank').length,
      3,
    )
    await press('Not now')
    check('it can be dismissed', [card(), posts.length], [null, 0])

    await startFirstStart()
    await nextTick()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    await nextTick()
    check('Escape dismisses it', card(), null)

    await startFirstStart()
    await nextTick()
    await press('Browse all models')
    check('the full dialog replaces it', [card(), dialog.open.value], [null, true])
    dialog.closeModels()

    // -- installing -----------------------------------------------------------
    await startFirstStart()
    await nextTick()
    card()?.querySelector<HTMLInputElement>(`input[value="${NOVA}"]`)?.click()
    await nextTick()
    await press('Download')
    check('the chosen model is installed', posts, [`/models/catalog/${NOVA}/install`])
    check('the progress shows', card()?.textContent?.includes('42 %'), true)
    check('no other install can start', dialog.installingId.value, NOVA)
    await poll(models([], { downloaded_bytes: 1000 }))
    check('a full download is checked', card()?.textContent?.includes('Checking the file'), true)

    await poll(models([], { status: 'failed', error: 'disk full' }))
    check('a failure is explained', card()?.textContent?.includes('disk full'), true)
    check('and announced', announced('Nova Anime XL was not installed: disk full'), true)
    check('and can be retried', dialog.installingId.value, null)

    await press('Download')
    check('the retry runs', first.step.value, 'installing')
    await poll(models([NOVA]))
    check('the end closes the dialog', card(), null)
    check('and is announced', announced('Nova Anime XL is ready to use'), true)
    check('the new model is selected', params.value.model, NOVA)

    // -- after a page reload during an install, with a model in use -----------
    await poll(models(['other'], { id: 'new', title: 'New' }))
    check('a running install is picked up', dialog.installingId.value, 'new')
    params.value = { ...params.value, model: 'other' }
    await poll(models(['new', 'other']))
    check('a usable selection stays', params.value.model, 'other')

    // -- models installed, none selected --------------------------------------
    params.value = { ...params.value, model: '' }
    await startFirstStart()
    check('an installed model needs no question', first.step.value, null)
    check('an empty selection is filled', params.value.model, 'new')
  } finally {
    globalThis.fetch = realFetch
    first.close()
    dialog.closeModels()
    modelsInfo.value = saved.models
    params.value = saved.params
  }
  return results
}
