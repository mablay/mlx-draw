// composables/useSetupCheck.ts
//
// Setup Check aggregation: one module-singleton view over every requirement
// the SPA has against the MLX backend — the backend reachable (`GET
// /health`), the selected checkpoint installed (`GET /models`), the support
// assets the generation path needs (the DMD2 LoRA is required for
// generation; the rest degrade features and only warn), and size-contract drift
// between the backend and the frontend mirror in `backend/sizes.ts`
// (warning only). Each row is a status with a suggested action.
//
// Row status semantics:
//   ok        — verified present
//   missing   — verified absent (blocks generation)
//   warn      — degraded but usable (non-blocking)
//   unknown   — cannot verify right now (warning only, does not block)
//   checking  — probe in flight / asset downloading in the background
//
// The checkpoint row's action opens the Models dialog (the single install
// surface — local-only pick here, no inline install flow). `blockers`
// drives the GenerationPanel submit gating; the burger menu's Backend
// section renders the rows, and `severity` drives the marker on its button.

import { computed, ref } from 'vue'
import { getHealth, type SupportAssetInfo, type SupportAssetKey } from '@/backend/base'
import { MAX_AREA_MP, MIN_AREA_MP, ALIGNMENT } from '@/backend/sizes'
import { useCheckpoints } from './useCheckpoints'
import { SUPPORT_ASSET_LABELS } from './useModelsDialog'
import { useAppMenu } from './useAppMenu'
import { useUiPrefs } from './useUiPrefs'

export type CheckStatus = 'ok' | 'missing' | 'warn' | 'unknown' | 'checking'
type CheckAction = 'retry' | 'open-models'

export interface SetupCheckRow {
  id: string
  label: string
  status: CheckStatus
  detail: string
  action: CheckAction | null
  /** Whether this row blocks generation while not ok. */
  blocking: boolean
}

// -- module-singleton state -------------------------------------------------

const backendState = ref<'checking' | 'ok' | 'unreachable'>('checking')
/** A check is in flight (shared by the menu and the job effects). */
const checking = ref(false)

export function useSetupCheck() {
  const prefs = useUiPrefs()
  const { modelsInfo, refresh: refreshModels } = useCheckpoints()

  // -- probes ---------------------------------------------------------------

  async function probeBackend(): Promise<void> {
    backendState.value = 'checking'
    try {
      await getHealth()
      backendState.value = 'ok'
    } catch {
      backendState.value = 'unreachable'
    }
  }

  async function checkAll(): Promise<void> {
    await Promise.all([probeBackend(), refreshModels()])
  }

  // -- rows -----------------------------------------------------------------

  const backendRow = computed<SetupCheckRow>(() => ({
    id: 'backend',
    label: 'Backend connection',
    status:
      backendState.value === 'ok'
        ? 'ok'
        : backendState.value === 'checking'
          ? 'checking'
          : 'missing',
    detail:
      backendState.value === 'ok'
        ? 'The MLX backend is reachable.'
        : backendState.value === 'checking'
          ? 'Checking…'
          : 'The backend is not reachable — start it and retry.',
    action: backendState.value === 'ok' ? null : 'retry',
    blocking: backendState.value !== 'ok',
  }))

  const checkpointRow = computed<SetupCheckRow>(() => {
    const model = prefs.lastGenerationParams.value.model
    const local = modelsInfo.value
    if (local === null) {
      return {
        id: 'checkpoint',
        label: 'Checkpoint',
        status: 'unknown',
        detail: `Cannot verify checkpoint "${model || '(none)'}" — the backend model list is unavailable.`,
        action: 'retry',
        blocking: false,
      }
    }
    if (model === '') {
      return {
        id: 'checkpoint',
        label: 'Checkpoint',
        status: 'missing',
        detail: 'No model selected — pick one in the Models dialog.',
        action: 'open-models',
        blocking: true,
      }
    }
    if (local.models.some((m) => m.id === model) || local.installed_catalog_ids.includes(model)) {
      return {
        id: 'checkpoint',
        label: 'Checkpoint',
        status: 'ok',
        detail: `${model} is installed on the backend.`,
        action: null,
        blocking: false,
      }
    }
    return {
      id: 'checkpoint',
      label: 'Checkpoint',
      status: 'missing',
      detail: `Checkpoint "${model}" is not installed on the backend — install it in the Models dialog.`,
      action: 'open-models',
      blocking: true,
    }
  })

  const assetsRow = computed<SetupCheckRow>(() => {
    const support = modelsInfo.value?.support_assets
    if (support === undefined) {
      return {
        id: 'assets',
        label: 'Support assets',
        status: 'unknown',
        detail: 'Cannot verify support assets — the backend model list is unavailable.',
        action: 'retry',
        blocking: false,
      }
    }
    // The NSFW detector has its own row (it blocks only while SFW mode is on).
    // A feature the user has not enabled is no problem to report.
    const optIn = new Set(Object.values(modelsInfo.value?.features ?? {}).map((f) => f.asset))
    const entries = (Object.entries(support) as [SupportAssetKey, SupportAssetInfo][]).filter(
      ([key, asset]) => key !== 'nsfw_detector' && !(optIn.has(key) && asset.status === 'missing'),
    )
    if (entries.every(([, asset]) => asset.status === 'ready')) {
      return {
        id: 'assets',
        label: 'Support assets',
        status: 'ok',
        detail: 'All required models are installed.',
        action: null,
        blocking: false,
      }
    }
    // Per-asset detail lines; the DMD2 LoRA is required for generation
    // (blocked until cached), the rest only degrade
    // features (decoder previews, VLM captioning, token counts).
    const downloading = entries.filter(([, a]) => a.status === 'downloading')
    const failed = entries.filter(([, a]) => a.status === 'failed')
    const missing = entries.filter(([, a]) => a.status === 'missing')
    const lines: string[] = []
    if (downloading.length > 0) {
      lines.push(
        `Downloading in background: ${downloading.map(([key]) => SUPPORT_ASSET_LABELS[key] ?? key).join(', ')}…`,
      )
    }
    if (failed.length > 0) {
      lines.push(
        `Failed: ${failed.map(([key]) => SUPPORT_ASSET_LABELS[key] ?? key).join(', ')}` +
          ` — ${failed
            .map(([, a]) => a.error)
            .filter(Boolean)
            .join('; ')}` +
          ' (retries on next backend start; features also under Models…).',
      )
    }
    if (missing.length > 0) {
      lines.push(
        `Missing (non-blocking): ${missing.map(([key]) => SUPPORT_ASSET_LABELS[key] ?? key).join(', ')}.`,
      )
    }
    const dmd2 = support.dmd2_lora
    if (dmd2.status !== 'ready') {
      return {
        id: 'assets',
        label: 'Support assets',
        // While the bootstrapper downloads the LoRA the row shows the
        // checking-style "downloading in background" state but still
        // blocks — generation needs the asset.
        status: dmd2.status === 'downloading' ? 'checking' : 'missing',
        detail:
          dmd2.status === 'downloading'
            ? `Required asset downloading in background: ${SUPPORT_ASSET_LABELS['dmd2_lora']} (generation is blocked until it is cached).`
            : `Required asset unavailable: ${SUPPORT_ASSET_LABELS['dmd2_lora']}` +
              (dmd2.error ? ` — ${dmd2.error}` : '') +
              ' (generation is blocked; retries on next backend start, or implicitly on first use).',
        action: 'retry',
        blocking: true,
      }
    }
    return {
      id: 'assets',
      label: 'Support assets',
      status: downloading.length > 0 ? 'checking' : 'warn',
      detail: lines.join('\n'),
      action: null,
      blocking: false,
    }
  })

  const sizeContractRow = computed<SetupCheckRow>(() => {
    const contract = modelsInfo.value?.size_contract
    if (contract === undefined) {
      return {
        id: 'size-contract',
        label: 'Size contract',
        status: 'unknown',
        detail: 'Cannot compare the size contract — the backend model list is unavailable.',
        action: null,
        blocking: false,
      }
    }
    const drifted =
      contract.alignment !== ALIGNMENT ||
      contract.min_area_mp !== MIN_AREA_MP ||
      contract.max_area_mp !== MAX_AREA_MP
    if (!drifted) {
      return {
        id: 'size-contract',
        label: 'Size contract',
        status: 'ok',
        detail: `Backend and frontend agree (/${ALIGNMENT}, ${MIN_AREA_MP}-${MAX_AREA_MP} MP).`,
        action: null,
        blocking: false,
      }
    }
    return {
      id: 'size-contract',
      label: 'Size contract',
      status: 'warn',
      detail:
        `Frontend/backend size-contract drift — backend: /${contract.alignment}, ` +
        `${contract.min_area_mp}-${contract.max_area_mp} MP; frontend: /${ALIGNMENT}, ` +
        `${MIN_AREA_MP}-${MAX_AREA_MP} MP. Update the frontend mirror.`,
      action: null,
      blocking: false,
    }
  })

  // The SFW detector: required only while SFW mode is on, so a user who
  // switched it off is never blocked by the asset.
  const sfwRow = computed<SetupCheckRow>(() => {
    const label = 'Safe mode detector'
    if (!prefs.sfwMode.value) {
      return {
        id: 'sfw',
        label,
        status: 'ok',
        detail: 'SFW mode is off — the detector is not needed.',
        action: null,
        blocking: false,
      }
    }
    const detector = modelsInfo.value?.support_assets.nsfw_detector
    if (detector === undefined) {
      return {
        id: 'sfw',
        label,
        status: 'unknown',
        detail: 'Cannot verify the NSFW detector — the backend model list is unavailable.',
        action: 'retry',
        blocking: false,
      }
    }
    if (detector.status === 'ready') {
      return {
        id: 'sfw',
        label,
        status: 'ok',
        detail: 'The NSFW detector is cached.',
        action: null,
        blocking: false,
      }
    }
    const downloading = detector.status === 'downloading'
    return {
      id: 'sfw',
      label,
      status: downloading ? 'checking' : 'missing',
      detail: downloading
        ? 'SFW mode is on and the NSFW detector is still downloading — generation waits for it. You can switch SFW mode off in the menu under Safe mode.'
        : 'SFW mode is on but the NSFW detector is unavailable' +
          (detector.error ? ` (${detector.error})` : '') +
          ' — retry, or switch SFW mode off in the menu under Safe mode.',
      action: 'retry',
      blocking: true,
    }
  })

  const rows = computed<SetupCheckRow[]>(() => [
    backendRow.value,
    checkpointRow.value,
    assetsRow.value,
    sfwRow.value,
    sizeContractRow.value,
  ])

  const blockers = computed(() =>
    rows.value.filter((r) => r.blocking && r.status !== 'ok').map((r) => r.detail),
  )
  const allOk = computed(() => blockers.value.length === 0)

  const severity = computed<'ok' | 'warn' | 'error'>(() => {
    if (blockers.value.length > 0) return 'error'
    if (rows.value.some((r) => r.status === 'warn' || r.status === 'unknown')) return 'warn'
    return 'ok'
  })

  const summary = computed<string>(() => {
    const blocking = rows.value.find((r) => r.blocking && r.status !== 'ok')
    if (blocking) {
      if (blocking.id === 'backend') {
        return blocking.status === 'checking' ? 'Checking…' : 'Backend unreachable'
      }
      return blocking.label
    }
    const warnings = rows.value.filter((r) => r.status === 'warn' || r.status === 'unknown').length
    if (warnings > 0) return warnings === 1 ? '1 warning' : `${warnings} warnings`
    return 'Ready'
  })

  /** The detector's menu line: ready / downloading / missing (with Retry). */
  const detectorState = computed<'ready' | 'downloading' | 'missing' | 'unknown'>(() => {
    const status = modelsInfo.value?.support_assets.nsfw_detector?.status
    if (status === undefined) return 'unknown'
    return status === 'ready' || status === 'downloading' ? status : 'missing'
  })

  async function recheck(): Promise<void> {
    checking.value = true
    try {
      await checkAll()
    } finally {
      checking.value = false
    }
  }

  function revealSetupCheck(): void {
    useAppMenu().openMenu({ expandBackend: true })
  }

  return {
    rows,
    blockers,
    allOk,
    backendState,
    severity,
    summary,
    detectorState,
    checking,
    checkAll,
    probeBackend,
    recheck,
    revealSetupCheck,
  }
}
