// src/selfchecks/app-menu.spec.ts
//
// Burger menu self-check: the Backend section's severity mapping (driven
// through `recheck()` against a stubbed backend), the marker on the trigger,
// reveal / Esc / outside-click behaviour on the real mounted menu, the Esc
// binding's precedence over the session cancels, and the menu layer
// stacking above a pinned panel.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import { nextTick } from 'vue'
import type { ModelsInfo, SupportAssetKey, SupportAssetInfo } from '@/backend/base'
import { ALIGNMENT, MAX_AREA_MP, MIN_AREA_MP } from '@/backend/sizes'
import { hotkeyBindings } from '@/hotkeys/registry'
import { useAppMenu } from '@/composables/useAppMenu'
import { useSetupCheck } from '@/composables/useSetupCheck'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { dispatchAction } from '@/application/actions'
import { jsonResponse, stubFetch } from './backend.spec'
import type { CheckResult } from './sizes.spec'

const MODEL = 'app-menu-spec-model'
const KEYS: SupportAssetKey[] = [
  'dmd2_lora',
  'taesd_decoder',
  'nsfw_detector',
  'vlm',
  'clip_tokenizers',
  'asr',
]

function modelsInfo(opts: {
  dmd2?: SupportAssetInfo['status']
  detector?: SupportAssetInfo['status']
  drift?: boolean
}): ModelsInfo {
  const support = Object.fromEntries(
    KEYS.map((k) => [
      k,
      {
        status:
          k === 'dmd2_lora'
            ? (opts.dmd2 ?? 'ready')
            : k === 'nsfw_detector'
              ? (opts.detector ?? 'ready')
              : 'ready',
        size_bytes: 1,
        error: null,
      },
    ]),
  ) as Record<SupportAssetKey, SupportAssetInfo>
  return {
    models: [{ id: MODEL }],
    installed_catalog_ids: [],
    support_assets: support,
    disk_usage: { checkpoints_bytes: 0, support_bytes: 0, total_bytes: 0 },
    models_root: '',
    checkpoint_lru_cap: 1,
    size_contract: {
      alignment: opts.drift ? ALIGNMENT + 8 : ALIGNMENT,
      min_area_mp: MIN_AREA_MP,
      max_area_mp: MAX_AREA_MP,
    },
  } as unknown as ModelsInfo
}

function key(target: EventTarget, k: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
}

function pointerdown(target: Element): void {
  target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
}

export async function runAppMenuSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const check = (name: string, pass: boolean, actual: string, expected: string): void => {
    results.push({ name, pass, actual, expected })
  }
  const menu = useAppMenu()
  const setup = useSetupCheck()
  const prefs = useUiPrefs()

  const savedParams = prefs.lastGenerationParams.value
  const savedSeen = prefs.setupCheckSeen.value
  const savedSfw = prefs.sfwMode.value
  prefs.sfwMode.value = true
  prefs.lastGenerationParams.value = { ...savedParams, model: MODEL }
  prefs.setupCheckSeen.value = false

  let scenario: { health: boolean; models: ModelsInfo | null } = { health: true, models: null }
  const restore = stubFetch((url) => {
    if (url.endsWith('/health')) {
      return scenario.health ? jsonResponse(200, { status: 'ok' }) : jsonResponse(500, {})
    }
    if (url.endsWith('/models')) {
      return scenario.models ? jsonResponse(200, scenario.models) : jsonResponse(500, {})
    }
    return jsonResponse(200, {})
  })

  const trigger = (): HTMLElement | null => document.querySelector('.command-palette-root .trigger')
  const marker = (): string =>
    document.querySelector('.command-palette-root .marker')?.className ?? 'none'

  try {
    // The autosave notice shows until the menu was closed once.
    const notice = (): string => String(document.querySelector('.menu .first-run') !== null)
    check('the menu stays closed on page load', !menu.open.value, String(menu.open.value), 'false')
    menu.openMenu()
    await nextTick()
    check('the first opening shows the autosave notice', notice() === 'true', notice(), 'true')
    menu.closeMenu()
    menu.openMenu()
    await nextTick()
    check('later ones do not', notice() === 'false', notice(), 'false')
    menu.closeMenu()

    const severityFor = async (s: typeof scenario): Promise<string> => {
      scenario = s
      await setup.recheck()
      await nextTick()
      return setup.severity.value
    }

    const unreachable = await severityFor({ health: false, models: modelsInfo({}) })
    check('backend unreachable → error', unreachable === 'error', unreachable, 'error')
    check('error marker class', marker().includes('error'), marker(), 'marker error')

    const dmd2 = await severityFor({ health: true, models: modelsInfo({ dmd2: 'missing' }) })
    check('DMD2 missing → error', dmd2 === 'error', dmd2, 'error')

    const drift = await severityFor({ health: true, models: modelsInfo({ drift: true }) })
    check('size drift only → warn', drift === 'warn', drift, 'warn')
    check('warn marker class', marker().includes('warn'), marker(), 'marker warn')

    const ok = await severityFor({ health: true, models: modelsInfo({}) })
    check('all ok → ok', ok === 'ok', ok, 'ok')
    check('no marker when ok', marker() === 'none', marker(), 'none')

    // SFW mode: the detector blocks only while the mode is on.
    const detectorDownloading = await severityFor({
      health: true,
      models: modelsInfo({ detector: 'downloading' }),
    })
    check(
      'SFW on + detector downloading → error with a blocker',
      detectorDownloading === 'error' && setup.blockers.value.length === 1,
      `${detectorDownloading}/${setup.blockers.value.length}`,
      'error/1',
    )
    const off = await dispatchAction({ type: 'sfw-mode-set', enabled: false })
    const detectorMissingOff = await severityFor({
      health: true,
      models: modelsInfo({ detector: 'missing' }),
    })
    check(
      'sfw-mode-set off applies; a missing detector no longer blocks',
      off.status === 'applied' &&
        !prefs.sfwMode.value &&
        detectorMissingOff === 'ok' &&
        setup.blockers.value.length === 0,
      `${off.status}/${prefs.sfwMode.value}/${detectorMissingOff}`,
      'applied/false/ok',
    )
    const again = await dispatchAction({ type: 'sfw-mode-set', enabled: false })
    check(
      'sfw-mode-set with the current value is a no-op',
      again.status === 'no-op',
      again.status,
      'no-op',
    )

    // The menu's Safe mode switch drives the same action.
    scenario = { health: true, models: modelsInfo({}) }
    menu.openMenu()
    await nextTick()
    const sw = document.querySelector<HTMLElement>('.safe-row .safe-switch')
    sw?.click()
    await nextTick()
    check(
      'menu Safe mode switch turns the mode on',
      prefs.sfwMode.value && sw?.getAttribute('aria-checked') === 'true',
      `${prefs.sfwMode.value}/${sw?.getAttribute('aria-checked')}`,
      'true/true',
    )
    menu.closeMenu()
    await setup.recheck()

    // Reveal / Esc / outside click.
    menu.closeMenu()
    menu.backendExpanded.value = false
    setup.revealSetupCheck()
    await nextTick()
    check(
      'revealSetupCheck opens the menu expanded',
      menu.open.value && menu.backendExpanded.value,
      `${menu.open.value}/${menu.backendExpanded.value}`,
      'true/true',
    )
    const root = document.querySelector('.command-palette-root')
    check('menu rendered wide', !!root?.querySelector('.menu.wide'), 'checked', 'present')

    key(window, 'Escape')
    await nextTick()
    check('Esc closes the menu', !menu.open.value, String(menu.open.value), 'false')

    menu.openMenu()
    await nextTick()
    const inside = root?.querySelector('.menu')
    if (inside) pointerdown(inside)
    await nextTick()
    check(
      'pointerdown inside keeps the menu open',
      menu.open.value,
      String(menu.open.value),
      'true',
    )
    pointerdown(document.body)
    await nextTick()
    check('pointerdown outside closes the menu', !menu.open.value, String(menu.open.value), 'false')

    // Registry order: menu Esc pre-empts the session cancels.
    const ids = hotkeyBindings.map((b) => b.id)
    const menuIdx = ids.indexOf('app-menu-close')
    check(
      'app-menu-close precedes magic-mask-cancel and turn-3d-cancel',
      menuIdx >= 0 &&
        menuIdx < ids.indexOf('magic-mask-cancel') &&
        menuIdx < ids.indexOf('turn-3d-cancel'),
      ids.join(','),
      'app-menu-close first',
    )

    // Stacking: the menu layer sits above the chrome layer.
    menu.openMenu({ expandBackend: true })
    await nextTick()
    const menuEl = document.querySelector('.layer-menu .menu')
    const rect = menuEl?.getBoundingClientRect()
    if (menuEl && rect) {
      const hit = document.elementFromPoint(rect.left + 10, rect.top + 10)
      check('menu is topmost at its own corner', !!hit && menuEl.contains(hit), String(hit), 'menu')
    } else {
      check('menu is topmost at its own corner', false, 'menu not rendered', 'menu')
    }
    check('trigger exists', trigger() !== null, String(trigger()), 'button')
  } finally {
    restore()
    menu.closeMenu()
    menu.backendExpanded.value = false
    prefs.lastGenerationParams.value = savedParams
    prefs.setupCheckSeen.value = savedSeen
    prefs.sfwMode.value = savedSfw
    await setup.recheck().catch(() => undefined)
  }
  return results
}
