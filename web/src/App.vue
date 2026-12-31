<!--
  App.vue — root.

  is a floating overlay that can appear, disappear, minimize, or pin
  independently of it.

  Per @doc docs/ux-layout.md#layering-model: the Konva Stage is one Vue leaf at
  z-index 0, the resolution map and the generation progress lie at z-index 5, every floating chrome / persistent panel is ordinary DOM at
  z-index 10, the burger menu has its own layer at z-index 15 so it
  covers every panel, and transient overlays (toasts, gesture HUD, eyedropper
  magnifier, modal) live at z-index 20+. Panels mounted here correspond
  to the five lifecycle categories in usePanelVisibility — the helpers
  own the open/closed rules.
-->
<template>
  <div class="app-shell">
    <CanvasStage class="layer-stage" />
    <div class="layer-progress">
      <ResolutionMapOverlay />
      <GenerationProgress />
    </div>
    <div class="layer-chrome">
      <FloatingToolbox />
      <SpritesPanel />
      <BrushSettingsPanel />
      <GenerationPanel />
      <MagicMaskPanel />
      <Turn3dPanel />
      <LiquifyPanel />
      <CropPanel />
      <TextPanel />
    </div>
    <div class="layer-menu">
      <CommandPalette />
    </div>
    <div class="layer-transient">
      <ModifierGestureHud />
      <EyedropperMagnifier />
      <ToastStack />
      <ModelsDialog />
      <HotkeysDialog />
      <ProjectBrowserDialog />
      <ProjectNameDialog />
      <FirstStartDialog />
      <FeatureDialog />
      <DestructiveConfirmModal />
      <SfwBlockedNotice />
    </div>
  </div>
</template>

<script setup lang="ts">
import CanvasStage from '@/components/stage/CanvasStage.vue'
import GenerationProgress from '@/components/stage/GenerationProgress.vue'
import ResolutionMapOverlay from '@/components/stage/ResolutionMapOverlay.vue'
import CommandPalette from '@/components/chrome/CommandPalette.vue'
import FloatingToolbox from '@/components/chrome/FloatingToolbox.vue'
import SpritesPanel from '@/components/chrome/SpritesPanel.vue'
import BrushSettingsPanel from '@/components/chrome/BrushSettingsPanel.vue'
import GenerationPanel from '@/components/chrome/GenerationPanel.vue'
import MagicMaskPanel from '@/components/chrome/MagicMaskPanel.vue'
import Turn3dPanel from '@/components/chrome/Turn3dPanel.vue'
import CropPanel from '@/components/chrome/CropPanel.vue'
import LiquifyPanel from '@/components/chrome/LiquifyPanel.vue'
import TextPanel from '@/components/chrome/TextPanel.vue'
import ModelsDialog from '@/components/chrome/ModelsDialog.vue'
import HotkeysDialog from '@/components/chrome/HotkeysDialog.vue'
import ProjectBrowserDialog from '@/components/chrome/ProjectBrowserDialog.vue'
import ProjectNameDialog from '@/components/chrome/ProjectNameDialog.vue'
import ModifierGestureHud from '@/components/transient/ModifierGestureHud.vue'
import EyedropperMagnifier from '@/components/transient/EyedropperMagnifier.vue'
import ToastStack from '@/components/transient/ToastStack.vue'
import DestructiveConfirmModal from '@/components/transient/DestructiveConfirmModal.vue'
import FirstStartDialog from '@/components/transient/FirstStartDialog.vue'
import FeatureDialog from '@/components/transient/FeatureDialog.vue'
import SfwBlockedNotice from '@/components/transient/SfwBlockedNotice.vue'
import { useAutosave } from '@/composables/useAutosave'
import { useEyedropperGesture } from '@/composables/useEyedropperGesture'
import { startFirstStart } from '@/composables/useFirstStart'
import { attachHoldHotkey } from '@/composables/useHoldHotkey'
import { useHotkeyDispatch } from '@/composables/useHotkeyDispatch'
import { useLeaveGuard } from '@/composables/useLeaveGuard'
import { usePasteListener } from '@/composables/usePasteListener'
import { useSessionState } from '@/composables/useSessionState'
import { useStartupRestore } from '@/composables/useStartupRestore'
import { startProjectsFolder } from '@/composables/useProjectsFolder'

useHotkeyDispatch()
usePasteListener()
useEyedropperGesture()
attachHoldHotkey('resolution-map-hold', useSessionState().resolutionMapVisible)
useAutosave()
useLeaveGuard()
useStartupRestore()
void startProjectsFolder()
void startFirstStart()
</script>

<style>
.app-shell {
  position: relative;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
}
.layer-stage {
  z-index: 0;
}
.layer-progress {
  position: absolute;
  inset: 0;
  z-index: 5;
  pointer-events: none;
}
.layer-chrome {
  position: absolute;
  inset: 0;
  z-index: 10;
  pointer-events: none;
}
.layer-chrome > * {
  pointer-events: auto;
}
.layer-menu {
  position: absolute;
  inset: 0;
  z-index: 15;
  pointer-events: none;
}
.layer-menu > * {
  pointer-events: auto;
}
.layer-transient {
  position: absolute;
  inset: 0;
  z-index: 20;
  pointer-events: none;
}
.layer-transient > * {
  pointer-events: auto;
}
</style>
