// src/selfchecks/features.spec.ts
//
// Self-check fixtures for opt-in features: using one that is not enabled
// opens the feature dialog instead of failing or downloading silently, the
// dialog enables or is dismissed, the automatic caption offers itself once,
// 3D Turn hands the tool back, the Models dialog enables everything at once,
// and the setup check does not complain about features left off.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { FeatureInfo, FeatureKey, ModelsInfo, SupportAssetState } from '@/backend/base'
import { createEmptySprite } from '@/canvas/sprite'
import { useCheckpoints } from '@/composables/useCheckpoints'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { requireFeature, useFeatures } from '@/composables/useFeatures'
import { downloadPercent, useModelsDialog } from '@/composables/useModelsDialog'
import { useSessionState } from '@/composables/useSessionState'
import { useSetupCheck } from '@/composables/useSetupCheck'
import { captionSpriteName } from '@/composables/useSpriteName'
import { useToastStore } from '@/composables/useToastStore'
import { useTurn3d } from '@/composables/useTurn3d'
import { useUiPrefs } from '@/composables/useUiPrefs'

interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

const ASSETS = {
  captions: 'vlm',
  voice: 'asr',
  replace: 'controlnet',
  turn3d: 'geometry',
} as const

function models(statuses: Partial<Record<FeatureKey, SupportAssetState>>): ModelsInfo {
  const asset = (status: SupportAssetState) => ({ status, size_bytes: null, error: null })
  const of = (key: FeatureKey): SupportAssetState => statuses[key] ?? 'missing'
  const feature = (key: FeatureKey): FeatureInfo => ({
    asset: ASSETS[key],
    status: of(key),
    download_bytes: 2_000_000_000,
    downloaded_bytes: of(key) === 'downloading' ? 500_000_000 : 0,
    error: of(key) === 'failed' ? 'disk full' : null,
  })
  return {
    models: [],
    installed_catalog_ids: [],
    support_assets: {
      dmd2_lora: asset('ready'),
      taesd_decoder: asset('ready'),
      nsfw_detector: asset('ready'),
      clip_tokenizers: asset('ready'),
      segmentation: asset('ready'),
      matting: asset('ready'),
      lama: asset('ready'),
      vlm: asset(of('captions')),
      asr: asset(of('voice')),
      controlnet: asset(of('replace')),
      geometry: asset(of('turn3d')),
    },
    features: {
      captions: feature('captions'),
      voice: feature('voice'),
      replace: feature('replace'),
      turn3d: feature('turn3d'),
    },
    disk_usage: { checkpoints_bytes: 0, support_bytes: 0, total_bytes: 0 },
    models_root: '',
    checkpoint_lru_cap: 1,
    size_contract: { alignment: 64, min_area_mp: 0.2, max_area_mp: 5 },
  }
}

export async function runFeaturesSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const check = (name: string, actual: unknown, expected: unknown): void => {
    const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)]
    results.push({ name, pass: a === e, actual: a, expected: e })
  }

  const { modelsInfo } = useCheckpoints()
  const features = useFeatures()
  const doc = useDocumentStore()
  const session = useSessionState()
  const prefs = useUiPrefs()
  const dialog = useModelsDialog()
  const toasts = useToastStore()

  const saved = {
    models: modelsInfo.value,
    sprites: [...doc.sprites.value],
    offered: prefs.captionsOffered.value,
    tool: session.activeTool.value,
  }
  const realFetch = globalThis.fetch
  const enabled: string[][] = []
  const urls: string[] = []
  let served = models({})
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    urls.push(url)
    if (url.endsWith('/features/enable')) {
      const keys = (JSON.parse(String(init?.body)) as { features: FeatureKey[] }).features
      enabled.push(keys)
      served = models(Object.fromEntries(keys.map((key) => [key, 'downloading'])))
    }
    return new Response(JSON.stringify(served), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const card = (): HTMLElement | null => document.querySelector('.feature-card')
  const button = (root: ParentNode | null, text: string): HTMLButtonElement | undefined =>
    [...(root?.querySelectorAll('button') ?? [])].find((b) => b.textContent!.includes(text))
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await nextTick()
  }

  try {
    // -- using a feature ----------------------------------------------------
    modelsInfo.value = models({ voice: 'ready' })
    check('an enabled feature may run', requireFeature('voice'), true)
    check('and opens no dialog', features.asked.value, null)

    check('a feature that is not enabled may not run', requireFeature('replace'), false)
    await nextTick()
    check(
      'the dialog names it',
      card()?.querySelector('h3')?.textContent,
      'Replace, Blend and Expand',
    )
    check('and its size', card()?.textContent?.includes('2.00 GB'), true)
    button(card(), 'Not now')?.click()
    await nextTick()
    check('it can be dismissed', [card() === null, enabled.length], [true, 0])

    requireFeature('replace')
    await nextTick()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    await nextTick()
    check('Escape dismisses it', card(), null)

    requireFeature('replace')
    await nextTick()
    button(card(), 'Enable and download')?.click()
    await settle()
    check('enabling asks the backend for that feature', enabled, [['replace']])
    check('the dialog then shows the progress', card()?.textContent?.includes('25 %'), true)
    button(card(), 'Close')?.click()

    modelsInfo.value = models({ replace: 'ready' })
    await nextTick()
    check(
      'a finished download is announced',
      toasts.messages.some((t) => t.message === 'Replace, Blend and Expand is ready to use'),
      true,
    )
    modelsInfo.value = null
    check('an unknown status does not block', requireFeature('replace'), true)

    // -- captions -----------------------------------------------------------
    modelsInfo.value = models({})
    prefs.captionsOffered.value = false
    const sprite = createEmptySprite(64, 64, {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    })
    doc.addSprite(sprite)
    urls.length = 0
    const skipped = { outcome: 'skipped', reason: 'captions are not enabled' }
    check('the automatic caption is skipped', await captionSpriteName(sprite.id), skipped)
    check('without any request', urls, [])
    check('and offers the feature', features.asked.value, 'captions')
    features.close()
    await captionSpriteName(sprite.id)
    check('only once', features.asked.value, null)
    await captionSpriteName(sprite.id, { overwrite: true })
    check('the caption button always asks', features.asked.value, 'captions')
    features.close()

    // -- 3D Turn ------------------------------------------------------------
    session.setActiveTool('turn-3d')
    await settle()
    check('3D Turn asks', features.asked.value, 'turn3d')
    check('hands the tool back', session.activeTool.value, 'select')
    check('and starts no session', useTurn3d().active.value, false)
    features.close()

    // -- the setup check ----------------------------------------------------
    const assets = useSetupCheck().rows.value.find((row) => row.id === 'assets')
    check('features left off are no warning', assets?.status, 'ok')

    // -- the Models dialog --------------------------------------------------
    modelsInfo.value = models({ voice: 'ready', captions: 'failed' })
    dialog.openModels()
    await nextTick()
    const body = document.querySelector('.models-card')
    check('a failed download shows its error', body?.textContent?.includes('disk full'), true)
    enabled.length = 0
    const all = button(body, 'Enable all')
    check('Enable all shows the total', all?.textContent?.trim(), 'Enable all (6.00 GB)')
    all?.click()
    await settle()
    check('and enables what is missing or failed', enabled, [['captions', 'replace', 'turn3d']])
    check(
      'progress is in whole percent',
      downloadPercent(models({ turn3d: 'downloading' }).features.turn3d!),
      25,
    )
  } finally {
    globalThis.fetch = realFetch
    dialog.closeModels()
    features.close()
    modelsInfo.value = saved.models
    doc.sprites.value.splice(0, doc.sprites.value.length, ...saved.sprites)
    prefs.captionsOffered.value = saved.offered
    session.setActiveTool(saved.tool)
  }
  return results
}
