<!--
  CommandPalette.vue — persistent user-toggled file menu per @doc docs/ux-layout.md#component-inventory.

  Hidden by default; opened via the floating button in the top-left of the
  app shell. Entries, in order: New project, the Projects folder row,
  Upload project…, Save project, Download PNG, Keyboard shortcuts…, then
  Safe mode and Backend. "Save
  project" (shared with the ⌘S hotkey via composables/useProjectActions.ts)
  encodes the document to the CDPJ project blob (shared with autosave via
  codec.encodeDocument), stores it in IndexedDB and writes it to the
  document's file in the projects folder — or, without a folder, downloads
  it as <name>.webp; a dot marks changes not saved to the file yet. The
  Projects folder row shows the connected folder, opens the project browser
  (@doc docs/frontend/projects-folder.md#the-project-browser), and offers
  Disconnect. "Upload
  project…" asks the destructive confirm, opens a .webp file picker,
  decodes and swaps the document in; "New project" asks the confirm and
  swaps in a fresh empty document. Document-replacing actions are refused
  with a toast while a generation is in flight — the pending sprite would
  be orphaned by the swap and its result silently lost. "Download PNG" is
  real (flattens the document and saves it). "Keyboard shortcuts…" closes
  the menu and opens the shortcuts dialog
  (@doc docs/frontend/hotkeys.md#the-shortcuts-dialog). The Backend row expands the
  setup check in place; a marker dot on the button signals a blocking
  (red) or non-blocking (amber) problem. The first time the menu is open it
  explains where projects autosave. The menu closes on outside click
  (the Models dialog counts as inside) and on Esc (hotkey registry).
-->
<template>
  <div ref="root" class="command-palette-root">
    <button
      class="trigger"
      :title="triggerLabel"
      :aria-label="triggerLabel"
      @click="menu.toggleMenu()"
    >
      <AppIcon name="action.menu" :size="20" />
      <span v-if="check.severity.value !== 'ok'" class="marker" :class="check.severity.value" />
    </button>
    <div v-if="open" class="menu" :class="{ wide: backendExpanded }">
      <button v-for="action in leadActions" :key="action.id" @click="run(action)">
        <span class="glyph"><AppIcon :name="action.icon" /></span>
        <span class="label">{{ action.label }}</span>
      </button>
      <div class="folder-row">
        <button class="folder-open" @click="openBrowser">
          <span class="glyph"><AppIcon name="state.folder" /></span>
          <span class="label">Projects folder</span>
          <span class="summary" :class="{ warn: folder.status.value === 'needs-permission' }">
            {{ folderSummary }}
          </span>
        </button>
        <button v-if="folderConnected" class="folder-disconnect" @click="disconnectFolder">
          Disconnect
        </button>
      </div>
      <button v-for="action in fileActions" :key="action.id" @click="run(action)">
        <span class="glyph"><AppIcon :name="action.icon" /></span>
        <span class="label">{{ action.label }}</span>
        <span
          v-if="action.id === 'save' && folder.unsaved.value"
          class="unsaved-dot"
          title="Unsaved changes"
          aria-label="Unsaved changes"
        />
      </button>
      <div v-if="!prefs.setupCheckSeen.value" class="first-run">
        Projects autosave in this browser for this exact address (host + port). If you later open
        the app at a different address, the saved project will not follow — use
        <strong>Save project</strong> to keep a copy.
      </div>
      <div class="separator" />
      <div class="safe-row">
        <button
          class="safe-switch"
          role="switch"
          :aria-checked="prefs.sfwMode.value"
          aria-label="Safe mode"
          @click="toggleSafeMode"
        >
          <span class="glyph"><AppIcon name="state.safe-mode" /></span>
          <span class="label">Safe mode</span>
          <span class="switch" :class="{ on: prefs.sfwMode.value }"><span class="knob" /></span>
        </button>
        <div class="safe-detail" :class="{ warn: safeDetail.warn }">
          <span>{{ safeDetail.text }}</span>
          <button
            v-if="safeDetail.retry"
            class="safe-retry"
            :disabled="check.checking.value"
            @click="check.recheck()"
          >
            Retry
          </button>
        </div>
      </div>
      <button
        class="backend-row"
        :aria-expanded="backendExpanded"
        @click="backendExpanded = !backendExpanded"
      >
        <span class="glyph"><AppIcon :name="backendIcon" /></span>
        <span class="label">Backend</span>
        <span class="summary" :class="check.severity.value">{{ check.summary.value }}</span>
        <span class="chevron"
          ><AppIcon
            :name="backendExpanded ? 'disclosure.expanded' : 'disclosure.collapsed'"
            :size="14"
        /></span>
      </button>
      <SetupCheckSection v-if="backendExpanded" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import SetupCheckSection from './SetupCheckSection.vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import type { IconName } from '@/components/icons/iconRegistry'
import { useAppMenu } from '@/composables/useAppMenu'
import { useModelsDialog } from '@/composables/useModelsDialog'
import { useHotkeysDialog } from '@/composables/useHotkeysDialog'
import { useSetupCheck } from '@/composables/useSetupCheck'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { loadProjectFile } from '@/application/adoption'
import { pickProjectFile, useProjectBrowser } from '@/composables/useProjectBrowser'
import { useProjectsFolder } from '@/composables/useProjectsFolder'
import { dispatchAction } from '@/application/actions'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useConfirmStore, type ConfirmRequest } from '@/composables/useConfirmStore'
import { useToastStore } from '@/composables/useToastStore'
import { canvasToBlob, downloadBlob, sanitizeFilename } from '@/composables/useDownloadBlob'

type ActionId = 'new' | 'save' | 'upload' | 'download' | 'shortcuts'

interface PaletteAction {
  id: ActionId
  label: string
  icon: IconName
  /** Destructive actions ask this before running. */
  confirm?: ConfirmRequest
}

// Above the Projects folder row.
const leadActions: PaletteAction[] = [
  {
    id: 'new',
    label: 'New project',
    icon: 'action.new-project',
    confirm: {
      title: 'New project?',
      message: 'Starting a new project will discard the current document. This cannot be undone.',
      confirmLabel: 'New project',
      cancelLabel: 'Keep current',
    },
  },
]

// Below the Projects folder row.
const fileActions: PaletteAction[] = [
  {
    id: 'upload',
    label: 'Upload project…',
    icon: 'action.upload',
    confirm: {
      title: 'Replace project?',
      message: 'Uploading a project file will discard the current document. This cannot be undone.',
      confirmLabel: 'Replace',
      cancelLabel: 'Keep current',
    },
  },
  { id: 'save', label: 'Save project', icon: 'action.save' },
  { id: 'download', label: 'Download PNG', icon: 'action.download' },
  { id: 'shortcuts', label: 'Keyboard shortcuts…', icon: 'action.shortcuts' },
]

const toast = useToastStore()
const confirm = useConfirmStore()
const doc = useDocumentReader()
const menu = useAppMenu()
const { open, backendExpanded } = menu
const check = useSetupCheck()
const modelsDialog = useModelsDialog()
const hotkeysDialog = useHotkeysDialog()
const prefs = useUiPrefs()
const folder = useProjectsFolder()
const projectBrowser = useProjectBrowser()
const root = ref<HTMLElement | null>(null)

const triggerLabel = computed(() =>
  check.severity.value === 'ok' ? 'Open menu' : `Open menu — backend: ${check.summary.value}`,
)
const backendIcon = computed<IconName>(() =>
  check.severity.value === 'ok'
    ? 'state.ok'
    : check.severity.value === 'error'
      ? 'state.error'
      : 'state.warning',
)

// Projects folder row: the folder name, or what is missing.
const folderConnected = computed(
  () => folder.status.value === 'ready' || folder.status.value === 'needs-permission',
)
const folderSummary = computed(() => {
  switch (folder.status.value) {
    case 'ready':
      return folder.folderName.value ?? ''
    case 'needs-permission':
      return `Reconnect ${folder.folderName.value ?? ''}`.trim()
    case 'unsupported':
      return 'Not available here'
    default:
      return 'Not connected'
  }
})
function openBrowser(): void {
  menu.closeMenu()
  projectBrowser.openBrowser()
}
async function disconnectFolder(): Promise<void> {
  const name = folder.folderName.value ?? 'the folder'
  const ok = await confirm.ask({
    title: 'Disconnect projects folder?',
    message: `MLX Draw stops using “${name}”. Its files stay where they are; saving downloads again until you connect a folder.`,
    confirmLabel: 'Disconnect',
    cancelLabel: 'Keep',
  })
  if (ok) await folder.disconnect()
}

// Safe mode: the switch dispatches the shared action; the second line shows
// the detector state while the mode is on.
function toggleSafeMode(): void {
  void dispatchAction({ type: 'sfw-mode-set', enabled: !prefs.sfwMode.value })
}
const safeDetail = computed<{ text: string; warn: boolean; retry: boolean }>(() => {
  if (!prefs.sfwMode.value)
    return { text: 'Off — generations are not screened', warn: true, retry: false }
  switch (check.detectorState.value) {
    case 'ready':
      return { text: 'On — detector ready', warn: false, retry: false }
    case 'downloading':
      return { text: 'On — detector downloading…', warn: true, retry: false }
    case 'missing':
      return { text: 'On — detector missing', warn: true, retry: true }
    default:
      return { text: 'On — detector state unknown', warn: true, retry: true }
  }
})

// Outside pointerdown closes the menu; the Models dialog (opened from a
// Backend row) and the disconnect confirm count as inside while open.
function onPointerDown(event: PointerEvent): void {
  if (modelsDialog.open.value || confirm.state.open) return
  const target = event.target
  if (target instanceof Node && root.value?.contains(target)) return
  menu.closeMenu()
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('pointerdown', onPointerDown, true)
    if (!check.checking.value) void check.recheck()
  } else {
    window.removeEventListener('pointerdown', onPointerDown, true)
  }
})

// backendState is only set by a probe, so without this one the Backend row
// would sit at "Checking…".
onMounted(() => void check.recheck())
onBeforeUnmount(() => window.removeEventListener('pointerdown', onPointerDown, true))

async function run(action: PaletteAction): Promise<void> {
  menu.closeMenu()
  // Before any await: a folder whose access lapsed asks for permission,
  // which needs the click's user activation.
  if (action.id === 'save') {
    await dispatchAction({ type: 'project-save' })
    return
  }
  if (action.confirm) {
    // The destructive confirm precedes the picker for 'upload', so a
    // cancel in either place leaves the current document untouched.
    const ok = await confirm.ask(action.confirm)
    if (!ok) return
  }
  switch (action.id) {
    case 'new':
      await dispatchAction({ type: 'project-new' })
      break
    case 'upload':
      await uploadProject()
      break
    case 'download':
      await downloadPng()
      break
    case 'shortcuts':
      hotkeysDialog.openShortcuts()
      break
  }
}

/**
 * The upload path: (confirm already handled in run()) file picker (.webp)
 * → the shared adoption handler, which owns the active-job refusal, the
 * document swap, the stack/selection clearing, and both the success and
 * failure toasts. A cancelled picker leaves everything untouched.
 */
async function uploadProject(): Promise<void> {
  const file = await pickProjectFile()
  if (!file) return
  await loadProjectFile(file)
}

/**
 * Flatten the document (visible, non-pending sprites) and download it as a
 * PNG. The surface is fitted to the union bounding box of the content, so
 * the picture contains every visible sprite edge to edge instead of the
 * configured canvas frame. Mirrors the encode-then-trigger pattern used by
 * the redraw pipeline: encode first via toBlob, so a failure aborts before
 * any navigation.
 */
async function downloadPng(): Promise<void> {
  const flattened = doc.flattenFitted()
  const blob = await canvasToBlob(flattened.canvas, 'image/png')
  if (!blob) {
    toast.push('Failed to encode the canvas as PNG', 'error')
    return
  }

  const name = doc.document.value.name.trim() || 'Untitled'
  const filename = `${sanitizeFilename(name)}.png`
  downloadBlob(blob, filename)
  toast.push(`Downloaded ${filename} (${flattened.width}×${flattened.height})`, 'info')
}
</script>

<style scoped>
.first-run {
  /* Wraps at the width the menu's entries need instead of widening it. */
  contain: inline-size;
  margin: 6px 8px;
  background: #2a2416;
  border: 1px solid #6b5a24;
  border-radius: 6px;
  padding: 8px;
  color: #e8d9a8;
  font-size: 12px;
  line-height: 1.5;
}
.command-palette-root {
  position: fixed;
  top: 24px;
  left: 24px;
}
.trigger {
  position: relative;
  box-sizing: border-box;
  width: 46px;
  height: 42px;
  border-radius: 8px;
  border: 1px solid #2c2c2c;
  background: rgba(20, 20, 20, 0.92);
  color: #ddd;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
}
.menu {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  background: rgba(20, 20, 20, 0.96);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  min-width: 200px;
  padding: 4px;
}
.menu.wide {
  width: 340px;
  max-height: calc(100vh - 80px);
  overflow-y: auto;
}
.marker {
  position: absolute;
  top: -3px;
  right: -3px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 1px solid #141414;
}
.marker.error {
  background: #ef6f6f;
}
.marker.warn {
  background: #ffb44f;
}
.separator {
  height: 1px;
  margin: 4px 0;
  background: #2c2c2c;
}
.safe-row {
  display: flex;
  flex-direction: column;
  border-radius: 6px;
}
.safe-switch .label {
  flex: 1;
}
.switch {
  position: relative;
  width: 30px;
  height: 16px;
  border-radius: 8px;
  background: #444;
  flex: none;
}
.switch.on {
  background: #2f5cff;
}
.knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  transition: left 0.12s;
}
.switch.on .knob {
  left: 16px;
}
.safe-detail {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px 6px 36px;
  color: #999;
  font-size: 11px;
}
.safe-detail.warn {
  color: #ffb44f;
}
.menu .safe-retry {
  padding: 1px 8px;
  border: 1px solid #2c2c2c;
  font-size: 11px;
}
.unsaved-dot {
  width: 7px;
  height: 7px;
  margin-left: auto;
  border-radius: 50%;
  background: #5b8bd6;
}
.folder-row {
  display: flex;
  align-items: center;
}
.menu .folder-open {
  flex: 1;
  min-width: 0;
}
.folder-open .label {
  flex: 1;
}
.folder-open .summary {
  max-width: 140px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.menu .folder-disconnect {
  padding: 4px 8px;
  color: #999;
  font-size: 11px;
}
.backend-row .label {
  flex: 1;
}
.summary {
  color: #999;
  font-size: 11px;
}
.summary.error {
  color: #ef6f6f;
}
.summary.warn {
  color: #ffb44f;
}
.chevron {
  display: flex;
  color: #888;
}
.menu button {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #ddd;
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}
.menu button:hover {
  background: #2a2a2a;
}
.glyph {
  display: flex;
  width: 18px;
  justify-content: center;
}
</style>
