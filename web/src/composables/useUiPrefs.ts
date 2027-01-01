// composables/useUiPrefs.ts
//
// Persisted UI preferences per @doc docs/frontend/panels.md: written to
// localStorage via @vueuse/core's useLocalStorage so reloads preserve
// toolbox position, panel open/closed state, pinning, and last-used
// parameters.

import { useLocalStorage } from '@vueuse/core'
import type { GenerationParams, RedrawVariant, SpriteText } from '@/types/canvas'
import type { BrushPaintMode, BrushSettings } from '@/types/brush'
import type { TurnCutMode } from '@/canvas/turn-mesh'
import type { LiquifyMode } from '@/types/liquify'
import { DEFAULT_REMOVAL_SETTINGS } from '@/tools/removal'

/**
 * Generation Panel mode: text-to-image, or one of the three redraws.
 * Persisted with the form params.
 */
export type GenerationPanelMode = 'generate' | RedrawVariant

/** How the pointer selects a Replace area (@doc docs/frontend/replace-area.md#selecting-an-area). */
export type ReplaceAreaTool = 'brush' | 'object'

export interface ToolboxPosition {
  x: number
  y: number
}

const DEFAULT_BRUSH: BrushSettings = { sizeRatio: 0.1, hardness: 0.8, opacity: 1 }
const DEFAULT_BRUSH_MODE: BrushPaintMode = 'paint'
// Superseded brush-mode keys (content/alpha target + a separate erase flag),
// dropped on load: the brush mode is one four-valued preference now.
const STALE_BRUSH_MODE_KEYS = ['mlxdraw-last-sprite-mode', 'mlxdraw-last-brush-erase']
const DEFAULT_BRUSH_COLOR = '#ffffff'
const DEFAULT_GENERATION: GenerationParams = {
  prompt: '',
  seed: 0,
  seedMode: 'increment',
  // No built-in model id — the backend's installed models are the source of
  // truth; an empty default shows the Setup Check pick-model row (and old
  // persisted ids that are not installed block there too, no migration).
  model: '',
}
const DEFAULT_GENERATION_MODE: GenerationPanelMode = 'generate'

/** The style a new text box starts with: the last one the user chose. */
export type TextStyle = Pick<
  SpriteText,
  'fontId' | 'color' | 'bold' | 'italic' | 'align' | 'verticalAlign'
>
const DEFAULT_TEXT_STYLE: TextStyle = {
  fontId: 'inter',
  color: '#ffffff',
  bold: false,
  italic: false,
  align: 'center',
  verticalAlign: 'middle',
}

// Retain % equivalent of each index of the persisted legacy redraw
// `startAtStep` (a start into the fixed 8-step schedule) — the share of the
// source signal kept at that schedule entry.
const LEGACY_START_RETAIN_PERCENT = [7, 13, 25, 45, 70, 89, 97, 99]

// Settings that persisted params may still carry but the panel does not have.
const UNKNOWN_PARAM_KEYS: readonly string[] = [
  'controlnetStrengthPercent',
  'controlnetActivePercent',
  'layoutGuidePercent',
]

/**
 * Persisted params may carry the legacy `startAtStep`; it becomes the
 * equivalent Retain %. Returns null when nothing changes.
 */
function migrateGenerationParams(stored: GenerationParams): GenerationParams | null {
  // Unknown keys would make the actions refuse the params.
  if (UNKNOWN_PARAM_KEYS.some((key) => key in stored)) {
    const params = Object.fromEntries(
      Object.entries(stored).filter(([key]) => !UNKNOWN_PARAM_KEYS.includes(key)),
    ) as unknown as GenerationParams
    return migrateGenerationParams(params) ?? params
  }
  if (!('startAtStep' in stored)) return null
  const { startAtStep, ...rest } = stored as GenerationParams & { startAtStep?: unknown }
  if (typeof startAtStep !== 'number' || rest.retainPercent !== undefined) return rest
  const index = Math.min(
    LEGACY_START_RETAIN_PERCENT.length - 1,
    Math.max(0, Math.round(startAtStep)),
  )
  return { ...rest, retainPercent: LEGACY_START_RETAIN_PERCENT[index] }
}

const GENERATION_PANEL_MODES: readonly GenerationPanelMode[] = [
  'generate',
  'refine',
  'replace',
  'blend',
  'expand',
]

/**
 * The panel mode a stored value stands for: a known mode as is, the
 * former name of Refine (`redraw`) as Refine, anything else as the
 * default.
 */
export function readGenerationPanelMode(stored: unknown): GenerationPanelMode {
  if (stored === 'redraw') return 'refine'
  return GENERATION_PANEL_MODES.find((mode) => mode === stored) ?? DEFAULT_GENERATION_MODE
}

export function useUiPrefs() {
  const toolboxPosition = useLocalStorage<ToolboxPosition>('mlxdraw-toolbox-position-v3', {
    x: 24,
    y: 76,
  })
  const spritesPanelPinned = useLocalStorage<boolean>('mlxdraw-sprites-panel-pinned', false)
  const brushPanelPinned = useLocalStorage<boolean>('mlxdraw-brush-panel-pinned', true)
  const lastBrushSettings = useLocalStorage<BrushSettings>(
    'mlxdraw-last-brush-settings',
    DEFAULT_BRUSH,
  )
  const lastBrushMode = useLocalStorage<BrushPaintMode>('mlxdraw-brush-mode', DEFAULT_BRUSH_MODE)
  for (const key of STALE_BRUSH_MODE_KEYS) localStorage.removeItem(key)
  const lastBrushColor = useLocalStorage<string>('mlxdraw-last-brush-color', DEFAULT_BRUSH_COLOR)
  const lastGenerationParams = useLocalStorage<GenerationParams>(
    'mlxdraw-last-generation-params',
    DEFAULT_GENERATION,
  )
  const migrated = migrateGenerationParams(lastGenerationParams.value)
  if (migrated) lastGenerationParams.value = migrated
  const lastGenerationMode = useLocalStorage<GenerationPanelMode>(
    'mlxdraw-last-generation-mode',
    DEFAULT_GENERATION_MODE,
  )
  const knownMode = readGenerationPanelMode(lastGenerationMode.value)
  if (knownMode !== lastGenerationMode.value) lastGenerationMode.value = knownMode
  const replaceAreaTool = useLocalStorage<ReplaceAreaTool>('mlxdraw-replace-area-tool', 'brush')
  // SFW mode: screen generations with the NSFW detector (@doc docs/frontend/panels.md#safe-mode).
  // A UI preference — never saved in the project file. On by default.
  const sfwMode = useLocalStorage<boolean>('mlxdraw-sfw-mode', true)
  // Live preview while typing a Generate prompt (@doc docs/frontend/live-preview.md).
  const livePreview = useLocalStorage<boolean>('mlxdraw-live-preview', true)
  // 3D Turn: stretch (rubber sheet) or holes across depth jumps.
  const turnCutMode = useLocalStorage<TurnCutMode>('mlxdraw-turn-cut-mode', 'stretch')
  // Whether the burger menu's autosave notice was seen on this origin.
  const setupCheckSeen = useLocalStorage<boolean>('mlxdraw-setup-check-seen', false)
  // Whether the one-time offer to enable captions was shown
  // (@doc docs/frontend/models-dialog.md#features).
  const captionsOffered = useLocalStorage<boolean>('mlxdraw-captions-offered', false)
  // Projects folder: whether a download save already mentioned that a
  // folder can be connected (@doc docs/frontend/projects-folder.md#saving).
  const projectsFolderHintSeen = useLocalStorage<boolean>(
    'mlxdraw-projects-folder-hint-seen',
    false,
  )
  // Magic Mask Remove / Isolate: the grow step's last Grow and Fade, in %
  // of the object's longer side.
  const magicMaskRemovalGrow = useLocalStorage<number>(
    'mlxdraw-magic-mask-removal-grow',
    DEFAULT_REMOVAL_SETTINGS.grow,
  )
  const magicMaskRemovalFade = useLocalStorage<number>(
    'mlxdraw-magic-mask-removal-fade',
    DEFAULT_REMOVAL_SETTINGS.fade,
  )
  // Liquify brush: mode, size (share of the target's shorter side) and force.
  const liquifyMode = useLocalStorage<LiquifyMode>('mlxdraw-liquify-mode', 'warp')
  const liquifySizeRatio = useLocalStorage<number>('mlxdraw-liquify-size-ratio', 0.25)
  const liquifyForce = useLocalStorage<number>('mlxdraw-liquify-force', 0.5)
  // Text boxes: the style the next new box starts with (@doc docs/frontend/text-boxes.md#creating-a-text-box).
  const lastTextStyle = useLocalStorage<TextStyle>('mlxdraw-last-text-style', DEFAULT_TEXT_STYLE, {
    mergeDefaults: true,
  })

  return {
    toolboxPosition,
    spritesPanelPinned,
    brushPanelPinned,
    lastBrushSettings,
    lastBrushMode,
    lastBrushColor,
    lastGenerationParams,
    lastGenerationMode,
    replaceAreaTool,
    sfwMode,
    livePreview,
    turnCutMode,
    setupCheckSeen,
    captionsOffered,
    projectsFolderHintSeen,
    magicMaskRemovalGrow,
    magicMaskRemovalFade,
    liquifyMode,
    liquifySizeRatio,
    liquifyForce,
    lastTextStyle,
  }
}
