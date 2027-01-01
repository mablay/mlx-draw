<!--
  GenerationPanel.vue — tool-driven panel, anchored bottom-center
  (screen-space; see @doc docs/frontend/panels.md). Visible exactly while the
  Generate tool is active and hidden when the user switches tool. With
  nothing selected it shows only a highlighted line asking for a sprite;
  with a selection it shows the form — a multi-selection only submits in
  Refine (selection-bbox redraw over the selection's combined bounds),
  while text-to-image, Replace, Blend and Expand need exactly one target. One band tall, with nothing
  behind a disclosure: the prompt textarea in the middle (auto-grow, 3–6
  rows, stretching with the band) at a fixed width, so the panel grows
  sideways rather than taller. On the left the model picker with a
  Models… jump spans the top, and below it sit the segmented mode switch
  (Generate / Refine / Replace / Blend / Expand — the only place the mode is
  named),
  the settings in two columns: the Effort slider (every mode)
  with Refine's Auto-color, or Generate's Live preview switch
  (@doc docs/frontend/live-preview.md), to its left; Refine's Hold layout switch and Retain, or Layout guide while it is on; and under
  a line what bounds the change: Padding and, for a single selection, the
  change mask's Grow and Fade sliders, the Protect interior toggle
  (revealing Edge), and the Extend to fit band toggle when the band is clipped at the rect (a session for the next
  redraw, composables/useRedrawExtension; the sprite itself never changes;
  @doc docs/frontend/redraw-change-mask.md). Which fields a mode shows is
  decided in application/generationModes; hidden fields keep their space.
  On the right the seed
  mode/seed pair, the describe / mic tools with the accent submit button,
  and the token-count line are stacked. The selected sprite is identified by its
  selection box on the canvas and its Sprites Panel row, not restated in
  the panel. The setup-check blocker line sits below the band and gates
  submit. The form
  binds to useUiPrefs.lastGenerationParams so the last values persist;
  the currently selected sprite's provenance pre-populates the form (and
  the mode) on selection change so the user can iterate. Generate is
  text-to-image; Refine is a flattened-clip repaint of the selected sprite
  (@doc docs/frontend/redraw-modes.md#hold-layout); Replace draws an area the user
  selects on the canvas anew with the scene as context, Blend only the edge
  band of the sprite's mask, both with a fixed recipe; Expand makes the sprite larger: the
  sprite's session frame is drawn anew past the picture's edges, with the
  same fixed recipe.
  Submit dispatches the job-generate / job-redraw actions (the MLX backend
  through the generation effect runtime). Replace shows the area's controls
  in the band's place and two buttons instead of one: Patch fills the area
  without a prompt, Replace draws what the prompt describes
  (@doc docs/frontend/replace-area.md#patch-and-replace). The
  describe button flattens the selected
  sprite and asks the VLM to replace
  the prompt field with a description of it — it is offered whenever the
  panel is up, regardless of the generation mode. In Expand it asks two
  closed questions instead (medium and light, vlm/expandDescribe) and
  starts the prompt with what matched. Expand shows its frame readout
  (size, sides added, the new area's detail) with Reset frame in the
  band's place, and its zero-frame guidance and soft warnings in the hint
  line.
-->
<template>
  <aside
    v-if="visible"
    class="generation-panel"
    :class="{ 'session-panel-waiting': awaitingSprite }"
    @keydown="onPanelKeydown"
    @pointerenter="replacePreview.setHover('panel')"
    @pointerleave="replacePreview.setHover(null)"
  >
    <p v-if="awaitingSprite" class="hint-line">
      Click a sprite to generate from or refine it, or drag a rect to start with a new empty sprite
    </p>
    <!-- Direct band: the prompt textarea with everything else at its
         sides — model picker over the mode switch and the mode's settings
         on the left, seed pair,
         tools, submit, and token count on the right. The mode switch is the only place the mode
         is named; the
         submit button neither restates it nor labels the mode tabs. The
         selected sprite is not restated here: its selection box on the
         canvas and its Sprites Panel row already identify it. -->
    <div v-else class="direct">
      <div class="side left">
        <div class="model-row">
          <select
            v-if="modelOptions.length > 0"
            class="model"
            aria-label="Model"
            :value="prefs.lastGenerationParams.value.model"
            @change="onModel($event)"
          >
            <option v-for="option in modelOptions" :key="option.value" :value="option.value">
              {{ option.label }}
            </option>
          </select>
          <!-- Local-only picker: with nothing installed there is nothing to
               select — installing happens in the Models dialog. -->
          <button v-else class="no-models" @click="modelsDialog.openModels()">
            No models — open Models
          </button>
          <button class="open-models" title="Open Models dialog" @click="modelsDialog.openModels()">
            Models…
          </button>
        </div>
        <div class="controls">
          <div class="mode" role="group" aria-label="Generation mode">
            <button
              v-for="cell in MODE_CELLS"
              :key="cell.mode"
              :class="{ active: mode === cell.mode }"
              :aria-pressed="mode === cell.mode"
              :disabled="cell.mode === 'blend' && blendCellDisabled"
              :title="cell.mode === 'blend' && blendCellDisabled ? blendCellReason : undefined"
              @click="setMode(cell.mode)"
            >
              <AppIcon :name="cell.icon" :size="14" />
              {{ cell.label }}
            </button>
          </div>
          <!-- Two columns that every row shares. The first row belongs to all
               modes; below it, Refine's settings, Replace's area controls and
               Expand's readout take turns in one place that keeps its size,
               so switching modes never resizes the panel. -->
          <div class="settings">
            <div class="settings-row">
              <label
                v-if="fields.livePreview"
                class="band-toggle"
                :class="{ problem: livePreview.problem.value !== null }"
                :title="
                  livePreview.problem.value ??
                  'Show a rough picture on the canvas while you type; it does not change the result'
                "
              >
                <input
                  v-model="prefs.livePreview.value"
                  type="checkbox"
                  aria-label="Live preview"
                />
                Live preview
              </label>
              <label
                v-else
                class="band-toggle"
                :class="{ hidden: !fields.autoColor }"
                :inert="!fields.autoColor"
                title="Restore the source's light and colour after the redraw; turn off if the result looks tinted"
              >
                <input
                  type="checkbox"
                  aria-label="Auto-color"
                  :checked="prefs.lastGenerationParams.value.autoColor ?? false"
                  @change="onAutoColor($event)"
                />
                Auto-color
              </label>
              <label
                class="band-slider"
                title="Denoise steps — more steps, more detail, longer render"
              >
                <span>Effort</span>
                <input
                  type="range"
                  :min="MIN_EFFORT"
                  :max="MAX_EFFORT"
                  step="1"
                  aria-label="Effort (steps)"
                  :value="effortValue"
                  @input="onEffort($event)"
                />
                <b>{{ effortValue }}</b>
              </label>
            </div>
            <div class="slot">
              <!-- Refine: how the picture is redrawn, then, under the line,
                 where it may change. Pointing at the block tints the mask on
                 the canvas; so does changing a value, for a moment. The mask's
                 band needs a single sprite. -->
              <div
                class="refine"
                :class="{ hidden: !fields.retain }"
                :inert="!fields.retain"
                @pointerenter="maskPreview.setHovering(true)"
                @pointerleave="maskPreview.setHovering(false)"
              >
                <label
                  class="band-toggle"
                  :title="`Keep shapes, pose and expression in place while the details are drawn anew. Uses a ControlNet at 50 % strength and always starts at Retain ${HOLD_LAYOUT_START_RETAIN_PERCENT} %; slower and needs more memory. Turn off to repair a broken layout.`"
                >
                  <input
                    type="checkbox"
                    aria-label="Hold layout"
                    :checked="holdLayout"
                    @change="onHoldLayout($event)"
                  />
                  Hold layout
                </label>
                <!-- One slider per path: Retain, or the Layout guide while the
                   layout is held. Each keeps its own name and value. -->
                <label
                  v-if="refine.guideSteps === undefined"
                  key="retain"
                  class="band-slider"
                  title="How much of the source is still visible when the redraw starts. Lower = more freedom and new detail."
                >
                  <span>Retain</span>
                  <input
                    type="range"
                    :min="MIN_RETAIN_PERCENT"
                    :max="MAX_RETAIN_PERCENT"
                    step="1"
                    aria-label="Retain %"
                    :value="retainValue"
                    @input="onRetain($event)"
                  />
                  <b>{{ retainValue }} %</b>
                </label>
                <label
                  v-else
                  key="layout-guide"
                  class="band-slider"
                  title="Shows the model your source as a guide during the first steps, so shapes and poses stay in place. More steps = closer to the source; the steps after it are free to change details."
                >
                  <span>Layout guide</span>
                  <!-- The maximum comes before the value: the browser clamps
                     a value to the bounds it has at that moment. -->
                  <input
                    type="range"
                    min="1"
                    :max="refine.effort"
                    step="1"
                    aria-label="Layout guide (steps)"
                    :value="refine.guideSteps"
                    @input="onLayoutGuide($event)"
                  />
                  <b>{{ refine.guideSteps }} / {{ refine.effort }}</b>
                </label>
                <hr />
                <label
                  class="band-slider"
                  title="Keeps the picture's outer edge: the change fades in from there, in % of the shorter side"
                >
                  <span>Padding</span>
                  <input
                    type="range"
                    min="0"
                    max="20"
                    step="1"
                    aria-label="Padding %"
                    :value="paddingValue"
                    @input="onPadding($event)"
                  />
                  <b>{{ paddingValue }} %</b>
                </label>
                <button
                  v-if="showBand && maskPreview.extendOffered.value"
                  class="extend"
                  :class="{ active: maskPreview.extended.value }"
                  :aria-pressed="maskPreview.extended.value"
                  :title="
                    maskPreview.extended.value
                      ? 'The next redraw covers the rect grown so the band fits; the sprite itself stays as it is. Click to undo'
                      : 'The band is cut off at the sprite\'s rect: let the next redraw cover a larger rect so it fits, without changing the sprite'
                  "
                  @click="onExtend"
                >
                  Extend to fit band
                </button>
                <span v-else></span>
                <label
                  class="band-slider"
                  :class="{ hidden: !showBand }"
                  :inert="!showBand"
                  title="Full-strength strip outside the object's edge, in % of its longer side"
                >
                  <span>Grow</span>
                  <input
                    type="range"
                    min="0"
                    :max="REDRAW_BAND_MAX_PERCENT"
                    step="0.5"
                    aria-label="Grow %"
                    :value="band.grow"
                    @input="onBandWidth('grow', $event)"
                  />
                  <b>{{ band.grow }} %</b>
                </label>
                <label
                  class="band-slider"
                  :class="{ hidden: !showBand }"
                  :inert="!showBand"
                  title="Fade from full change to none, starting where grow ends, in % of the object's longer side"
                >
                  <span>Fade</span>
                  <input
                    type="range"
                    min="0"
                    :max="REDRAW_BAND_MAX_PERCENT"
                    step="0.5"
                    aria-label="Fade %"
                    :value="band.fade"
                    @input="onBandWidth('fade', $event)"
                  />
                  <b>{{ band.fade }} %</b>
                </label>
                <label
                  class="band-toggle"
                  :class="{ hidden: !showBand }"
                  :inert="!showBand"
                  title="Keep the object's interior: only its edge band may change"
                >
                  <input
                    type="checkbox"
                    aria-label="Protect interior"
                    :checked="band.protect"
                    @change="onProtect($event)"
                  />
                  Protect interior
                </label>
                <label
                  class="band-slider"
                  :class="{ hidden: !showBand || !band.protect }"
                  :inert="!showBand || !band.protect"
                  title="How far the change reaches into the object from its edge, in % of its longer side"
                >
                  <span>Edge</span>
                  <input
                    type="range"
                    min="0"
                    :max="REDRAW_BAND_MAX_PERCENT"
                    step="0.5"
                    aria-label="Edge %"
                    :value="band.edge"
                    @input="onBandWidth('edge', $event)"
                  />
                  <b>{{ band.edge }} %</b>
                </label>
              </div>
              <!-- Expand's frame readout in the band's place: the frame size,
               the length added per side and the new area's detail, with
               Reset frame setting the frame back to zero. -->
              <div
                class="expand-readout"
                :class="{ hidden: !showExpandReadout }"
                :inert="!showExpandReadout"
              >
                <span v-for="line in expandReadout" :key="line">{{ line }}</span>
                <button
                  class="reset-frame"
                  title="Set the frame back to the sprite's rect"
                  :disabled="expandFrame.frame.value === null"
                  @click="expandFrame.reset()"
                >
                  Reset frame
                </button>
              </div>
              <!-- Replace's area controls in the band's place. -->
              <div class="area" :class="{ hidden: !showArea }" :inert="!showArea">
                <div class="segments" role="group" aria-label="Select the area with">
                  <button
                    v-for="cell in AREA_TOOLS"
                    :key="cell.tool"
                    :class="{ active: prefs.replaceAreaTool.value === cell.tool }"
                    :aria-pressed="prefs.replaceAreaTool.value === cell.tool"
                    :title="cell.title()"
                    @click="prefs.replaceAreaTool.value = cell.tool"
                  >
                    <AppIcon :name="cell.icon" :size="14" />
                    {{ cell.label }}
                  </button>
                </div>
                <div
                  v-if="prefs.replaceAreaTool.value === 'brush'"
                  class="segments"
                  role="group"
                  aria-label="Brush direction"
                >
                  <button
                    v-for="cell in AREA_DIRECTIONS"
                    :key="cell.label"
                    :class="{ active: replaceArea.erasing.value === cell.erasing }"
                    :aria-pressed="replaceArea.erasing.value === cell.erasing"
                    :title="areaFlipTitle"
                    @click="replaceArea.erasing.value = cell.erasing"
                  >
                    {{ cell.label }}
                  </button>
                </div>
                <span v-else class="area-note">Click adds, alt-click takes out</span>
                <div class="area-edits">
                  <button title="Select nothing" @click="editArea('clear')">Clear</button>
                  <button title="Select everything else" @click="editArea('invert')">Invert</button>
                </div>
                <button
                  title="Select what the sprite's mask shows: a cut-out's shape, a picture's whole rect"
                  @click="editArea('sprite-shape')"
                >
                  Use sprite shape
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <textarea
        ref="textareaEl"
        rows="3"
        aria-label="Prompt"
        :value="prefs.lastGenerationParams.value.prompt"
        @input="onPrompt($event)"
        @keydown="onPromptKeydown"
        :placeholder="promptPlaceholder"
      />

      <div class="side right">
        <div class="pair-row">
          <select
            aria-label="Seed mode"
            :value="prefs.lastGenerationParams.value.seedMode"
            @change="onSeedMode($event)"
          >
            <option value="fixed">fixed</option>
            <option value="increment">increment</option>
            <option value="random">random</option>
          </select>
          <input
            type="number"
            aria-label="Seed"
            :value="prefs.lastGenerationParams.value.seed"
            :disabled="prefs.lastGenerationParams.value.seedMode === 'random'"
            @input="onSeed($event)"
          />
        </div>
        <div class="tools-row">
          <div class="prompt-tools">
            <button
              class="describe"
              :disabled="describeDisabled"
              :title="describeHint"
              @click="onDescribe"
            >
              <AppIcon v-if="describing" name="state.busy" :size="16" spin />
              <AppIcon v-else name="action.describe" :size="16" />
            </button>
            <button
              class="mic"
              :class="{ recording: recorderState === 'recording' }"
              :disabled="micDisabled"
              :title="micHint"
              @click="onMic"
            >
              <span v-if="recorderState === 'recording'" class="rec-dot"></span>
              <AppIcon v-else name="action.voice" :size="16" />
            </button>
            <!-- SFW mode indicator: an icon only (filled while on, muted
               while off); the switch lives in the burger menu. -->
            <span
              class="sfw-icon"
              :class="{ on: prefs.sfwMode.value }"
              role="img"
              :aria-label="sfwTooltip"
              :title="sfwTooltip"
            >
              <AppIcon name="state.safe-mode" :size="16" />
            </span>
          </div>
        </div>
        <!-- Each button has its own reason to be off, as its tooltip. The
             wrapper takes the pointer, which a disabled button does not
             report. -->
        <div v-if="mode === 'replace' && !jobsActive" class="submit-pair">
          <span
            @pointerenter="replacePreview.setHover('patch')"
            @pointerleave="replacePreview.setHover('panel')"
          >
            <button
              class="patch"
              :disabled="patchReason !== null || patching"
              :title="patchReason ?? patchTitle"
              @click="onPatch"
            >
              {{ patching ? 'Patching…' : 'Patch' }}
            </button>
          </span>
          <button
            class="submit"
            :disabled="submitDisabled"
            :title="replaceReason?.message ?? 'Draw what the prompt describes over the area'"
            @click="() => onSubmit()"
          >
            Replace
          </button>
        </div>
        <button v-else class="submit" :disabled="submitDisabled" @click="() => onSubmit()">
          {{ submitLabel }}
        </button>

        <!-- Informational token-count line: a live char-based estimate until
             the textarea matches the last completed job's prompt, then the
             exact per-encoder counts from that job's done meta. >77 tokens
             is a warning only — the backend chunks long prompts. -->
        <div v-if="tokenLine !== null" class="token-count" :class="{ amber: tokenOver77 }">
          {{ tokenLine }}
        </div>
      </div>
    </div>

    <!-- Replace / Blend / Expand: why this mode cannot run now (the same reason a
         dispatched action is refused with), else Replace's guidance about its
         area, which does not block. A frame that adds nothing yet shows
         Expand's guidance in the hint line instead of its reason. -->
    <div v-if="replaceBlocker !== null && setupReady && !jobsActive" class="blockers">
      <span>{{ replaceBlocker }}</span>
      <button v-if="replaceNotEnabled" class="open-setup" @click="requireFeature('replace')">
        {{ replaceReason?.code === 'asset-downloading' ? 'Progress' : 'Enable…' }}
      </button>
    </div>
    <!-- The line keeps its place while an area is edited, so the panel does
         not move under the pointer when the first stroke lands. -->
    <div v-else-if="showArea && !jobsActive" class="hint" :class="{ hidden: areaHint === null }">
      <span>{{ areaHint ?? '\u00a0' }}</span>
    </div>
    <!-- Expand: the zero-frame guidance, else the frame's soft warnings
         (never blocking). -->
    <div v-else-if="expandHints.length > 0 && setupReady && !jobsActive" class="hint">
      <span v-for="line in expandHints" :key="line">{{ line }}</span>
    </div>

    <div v-if="maskEmpty && setupReady && !jobsActive" class="blockers">
      <span
        >Change mask is empty: nothing may change. Add grow or fade, turn Protect interior off, or
        lower the padding.</span
      >
    </div>

    <!-- Setup Check gating: a reason line instead of a bare disabled
         button, with a jump into the panel. Always visible — it gates
         submit. -->
    <div v-if="!awaitingSprite && !setupReady && !jobsActive" class="blockers">
      <span>{{ setupBlocker }}</span>
      <button class="open-setup" @click="setupCheck.revealSetupCheck()">Setup Check</button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import {
  useUiPrefs,
  type GenerationPanelMode,
  type ReplaceAreaTool,
} from '@/composables/useUiPrefs'
import {
  REDRAW_VARIANT_LABEL,
  busyLabelForJob,
  generationPanelFields,
  HOLD_LAYOUT_START_RETAIN_PERCENT,
  needsControlnet,
  panelModeForProvenance,
  redrawVariantForMode,
  resolveRefine,
  restoredRetain,
} from '@/application/generationModes'
import type { IconName } from '@/components/icons/iconRegistry'
import { useJobsStore } from '@/composables/useJobsStore'
import { dispatchAction } from '@/application/actions'
import {
  disablesBlendCell,
  expandUnavailableReason,
  replaceUnavailableReason,
} from '@/application/replaceAvailability'
import { featureStatus, requireFeature } from '@/composables/useFeatures'
import { useToastStore } from '@/composables/useToastStore'
import { useAreaPatch } from '@/composables/useAreaPatch'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { useReplacePreview } from '@/composables/useReplacePreview'
import { useLivePreview } from '@/composables/useLivePreview'
import { useExpandPreview } from '@/composables/useExpandPreview'
import { extractFlattenedClip } from '@/canvas/render'
import { expandReadoutLines } from '@/canvas/expandHandles'
import { EXPAND_ZERO_FRAME_HINT, expandWarningMessage } from '@/canvas/expandPlan'
import {
  DEFAULT_PADDING_PERCENT,
  DEFAULT_RETAIN_PERCENT,
  REDRAW_BAND_MAX_PERCENT,
  type RedrawBand,
} from '@/types/canvas'
import { useChangeMaskPreview } from '@/composables/useChangeMaskPreview'
import { useRedrawExtension } from '@/composables/useRedrawExtension'
import { useExpandFrame } from '@/composables/useExpandFrame'
import {
  MAX_EFFORT,
  resolveEffort,
  MAX_RETAIN_PERCENT,
  MIN_EFFORT,
  MIN_RETAIN_PERCENT,
} from '@/backend/quality'
import { useCheckpoints, type CheckpointOption } from '@/composables/useCheckpoints'
import { useModelsDialog } from '@/composables/useModelsDialog'
import { useDescribe } from '@/composables/useDescribe'
import { isEditableTarget } from '@/composables/useHotkeyDispatch'
import { useVoiceRecorder } from '@/composables/useVoiceRecorder'
import { useSetupCheck } from '@/composables/useSetupCheck'
import { matchesHotkey } from '@/hotkeys/config'
import { hotkeyLabel } from '@/hotkeys/format'
import type { HotkeyId } from '@/types/hotkey'
import { cancelRunningWork } from '@/hotkeys/registry'

const doc = useDocumentReader()
const session = useSessionState()
const prefs = useUiPrefs()
const jobs = useJobsStore()
const toast = useToastStore()

// The panel belongs to the Generate tool: visible while it is active, and
// with nothing selected it only asks for a sprite (highlighted like the other
// tools' waiting panels).
const visible = computed(() => session.activeTool.value === 'generate')
const awaitingSprite = computed(() => session.selectedSpriteIds.value.size === 0)

const sfwTooltip = computed(() =>
  prefs.sfwMode.value
    ? 'SFW mode is on: generations that appear potentially NSFW are prevented at a best effort.'
    : 'SFW mode is off: You can turn it on in the menu under Safe mode.',
)
const jobsActive = computed(() => jobs.activeJob.value != null)

// A job without a prompt is valid and runs, but may be an oversight: the
// prompt field flashes once as the job starts.
watch(
  () => jobs.activeJob.value?.id,
  () => {
    if (jobs.activeJob.value?.params.prompt.trim() !== '') return
    textareaEl.value?.animate([{ borderColor: '#ffb44f', boxShadow: '0 0 0 1px #ffb44f' }, {}], {
      duration: 1200,
      easing: 'ease-out',
    })
  },
)
const mode = computed(() => prefs.lastGenerationMode.value)
const fields = computed(() => generationPanelFields(mode.value))

/** The mode switch's cells, top to bottom. */
const MODE_CELLS: readonly { mode: GenerationPanelMode; icon: IconName; label: string }[] = [
  { mode: 'generate', icon: 'mode.generate', label: 'Generate' },
  { mode: 'refine', icon: 'mode.refine', label: REDRAW_VARIANT_LABEL.refine },
  { mode: 'replace', icon: 'mode.replace', label: REDRAW_VARIANT_LABEL.replace },
  { mode: 'blend', icon: 'mode.blend', label: REDRAW_VARIANT_LABEL.blend },
  { mode: 'expand', icon: 'mode.expand', label: REDRAW_VARIANT_LABEL.expand },
]

// Change-mask band (single-sprite redraw): the preview is computed at a
// reduced size from the same builder the submission uses.
// @doc docs/frontend/redraw-change-mask.md
const maskPreview = useChangeMaskPreview()
const redrawExtension = useRedrawExtension()
const expandFrame = useExpandFrame()
const expandPreview = useExpandPreview()
const replaceArea = useReplaceArea()
const replacePreview = useReplacePreview()
const areaPatch = useAreaPatch()
const livePreview = useLivePreview()
livePreview.followForm(prefs)
// The target exists only in Refine, so the band shows only there.
const showBand = computed(() => maskPreview.target.value !== null)
const band = maskPreview.band
const maskEmpty = computed(() => maskPreview.strongest.value === 0)

// Replace and Blend availability: one rule shared with the job-redraw
// action (application/replaceAvailability). The Blend cell itself is
// disabled when the selected sprite cannot be blended at all; every other
// reason shows in the blocker line while Replace or Blend is selected.
// Expand's reasons, for the session frame, show there too.
const controlnetStatus = computed(() => checkpoints.modelsInfo.value?.support_assets.controlnet)
const selectedIds = computed(() => Array.from(session.selectedSpriteIds.value))
// What Patch and Replace work on for the selected sprite; null without an area.
const areaTarget = computed(() =>
  selectedIds.value.length === 1 ? replaceArea.targetFor(selectedIds.value[0]!) : null,
)
const replaceReason = computed(() => {
  const m = mode.value
  if (!visible.value || selectedIds.value.length === 0) return null
  if (m === 'expand') {
    return expandUnavailableReason(
      selectedIds.value,
      doc.document.value,
      controlnetStatus.value,
      expandFrame.extensionFor(selectedIds.value[0]!),
      expandPreview.reducedHole,
    )
  }
  if (m !== 'replace' && m !== 'blend') return null
  return replaceUnavailableReason(
    m,
    selectedIds.value,
    doc.document.value,
    controlnetStatus.value,
    m === 'replace' ? areaTarget.value : undefined,
  )
})
// A frame that adds no area, or no area selected yet, is the starting
// point, not a fault: its guidance shows in the hint line instead (submit stays disabled).
const replaceBlocker = computed(() => {
  const reason = replaceReason.value
  if (reason === null || reason.code === 'no-extension' || reason.code === 'no-area') return null
  return reason.message
})
const blendCellReason = computed(() => {
  if (!visible.value || selectedIds.value.length !== 1) return undefined
  const reason = replaceUnavailableReason(
    'blend',
    selectedIds.value,
    doc.document.value,
    controlnetStatus.value,
  )
  return disablesBlendCell(reason) ? reason!.message : undefined
})
const blendCellDisabled = computed(() => blendCellReason.value !== undefined)

// Replace's area: its controls, Patch, and the hint line about it.
const AREA_TOOLS: readonly {
  tool: ReplaceAreaTool
  icon: IconName
  label: string
  title: () => string
}[] = [
  {
    tool: 'brush',
    icon: 'tool.brush',
    label: 'Brush',
    title: () => withKey('Draw the area on the sprite', 'replace-area-brush'),
  },
  {
    tool: 'object',
    icon: 'tool.magic-mask',
    label: 'Object',
    title: () => withKey('Click objects to select them', 'replace-area-object'),
  },
]
const AREA_DIRECTIONS = [
  { erasing: false, label: 'Add' },
  { erasing: true, label: 'Erase' },
] as const
function withKey(text: string, id: HotkeyId): string {
  const key = hotkeyLabel(id)
  return key ? `${text} (${key})` : text
}
const areaFlipTitle = computed(() =>
  withKey('Whether the brush adds area or takes it away', 'replace-area-flip'),
)
const showArea = computed(() => replaceArea.editing.value !== null)
function editArea(op: 'clear' | 'invert' | 'sprite-shape'): void {
  const sprite = replaceArea.editing.value
  if (sprite) void dispatchAction({ type: 'replace-area-edit', spriteId: sprite.id, edit: { op } })
}

const patching = areaPatch.busy
const patchReason = computed(() =>
  jobs.generationBusy.value
    ? 'A generation is running'
    : areaPatch.unavailableReason(selectedIds.value),
)
const patchTitle = computed(() =>
  withKey(
    'Continue the surrounding picture over the area, without the prompt',
    'replace-area-patch',
  ),
)
function onPatch(): void {
  const [spriteId] = selectedIds.value
  if (spriteId) void dispatchAction({ type: 'replace-area-patch', spriteId })
}

const areaHint = computed<string | null>(() => {
  const sprite = replaceArea.editing.value
  if (!sprite) return null
  const target = areaTarget.value
  if (!target) return 'Paint an area or pick an object on the sprite, then Patch or Replace it.'
  if (target.rerunOf === null) return null
  const again = 'Same area as before. Paint to select a new one.'
  const made = sprite.provenance
  const { seedMode, seed, prompt, model } = prefs.lastGenerationParams.value
  const samePicture =
    target.rerunOf === 'replace' &&
    seedMode === 'fixed' &&
    made?.mode === 'redraw' &&
    made.seed === seed &&
    made.prompt === prompt &&
    made.model === model
  return samePicture
    ? `${again} With the seed fixed and the same prompt, Replace gives the same picture.`
    : again
})
// Without its model, submit stays clickable and opens the feature dialog.
const replaceNotEnabled = computed(
  () =>
    replaceReason.value?.code === 'asset-unavailable' ||
    replaceReason.value?.code === 'asset-downloading',
)
const submitDisabled = computed(
  () =>
    jobsActive.value ||
    patching.value ||
    !setupReady.value ||
    maskEmpty.value ||
    (replaceReason.value !== null && !replaceNotEnabled.value),
)

// Expand's readout and hint line, from the session frame's render plan
// (application state shared with the canvas frame and its tint).
const showExpandReadout = computed(
  () => mode.value === 'expand' && expandPreview.sprite.value !== null,
)
const expandReadout = computed<string[]>(() => {
  const sprite = expandPreview.sprite.value
  const planned = expandPreview.planned.value
  if (!sprite || !planned) return []
  if (planned.ok) return expandReadoutLines(planned.plan.readout)
  const e = expandFrame.extensionFor(sprite.id)
  return [
    `${sprite.content.width + e.left + e.right} × ${sprite.content.height + e.top + e.bottom}`,
  ]
})
const expandHints = computed<string[]>(() => {
  if (!visible.value || mode.value !== 'expand') return []
  const reason = replaceReason.value
  if (reason?.code === 'no-extension') return [EXPAND_ZERO_FRAME_HINT]
  const planned = expandPreview.planned.value
  if (reason !== null || !planned?.ok) return []
  return planned.plan.warnings.map(expandWarningMessage)
})
const promptPlaceholder = computed(() =>
  mode.value === 'expand' ? 'describe what fills the new area…' : 'describe what to generate…',
)

// Prompt textarea auto-grow: stretches with the band (the side columns set
// its height) and grows from 3 to 6 rows only when the content needs more,
// then scrolls. Re-applied whenever the prompt changes programmatically
// too (describe, mic, provenance pre-fill).
const textareaEl = ref<HTMLTextAreaElement | null>(null)
// Automation finds the prompt textarea by this dataset hook. Set imperatively — Vue 3.5's
// element typings predate a data-* index signature, so the template
// attribute fails vue-tsc.
watch(textareaEl, (el) => el?.setAttribute('data-generation-prompt', 'true'), { immediate: true })
function resizeTextarea(): void {
  const el = textareaEl.value
  if (el === null) return
  el.style.height = ''
  const cs = getComputedStyle(el)
  const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) || 16
  const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
  const max = 6 * lineHeight + padY
  const content = el.scrollHeight
  if (content > el.clientHeight) el.style.height = `${Math.min(max, content)}px`
}
watch(
  () => prefs.lastGenerationParams.value.prompt,
  () => nextTick(resizeTextarea),
)
watch(visible, (v) => v && nextTick(resizeTextarea))
// A panel that disappears under the pointer reports no leave.
watch(visible, (v) => v || replacePreview.setHover(null))
onMounted(resizeTextarea)

// Setup Check gating: submit stays disabled with a readable reason until
// every blocking requirement passes.
const setupCheck = useSetupCheck()
const setupReady = computed(() => setupCheck.blockers.value.length === 0)
const setupBlocker = computed(() => setupCheck.blockers.value[0] ?? '')

// VLM describe: disabled while a request is in flight and while any job is
// active. Without its model a click opens the feature dialog.
const { describing, describe } = useDescribe()
const captionsStatus = computed(() => featureStatus('captions'))
const describeDisabled = computed(
  () => describing.value || jobsActive.value || captionsStatus.value === 'unknown',
)
const describeHint = computed(() => {
  if (captionsStatus.value === 'unknown') return 'Describe needs the backend'
  if (captionsStatus.value === 'downloading') return 'Describe is downloading…'
  if (captionsStatus.value !== 'ready') return 'Describe is not enabled yet: click to enable it'
  if (describing.value) {
    const key = hotkeyLabel('cancel-work')
    return key ? `Describing… (${key} cancels)` : 'Describing…'
  }
  if (mode.value === 'expand') return "Start the prompt with the sprite's medium and light (VLM)"
  return 'Describe flattened sprite with VLM'
})

// Voice prompt: mic button next to the describe button records a prompt utterance and
// replaces the prompt field with the backend's transcription (same
// replace-not-append behavior as describe). Disabled while a transcription
// is in flight and while any job is active. Without its model a click opens
// the feature dialog.
const recorder = useVoiceRecorder({
  onAutoStop: ({ text, error }) => {
    // The 60 s cap ends a recording without a click, so its result arrives
    // here instead of through onMic's awaited promise.
    if (error !== undefined) toast.push('Transcription failed', 'error')
    else applyTranscript(text)
  },
})
const recorderState = recorder.state
const voiceStatus = computed(() => featureStatus('voice'))
const micDisabled = computed(
  () =>
    recorderState.value === 'transcribing' || jobsActive.value || voiceStatus.value === 'unknown',
)
const micHint = computed(() => {
  if (recorderState.value === 'recording') return 'Stop recording and transcribe (Esc cancels)'
  if (recorderState.value === 'transcribing') return 'Transcribing…'
  if (voiceStatus.value === 'unknown') return 'Voice prompts need the backend'
  if (voiceStatus.value === 'downloading') return 'Voice prompt is downloading…'
  if (voiceStatus.value !== 'ready') return 'Voice prompt is not enabled yet: click to enable it'
  return 'Record a voice prompt (click to stop, Esc to cancel)'
})

function applyTranscript(text: string | null): void {
  if (text === null) {
    toast.push('No speech detected', 'info')
    return
  }
  // Writes shared lastGenerationParams even if selection changed
  // mid-flight — same as describe.
  setParams({ prompt: text })
  livePreview.request()
}

async function onMic(): Promise<void> {
  if (micDisabled.value) return
  if (recorderState.value === 'recording') {
    try {
      applyTranscript(await recorder.stop())
    } catch {
      toast.push('Transcription failed', 'error')
    }
    return
  }
  if (recorderState.value !== 'idle') return
  if (!requireFeature('voice')) return
  try {
    await recorder.start()
  } catch (err) {
    if (
      err instanceof DOMException &&
      (err.name === 'NotAllowedError' || err.name === 'SecurityError')
    ) {
      toast.push('Microphone access denied — allow it in your browser settings', 'error')
    } else {
      toast.push('Could not start recording', 'error')
    }
  }
}

// Esc cancels an in-flight recording without transcribing. Capturing, so
// the recording takes the key before the hotkey dispatcher and the panel.
function onEsc(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  if (recorderState.value !== 'recording' && recorderState.value !== 'requesting') return
  event.preventDefault()
  event.stopImmediatePropagation()
  recorder.cancel()
}
onMounted(() => window.addEventListener('keydown', onEsc, true))
onUnmounted(() => {
  window.removeEventListener('keydown', onEsc, true)
  recorder.release()
})
// Idle label is mode-neutral — the mode switch is the only place the mode
// is named; the busy label names the job in flight, whatever mode the panel
// shows meanwhile.
const submitLabel = computed(() => {
  const job = jobs.activeJob.value
  if (jobs.cancelling.value) return 'Cancelling…'
  if (!job) return 'Submit'
  const done = jobs.progress.value
  return done ? `${busyLabelForJob(job)} ${done.step} / ${done.total}` : busyLabelForJob(job)
})

// Token-count line: exact per-encoder counts once the textarea matches the
// last completed job's prompt, else the live char-based estimate
// (~1 token per 4 chars). Amber when the displayed number exceeds 77.
const tokenExact = computed(
  () =>
    jobs.lastPrompt.value !== null &&
    jobs.lastPrompt.value === prefs.lastGenerationParams.value.prompt &&
    jobs.lastTokenCounts.value !== null,
)
const tokenLine = computed<string | null>(() => {
  if (tokenExact.value) {
    const c = jobs.lastTokenCounts.value!
    return `L ${c.clipL} · G ${c.clipB} tokens`
  }
  const chars = prefs.lastGenerationParams.value.prompt.length
  return `≈ ${Math.ceil(chars / 4)} tokens`
})
const tokenOver77 = computed(() =>
  tokenExact.value
    ? jobs.lastTokenCounts.value!.clipL > 77 || jobs.lastTokenCounts.value!.clipB > 77
    : Math.ceil(prefs.lastGenerationParams.value.prompt.length / 4) > 77,
)

// Retain % sets the redraw start point, Effort the steps from there.
// @doc docs/backend/generation.md#redraw-start-point-and-effort
const retainValue = computed(
  () => prefs.lastGenerationParams.value.retainPercent ?? DEFAULT_RETAIN_PERCENT,
)
const refine = computed(() => resolveRefine(prefs.lastGenerationParams.value))
const effortValue = computed(() => resolveEffort(prefs.lastGenerationParams.value.effort))
const paddingValue = computed(
  () => prefs.lastGenerationParams.value.paddingPercent ?? DEFAULT_PADDING_PERCENT,
)
const holdLayout = computed(() => prefs.lastGenerationParams.value.holdLayout ?? false)

// Model picker: local-only list from useCheckpoints (installing happens in
// the Models dialog). Until the fetch resolves (or if it fails) the dropdown
// offers the persisted value alone; the persisted default '' shows a
// pick-a-model placeholder. A selected model that is not installed is not
// replaced here; only an empty selection is filled, at page load
// (@doc docs/frontend/models-dialog.md#first-start).
const checkpoints = useCheckpoints()
const modelsDialog = useModelsDialog()
const modelOptions = computed<CheckpointOption[]>(() => {
  const options = checkpoints.localModels.value
  const current = prefs.lastGenerationParams.value.model
  if (options.length === 0 || options.some((o) => o.value === current)) return options
  const placeholder: CheckpointOption = {
    value: current,
    label: current === '' ? '— pick a model —' : current,
    architecture: 'unknown',
    sizeBytes: 0,
    source: 'models_root',
  }
  return [placeholder, ...options]
})

// Reuse-provenance wiring: when selection changes, pre-populate the form from
// the selected sprite's provenance so the user can iterate. Only applied when
// there IS provenance (hand-painted sprites have none). Only when exactly
// one sprite is selected — multi-selection provenance pre-fill is out of scope.
watch(
  () => Array.from(session.selectedSpriteIds.value),
  (ids) => {
    if (ids.length !== 1) return
    const sprite = doc.sprites.value.find((o) => o.id === ids[0])
    if (!sprite?.provenance) return
    // Cut-out and removal-patch provenances carry no generation params to reuse.
    if (sprite.provenance.mode === 'entityMask' || sprite.provenance.mode === 'objectRemoval')
      return
    const p = sprite.provenance
    const restoredMode = panelModeForProvenance(p)
    const current = prefs.lastGenerationParams.value
    const retain = restoredRetain(p, current)
    prefs.lastGenerationMode.value = restoredMode
    prefs.lastGenerationParams.value = {
      prompt: p.prompt,
      seed: p.seed,
      seedMode: p.seedMode,
      model: p.model,
      // A provenance without padding or retain (text-to-image, Replace,
      // Blend) keeps the current values for a later Refine.
      ...(p.padding !== undefined
        ? { paddingPercent: p.padding }
        : current.paddingPercent !== undefined
          ? { paddingPercent: current.paddingPercent }
          : {}),
      ...retain,
      // A provenance without a band (text-to-image, multi-sprite redraw)
      // keeps the current one.
      ...(p.band !== undefined
        ? { band: { ...p.band } }
        : prefs.lastGenerationParams.value.band !== undefined
          ? { band: prefs.lastGenerationParams.value.band }
          : {}),
      effort: p.effort ?? current.effort,
      // Provenance does not record auto color; it is a user preference.
      ...(prefs.lastGenerationParams.value.autoColor !== undefined
        ? { autoColor: prefs.lastGenerationParams.value.autoColor }
        : {}),
    }
  },
  { immediate: true },
)

// Entering Refine needs padding and retain values; older persisted params
// may not carry them (the other modes never set them).
watch(
  prefs.lastGenerationMode,
  (mode) => {
    if (mode !== 'refine') return
    const params = prefs.lastGenerationParams.value
    if (params.paddingPercent === undefined || params.retainPercent === undefined) {
      setParams({
        ...(params.paddingPercent === undefined ? { paddingPercent: DEFAULT_PADDING_PERCENT } : {}),
        ...(params.retainPercent === undefined ? { retainPercent: DEFAULT_RETAIN_PERCENT } : {}),
      })
    }
  },
  { immediate: true },
)

function setParams(patch: Partial<typeof prefs.lastGenerationParams.value>): void {
  prefs.lastGenerationParams.value = { ...prefs.lastGenerationParams.value, ...patch }
}

function setMode(mode: GenerationPanelMode): void {
  prefs.lastGenerationMode.value = mode
}

function onPrompt(event: Event): void {
  setParams({ prompt: (event.target as HTMLTextAreaElement).value })
  livePreview.request()
}
function onModel(event: Event): void {
  setParams({ model: (event.target as HTMLSelectElement).value })
}
function onSeedMode(event: Event): void {
  setParams({
    seedMode: (event.target as HTMLSelectElement).value as 'fixed' | 'increment' | 'random',
  })
}
function onSeed(event: Event): void {
  setParams({ seed: Number((event.target as HTMLInputElement).value) })
}
function onBandWidth(key: 'grow' | 'fade' | 'edge', event: Event): void {
  const raw = Number((event.target as HTMLInputElement).value)
  const value = Number.isFinite(raw) ? Math.min(REDRAW_BAND_MAX_PERCENT, Math.max(0, raw)) : 0
  setBand({ [key]: value })
}
function onProtect(event: Event): void {
  setBand({ protect: (event.target as HTMLInputElement).checked })
}
function setBand(patch: Partial<RedrawBand>): void {
  setParams({ band: { ...band.value, ...patch } })
  maskPreview.noteAdjusting()
}
function onExtend(): void {
  const target = maskPreview.target.value
  if (!target) return
  redrawExtension.toggle(target.id)
  maskPreview.noteAdjusting()
}
function onPadding(event: Event): void {
  maskPreview.noteAdjusting()
  setParams({ paddingPercent: Number((event.target as HTMLInputElement).value) })
}
function onRetain(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  setParams({ retainPercent: value })
}
function onLayoutGuide(event: Event): void {
  const steps = Number((event.target as HTMLInputElement).value)
  setParams({ holdLayoutPercent: (steps / refine.value.effort) * 100 })
}
function onAutoColor(event: Event): void {
  setParams({ autoColor: (event.target as HTMLInputElement).checked })
}
function onHoldLayout(event: Event): void {
  const input = event.target as HTMLInputElement
  // Without its model the switch stays off; the feature dialog has opened.
  if (input.checked && !requireFeature('replace')) {
    input.checked = false
    return
  }
  setParams({ holdLayout: input.checked })
}
function onEffort(event: Event): void {
  setParams({ effort: Number((event.target as HTMLInputElement).value) })
}

async function onDescribe(): Promise<void> {
  if (describeDisabled.value) return
  const ids = Array.from(session.selectedSpriteIds.value)
  if (ids.length !== 1) return
  if (!requireFeature('captions')) return
  const forExpand = mode.value === 'expand'
  const image = extractFlattenedClip(doc.document.value, ids[0]!).canvas.toDataURL('image/png')
  const prompt = await describe(image, forExpand)
  if (prompt === null) return
  // Writes shared lastGenerationParams even if selection changed
  // mid-flight — the prompt is the shared iterate-on field, not per-sprite.
  setParams({ prompt })
  if (!forExpand) return
  // Expand's answer only starts the prompt: the cursor goes after it, so the
  // user goes on with what fills the new area.
  await nextTick()
  const el = textareaEl.value
  if (el === null) return
  el.focus()
  el.setSelectionRange(prompt.length, prompt.length)
}

// The panel's text and number fields are editable targets the dispatcher
// skips; the prompt usually keeps the focus after a submit, so the panel
// answers the cancel binding for them.
function onPanelKeydown(event: KeyboardEvent): void {
  if (!isEditableTarget(event) || !matchesHotkey(event, 'cancel-work')) return
  const works = describing.value || patching.value || jobs.generationBusy.value
  if (event.repeat || !(works || livePreview.shown.value)) return
  event.preventDefault()
  cancelRunningWork()
}

// The focused prompt is an editable target the dispatcher skips, so it
// answers the generate / redraw bindings itself — with the user's combos.
// The redraw binding runs the mode's redraw (Refine while Generate shows).
function onPromptKeydown(event: KeyboardEvent): void {
  if (matchesHotkey(event, 'generate-selected')) {
    event.preventDefault()
    onSubmit('generate')
  } else if (matchesHotkey(event, 'redraw-selected')) {
    event.preventDefault()
    onSubmit(redrawVariantForMode(prefs.lastGenerationMode.value))
  }
}

function onSubmit(mode: GenerationPanelMode = prefs.lastGenerationMode.value): void {
  if (!setupReady.value) {
    toast.push(`Setup incomplete: ${setupBlocker.value}`, 'error')
    setupCheck.revealSetupCheck()
    return
  }
  const ids = Array.from(session.selectedSpriteIds.value)
  if (ids.length === 0) return
  if (needsControlnet(mode, prefs.lastGenerationParams.value) && !requireFeature('replace')) return
  if (ids.length === 1) {
    if (mode !== 'generate') {
      void dispatchAction({
        type: 'job-redraw',
        spriteIds: ids,
        params: prefs.lastGenerationParams.value,
        variant: mode,
      })
    } else {
      void dispatchAction({
        type: 'job-generate',
        spriteId: ids[0]!,
        params: prefs.lastGenerationParams.value,
      })
    }
    return
  }
  // 2+ selected: text-to-image, Replace, Blend and Expand need a single target;
  // the selection-bbox Refine is the multi-selection generation path.
  if (mode === 'generate') {
    toast.push('Select a single sprite for text-to-image', 'info')
    return
  }
  if (mode !== 'refine') {
    toast.push(`Select a single sprite to ${REDRAW_VARIANT_LABEL[mode]}`, 'info')
    return
  }
  void dispatchAction({
    type: 'job-redraw',
    spriteIds: ids,
    params: prefs.lastGenerationParams.value,
    variant: 'refine',
  })
}
</script>

<style scoped>
/* Token set: every control shares one radius, border, background, text
   color, and focus ring; the accent (#2f5cff) marks the active mode cell
   and the submit button. */
.generation-panel {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  /* Sized by its content: the textarea keeps a fixed width, so the band
     column widens the panel instead of squeezing the prompt. */
  width: max-content;
  max-width: calc(100vw - 24px);
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 10;
  color: #ddd;
  font-size: 12px;
}

/* Direct band: prompt textarea in the middle, model picker over the mode
   switch and the mode's settings on the left, seed pair/tools+submit/
   token count on the right. The columns stretch to one another so the
   band's height is the tallest column's, and space-between pins each side's
   first and last control to the band's top and bottom edges. The prompt
   column gives way only when the viewport is too narrow for the panel. */
.direct {
  display: grid;
  grid-template-columns: auto minmax(220px, 320px) auto;
  gap: 8px;
  align-items: stretch;
}
.side {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 6px;
}
.model-row {
  display: flex;
  /* The Models… button takes the select's height. */
  align-items: stretch;
  gap: 4px;
  min-width: 150px;
}
.model {
  flex: 1;
  min-width: 0;
}
.pair-row {
  display: flex;
  gap: 4px;
}
/* Compact pair rows: selects keep the width their longest option needs,
   number inputs get a fixed narrow width — they never need more. */
.pair-row select {
  width: 96px;
  flex: none;
}
.pair-row input[type='number'] {
  width: 72px;
  flex: none;
}
.tools-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.submit,
.patch {
  width: 100%;
}
.submit-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
}
/* Under the model picker: the vertical mode cells, the
   and beside them the mode's settings over the same height. Hidden controls keep their space
   (visibility, not removal), so toggling the mode never moves the cells
   or resizes the panel. */
.controls {
  flex: 1;
  display: flex;
  align-items: stretch;
  gap: 8px;
}
.hidden {
  visibility: hidden;
}
.mode {
  display: flex;
  flex-direction: column;
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  overflow: hidden;
}
.mode button {
  background: transparent;
  border: none;
  color: #aaa;
  /* Five cells: the tight vertical padding keeps the column, and so the
     band, low. */
  padding: 4px 10px;
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
  display: flex;
  flex: 1;
  align-items: center;
  gap: 6px;
}
.mode button + button {
  border-top: 1px solid #2c2c2c;
}
.mode button:disabled {
  color: #555;
  cursor: not-allowed;
}
.mode button.active {
  background: #2f5cff;
  color: white;
}
/* Refine's settings and the row above them: two equal columns, so controls
   line up from the first row to the last. */
.settings {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 6px;
  color: #bbb;
  font-size: 11px;
}
.settings-row,
.refine {
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-items: center;
  gap: 6px 16px;
}
.refine {
  align-content: space-between;
}
.settings .band-slider input[type='range'] {
  flex: 1;
}
.refine hr {
  grid-column: 1 / -1;
  width: 100%;
  margin: 0;
  border: none;
  border-top: 1px solid #2c2c2c;
}
/* The modes' controls share one cell, so the panel keeps its size whichever
   of them shows. */
.slot {
  display: grid;
  flex: 1;
}
.slot > * {
  grid-area: 1 / 1;
}
.expand-readout {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  color: #bbb;
  font-size: 11px;
  white-space: nowrap;
}
.area {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  white-space: nowrap;
}
.area button {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 3px 8px;
  font-size: 11px;
  cursor: pointer;
}
.area > button {
  flex: none;
}
.segments,
.area-edits {
  display: flex;
  gap: 4px;
}
.segments {
  gap: 0;
}
.segments button:first-child {
  border-radius: 6px 0 0 6px;
}
.segments button:last-child {
  border-left: none;
  border-radius: 0 6px 6px 0;
}
.segments button.active {
  background: #2f5cff;
  color: white;
}
.area-note {
  color: #bbb;
  text-align: center;
}
.reset-frame {
  margin-top: auto;
  padding: 2px 8px;
  font-size: 11px;
  cursor: pointer;
}
.band-slider,
.band-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.band-slider > span {
  min-width: 64px;
}
.band-slider input[type='range'] {
  width: 84px;
  padding: 0;
  border: none;
  background: transparent;
}
.band-slider b {
  min-width: 40px;
  text-align: right;
  font-weight: normal;
  color: #ddd;
}
.band-toggle input {
  margin: 0;
}
/* The live preview failed or is hidden; the tooltip says why. */
.band-toggle.problem {
  color: #e0a63a;
}
.extend {
  justify-self: start;
  padding: 2px 8px;
  font-size: 11px;
  cursor: pointer;
}
/* Pressed: the redraw is extended for this session (the sprite is not). */
.extend.active {
  background: #2f5cff;
  color: white;
}
select,
input,
textarea,
button {
  box-sizing: border-box;
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: #ddd;
  padding: 4px 6px;
  font: inherit;
}
select:focus-visible,
input:focus-visible,
textarea:focus-visible,
button:focus-visible {
  outline: none;
  border-color: #2f5cff;
  box-shadow: 0 0 0 1px #2f5cff;
}
textarea {
  resize: none;
  overflow-y: auto;
  height: auto;
  min-height: calc(3 * 1.4em + 8px);
  width: 100%;
}

.prompt-tools {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
}
.describe,
.mic {
  min-width: 28px;
}
.describe:disabled,
.mic:disabled {
  opacity: 0.5;
  cursor: progress;
}
.mic.recording {
  cursor: pointer;
}
.rec-dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #e5484d;
  animation: rec-pulse 1.2s ease-in-out infinite;
}
@keyframes rec-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}
.submit {
  padding: 8px 12px;
  border: 1px solid #2f5cff;
  background: #2f5cff;
  color: white;
  cursor: pointer;
}
.submit:disabled {
  opacity: 0.6;
  cursor: progress;
}
.patch {
  padding: 8px 12px;
  cursor: pointer;
}
.patch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.hint-line {
  margin: 0;
  font-size: 12px;
}
.blockers {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #ffb44f;
  font-size: 11px;
}
.hint {
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: #999;
  font-size: 11px;
}
.open-setup {
  color: #ddd;
  padding: 2px 8px;
  flex: none;
}
.open-models {
  background: transparent;
  color: #bbb;
  padding: 0 10px;
  font-size: 11px;
  cursor: pointer;
  flex: none;
}
.sfw-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  cursor: default;
  opacity: 0.45;
}
.sfw-icon.on {
  color: #4fbf7f;
  opacity: 1;
}
.no-models {
  color: #ffb44f;
  cursor: pointer;
  text-align: left;
  flex: 1;
  min-width: 0;
}

.token-count {
  color: #888;
  font-size: 11px;
  text-align: right;
}
.token-count.amber {
  color: #ffb44f;
}
</style>
