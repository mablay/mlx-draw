<!--
  ProjectBrowserDialog.vue — the project browser
  (@doc docs/frontend/projects-folder.md#the-project-browser), opened from
  the burger menu (the Projects folder row) and by ⌘O.
  What it shows follows the folder status: the unsupported and
  not-connected explanations with their choices, the access request, or
  the grid of the folder's projects (cover, name, last modified, a badge on
  the current document's file). Opening a card asks the discard confirm
  unless the current document is saved without changes. The dialog owns
  Esc (close) while open; the hotkey dispatcher is silent meanwhile.
-->
<template>
  <div
    v-if="browser.open.value"
    class="browser-overlay"
    role="dialog"
    aria-modal="true"
    aria-label="Projects"
    @pointerdown.self="browser.closeBrowser()"
  >
    <div class="browser-card">
      <header class="browser-head">
        <h2>Projects</h2>
        <span class="folder-name">
          <template v-if="folder.status.value === 'ready'">
            <AppIcon name="state.folder" :size="14" /> {{ folder.folderName.value }}
          </template>
        </span>
        <template v-if="folder.status.value === 'ready'">
          <button class="action" @click="browser.chooseFolder()">Change folder…</button>
          <button
            class="icon-button"
            title="Refresh"
            aria-label="Refresh"
            :disabled="browser.loading.value"
            @click="browser.refresh()"
          >
            <AppIcon name="action.refresh" :size="16" :spin="browser.loading.value" />
          </button>
        </template>
        <button
          class="icon-button"
          title="Close"
          aria-label="Close"
          @click="browser.closeBrowser()"
        >
          <AppIcon name="action.close" :size="16" />
        </button>
      </header>

      <div v-if="folder.status.value === 'unsupported'" class="browser-empty">
        <p>
          Saving to a projects folder needs a browser that can open folders, such as Chrome or Edge.
          Here, projects are saved as downloads and opened by uploading the file.
        </p>
        <div class="choices">
          <button class="action" @click="browser.uploadFile()">Upload project file…</button>
        </div>
      </div>

      <div v-else-if="folder.status.value === 'none'" class="browser-empty">
        <p>
          Pick one folder for your projects. MLX Draw then lists the projects in it, opens them, and
          saves each project back to its own file when you save. Projects are ordinary
          <code>.webp</code> images, so any image viewer shows their picture. MLX Draw reads and
          writes only inside that folder.
        </p>
        <div class="choices">
          <button class="action primary" @click="browser.chooseFolder()">Choose folder…</button>
          <button class="action" @click="browser.uploadFile()">Upload project file…</button>
        </div>
      </div>

      <div v-else-if="folder.status.value === 'needs-permission'" class="browser-empty">
        <p>
          MLX Draw needs your permission again to use the projects folder “{{
            folder.folderName.value
          }}”. Choose “Allow on every visit” to skip this question next time.
        </p>
        <div class="choices">
          <button class="action primary" @click="browser.allowAccess()">
            Allow access to “{{ folder.folderName.value }}”
          </button>
          <button class="action" @click="browser.chooseFolder()">Choose another folder…</button>
        </div>
      </div>

      <div v-else class="browser-body">
        <p v-if="!browser.loading.value && browser.cards.value.length === 0" class="note">
          No projects in this folder yet. Save the current project to put it here.
        </p>
        <div class="grid">
          <button
            v-for="card in browser.cards.value"
            :key="card.fileName"
            class="project"
            :class="{ current: card.fileName === folder.linkedFileName.value }"
            :title="`Open ${card.fileName}`"
            @click="browser.openProject(card)"
          >
            <span class="cover">
              <img :src="card.coverUrl" :alt="card.name" loading="lazy" draggable="false" />
            </span>
            <span class="meta">
              <span class="name">{{ card.name }}</span>
              <span class="when">
                {{ modifiedLabel(card.lastModified) }}
                <span v-if="card.fileName === folder.linkedFileName.value" class="badge">
                  {{ folder.unsaved.value ? 'current, unsaved' : 'current' }}
                </span>
              </span>
            </span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import { useConfirmStore } from '@/composables/useConfirmStore'
import { useProjectBrowser } from '@/composables/useProjectBrowser'
import { useProjectsFolder } from '@/composables/useProjectsFolder'

const browser = useProjectBrowser()
const folder = useProjectsFolder()
const confirm = useConfirmStore()

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "just now", "5 min ago", "3 h ago", "2 days ago", then the date. */
function modifiedLabel(time: number): string {
  const age = Date.now() - time
  if (age < MINUTE) return 'just now'
  if (age < HOUR) return `${Math.floor(age / MINUTE)} min ago`
  if (age < DAY) return `${Math.floor(age / HOUR)} h ago`
  if (age < 7 * DAY) {
    const days = Math.floor(age / DAY)
    return days === 1 ? 'yesterday' : `${days} days ago`
  }
  return new Date(time).toLocaleDateString()
}

// Window capture phase, so Esc closes the browser before anything else sees
// it; the discard confirm above the browser keeps its own keys.
function onKeyDown(event: KeyboardEvent): void {
  if (confirm.state.open) return
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  browser.closeBrowser()
}

watch(
  () => browser.open.value,
  (isOpen) => {
    if (isOpen) window.addEventListener('keydown', onKeyDown, true)
    else window.removeEventListener('keydown', onKeyDown, true)
  },
  { immediate: true },
)
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown, true))
</script>

<style scoped>
.browser-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 28;
}
.browser-card {
  width: min(900px, 94vw);
  max-height: min(85vh, 760px);
  display: flex;
  flex-direction: column;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
  font-size: 12px;
  overflow: hidden;
}
.browser-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid #2c2c2c;
}
.browser-head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.folder-name {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  color: #999;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.icon-button {
  background: transparent;
  border: none;
  color: #ddd;
  cursor: pointer;
  display: flex;
  padding: 2px;
}
.icon-button:disabled {
  opacity: 0.5;
  cursor: default;
}
.action {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 4px 10px;
  font: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.action:hover {
  background: #2a2a2a;
}
.action.primary {
  border-color: #2f5cff;
  background: #1f2c5c;
  color: #d6e0ff;
}
.browser-empty {
  padding: 18px 18px 20px;
  max-width: 560px;
  font-size: 13px;
  line-height: 1.55;
}
.browser-empty p {
  margin: 0 0 14px 0;
}
.browser-empty code {
  font-size: 12px;
  color: #bbb;
}
.choices {
  display: flex;
  gap: 8px;
}
.browser-body {
  overflow-y: auto;
  padding: 14px;
}
.note {
  margin: 0 0 8px 0;
  color: #888;
  font-size: 13px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 12px;
}
.project {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px;
  background: transparent;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.project:hover {
  background: #222;
  border-color: #3a3a3a;
}
.project.current {
  border-color: #2f5cff;
}
.cover {
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 1;
  border-radius: 4px;
  overflow: hidden;
  /* Transparent covers sit on the checkerboard the canvas uses. */
  background: repeating-conic-gradient(#2a2a2a 0% 25%, #222 0% 50%) 50% / 16px 16px;
}
.cover img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.name {
  font-size: 13px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.when {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #888;
  font-size: 11px;
}
.badge {
  padding: 0 5px;
  border-radius: 3px;
  background: #1f2c5c;
  color: #c6d4ff;
  font-size: 10px;
}
</style>
