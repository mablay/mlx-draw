<!--
  FloatingToolbox.vue — persistent tool selector per @doc docs/ux-layout.md#component-inventory.

  Always-expanded vertical strip of icon buttons, placed by default directly
  below the burger menu and as wide as it; draggable as a screen-space UI
  element whose position is persisted to useUiPrefs.toolboxPosition. Clicking
  a tool requests it (useToolSwitch) and so sets useSessionState.activeTool, which downstream panels (Brush
  Settings, Generation Panel, etc.) react to via usePanelVisibility. The
  brush's paint, erase and mask modes each have a button; they select the
  one brush tool in that mode, and the mask button flips reveal ↔ hide when
  pressed again. Tooltips show each button's hotkey as the user configured it
  (@doc docs/frontend/hotkeys.md#displaying-shortcuts).
-->
<template>
  <div
    class="floating-toolbox"
    :style="{ left: `${position.x}px`, top: `${position.y}px` }"
    @pointerdown.stop="onPointerDown"
  >
    <template v-for="tool in tools" :key="tool.id">
      <hr v-if="DIVIDER_BEFORE.has(tool.id)" class="divider" />
      <button
        :class="['tool-button', { active: isActive(tool) }]"
        :title="titleOf(tool)"
        :aria-label="labelOf(tool)"
        @click="tool.select()"
      >
        <AppIcon :name="iconOf(tool)" :size="20" />
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import type { IconName } from '@/components/icons/iconRegistry'
import { useSessionState, type ActiveTool } from '@/composables/useSessionState'
import { requestTool } from '@/composables/useToolSwitch'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { selectBrushMode, toggleBrushMask } from '@/composables/useBrushMode'
import { titleWithHotkey } from '@/hotkeys/format'
import type { HotkeyId } from '@/types/hotkey'
import type { BrushPaintMode } from '@/types/brush'

/**
 * One toolbox button. Brush modes (paint, erase, mask) are buttons of their
 * own but all select the one brush tool: `brushModes` lists the paint modes
 * a button counts as active for, and `select` is what clicking does — the
 * same function the button's hotkey runs.
 */
interface ToolDef {
  id: string
  tool: ActiveTool
  brushModes?: readonly BrushPaintMode[]
  hotkey: HotkeyId
  label: string
  icon: IconName
  select: () => void
  /** Label and icon that depend on state (the mask button's direction). */
  dynamic?: () => { label: string; icon: IconName }
}

const session = useSessionState()
const prefs = useUiPrefs()
const position = prefs.toolboxPosition

/** Tools that start a new group, drawn with a divider above them. */
const DIVIDER_BEFORE: ReadonlySet<string> = new Set(['entity-mask', 'brush-paint'])

const tools: ToolDef[] = [
  toolButton('empty-sprite', 'empty-sprite-tool', 'Empty Sprite', 'tool.empty-sprite'),
  toolButton('select', 'select-tool', 'Select', 'tool.select'),
  toolButton('crop', 'crop-tool', 'Crop', 'tool.crop'),
  toolButton('entity-mask', 'entity-mask-tool', 'Magic Mask', 'tool.magic-mask'),
  toolButton('turn-3d', 'turn-3d-tool', '3D Turn', 'tool.turn-3d'),
  toolButton('generate', 'generate-tool', 'Generate', 'tool.generate'),
  toolButton('liquify', 'liquify-tool', 'Liquify', 'tool.liquify'),
  toolButton('text', 'text-tool', 'Text', 'tool.text'),
  {
    id: 'brush-paint',
    tool: 'brush',
    brushModes: ['paint'],
    hotkey: 'brush-paint',
    label: 'Brush',
    icon: 'tool.brush',
    select: () => selectBrushMode('paint'),
  },
  {
    id: 'brush-mask',
    tool: 'brush',
    brushModes: ['mask-reveal', 'mask-hide'],
    hotkey: 'brush-mask',
    label: 'Mask',
    icon: 'tool.mask-reveal',
    select: toggleBrushMask,
    dynamic: () =>
      prefs.lastBrushMode.value === 'mask-hide'
        ? { label: 'Mask: hide (press again to reveal)', icon: 'tool.mask-hide' }
        : { label: 'Mask: reveal (press again to hide)', icon: 'tool.mask-reveal' },
  },
  {
    id: 'brush-erase',
    tool: 'brush',
    brushModes: ['erase'],
    hotkey: 'brush-erase',
    label: 'Eraser',
    icon: 'tool.eraser',
    select: () => selectBrushMode('erase'),
  },
]

function toolButton(tool: ActiveTool, hotkey: HotkeyId, label: string, icon: IconName): ToolDef {
  return { id: tool, tool, hotkey, label, icon, select: () => void requestTool(tool) }
}

function isActive(def: ToolDef): boolean {
  if (session.activeTool.value !== def.tool) return false
  return !def.brushModes || def.brushModes.includes(prefs.lastBrushMode.value)
}

function labelOf(def: ToolDef): string {
  return def.dynamic?.().label ?? def.label
}

function iconOf(def: ToolDef): IconName {
  return def.dynamic?.().icon ?? def.icon
}

/** Tooltip: the label plus the user's effective combo for the same action. */
function titleOf(def: ToolDef): string {
  return titleWithHotkey(labelOf(def), def.hotkey)
}

const drag = ref<{
  startPointer: { x: number; y: number }
  startPos: { x: number; y: number }
} | null>(null)

function onPointerDown(event: PointerEvent): void {
  drag.value = {
    startPointer: { x: event.clientX, y: event.clientY },
    startPos: { x: position.value.x, y: position.value.y },
  }
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp, { once: true })
}

function onPointerMove(event: PointerEvent): void {
  const d = drag.value
  if (!d) return
  position.value = {
    x: d.startPos.x + (event.clientX - d.startPointer.x),
    y: d.startPos.y + (event.clientY - d.startPointer.y),
  }
}

function onPointerUp(): void {
  drag.value = null
  window.removeEventListener('pointermove', onPointerMove)
}
</script>

<style scoped>
.floating-toolbox {
  position: fixed;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  cursor: grab;
  user-select: none;
  z-index: 10;
}
.floating-toolbox:active {
  cursor: grabbing;
}
.divider {
  width: 100%;
  height: 0;
  margin: 2px 0;
  border: 0;
  border-top: 1px solid #2c2c2c;
}
.tool-button {
  width: 32px;
  height: 32px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: #ddd;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  cursor: pointer;
}
.tool-button:hover {
  background: #2a2a2a;
}
.tool-button.active {
  background: #2f5cff;
  color: white;
  border-color: #4f8cff;
}
</style>
