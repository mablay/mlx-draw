<!--
  SpritesPanel.vue — target-driven panel (lifecycle per
  @doc docs/frontend/panels.md; floating chrome at z5 per @doc docs/ux-layout.md#layering-model).
  Anchored to the right edge (its content is a tall, narrow list). Shows
  automatically while the selection is non-empty; pinning keeps it always
  visible. Shows sprite z-order top-to-bottom as a sequence of group header
  rows and sprite rows: a group's header sits above its members' block
  range (reversed display = top-of-z first); expanded groups render member
  rows (indented) inside the block, collapsed groups show only the header.

  Sprite rows keep the per-row actions: 40×40 composite thumbnail
  (SpriteThumbnail.vue, Konva aspect-fit with debounced redraw), visibility
  toggle, name label (double-click to rename inline — commit on
  Enter/blur, Escape cancels), a caption button (local VLM), the
  appearance buttons (EffectButtons.vue: opacity, exposure, contrast,
  saturation, hue, blur — each opens one slider, EffectSlider.vue, that extends
  the card downward under its tab-styled button, and edits the whole
  selection when the row is selected), and delete button.
  Group header rows carry a collapse chevron, name (double-click inline
  rename), member count, a group visibility toggle (hides every member at
  render time — members' own flags untouched; members of a hidden group
  are dimmed), and a delete button that removes the members + record via
  one undoable command.

  Document edits resolve into semantic actions (src/application/actions.ts):
  visibility presses and group/ungroup/delete/reorder affordances dispatch,
  so the panel and the hotkeys produce identical state. Each slider gesture
  is one draft session owned by the application (pointer-down captures,
  `input` previews without history, pointer-up/`change` commits one
  command, cancel restores with no history) — see useAppearanceDraft. Inline
  renames dispatch the non-command rename actions (deliberately not
  undoable).

  Drag-and-drop (native HTML5, block-aware; the dragged item always takes
  the target row's z slot): dragging a header reorders the whole block
  (reorderGroup command); dragging a member within its block reorders z
  inside the block (one reorderSprites command, undoable); dropping a
  sprite onto another group's rows/header moves it into that group;
  dropping a loose sprite onto a loose sprite row groups the pair;
  dropping a member onto a loose row (or the list background) ungroups it.
  The array order IS the z-order per canvas.ts.
-->
<template>
  <aside v-if="visible" class="sprites-panel">
    <header>
      <button
        class="header-icon"
        :class="{ active: session.resolutionMapVisible.value }"
        aria-label="Hold to show the resolution map"
        :title="titleWithHotkey('Hold to show the resolution map', 'resolution-map-hold')"
        @pointerdown="onResolutionMapPress"
        @keydown.space.prevent="session.resolutionMapVisible.value = true"
        @keyup.space.prevent="hideResolutionMap"
        @blur="hideResolutionMap"
      >
        <AppIcon name="action.resolution-map" :size="16" />
      </button>
      <h2>Sprites</h2>
      <div class="header-actions">
        <button
          class="affordance"
          :disabled="!canGroupSelection"
          :title="titleWithHotkey('Group the selected sprites', 'group-selected')"
          @click="onGroupSelection"
        >
          Group
        </button>
        <button
          class="affordance"
          :disabled="!canUngroupSelection"
          :title="titleWithHotkey('Ungroup the selected sprites', 'ungroup-selected')"
          @click="onUngroupSelection"
        >
          Ungroup
        </button>
      </div>
      <button
        class="header-icon"
        :aria-pressed="pinned"
        @click="pinToggle"
        title="Pin sprites panel"
      >
        <AppIcon :name="pinned ? 'state.pinned' : 'state.unpinned'" :size="14" />
      </button>
    </header>
    <ul ref="listEl" @dragover.prevent @drop="onDropOutside">
      <template v-for="row in rows" :key="rowKey(row)">
        <li
          v-if="row.kind === 'group'"
          class="group-header"
          v-bind="{ 'data-group-id': String(row.group.id) }"
          :class="{ selected: isGroupSelected(row.group) }"
          :draggable="headerDraggable(row.group)"
          @click="onGroupSelect(row.group, $event)"
          @dragstart="onGroupDragStart(row.group, $event)"
          @dragover.prevent
          @drop.stop="onDrop(row)"
        >
          <button
            class="chevron"
            :title="collapse.isCollapsed(row.group.id) ? 'Expand group' : 'Collapse group'"
            @click.stop="onToggleCollapse(row.group.id)"
          >
            <AppIcon
              :name="
                collapse.isCollapsed(row.group.id) ? 'disclosure.collapsed' : 'disclosure.expanded'
              "
              :size="14"
            />
          </button>
          <div class="sprite-body">
            <div class="row sprite-title">
              <span
                v-if="editingGroupId !== row.group.id"
                class="label"
                :title="row.group.name"
                @dblclick.stop="onGroupLabelDblClick(row.group.id)"
                >{{ row.group.name }}</span
              >
              <input
                v-else
                :ref="onGroupEditInputRef"
                class="rename"
                :value="row.group.name"
                @click.stop
                @keydown="onGroupRenameKeydown($event, row.group.id)"
                @blur="onGroupRenameBlur($event, row.group.id)"
              />
              <span class="count" title="group members">{{ row.group.spriteIds.length }}</span>
              <button
                class="vis"
                :title="row.group.visible ? 'hide group' : 'show group'"
                :aria-label="row.group.visible ? 'Hide group' : 'Show group'"
                :aria-pressed="row.group.visible"
                @click.stop="onToggleGroupVisible(row.group)"
              >
                <AppIcon :name="row.group.visible ? 'state.visible' : 'state.hidden'" :size="16" />
              </button>
              <button
                class="del"
                title="delete group and its sprites"
                @click.stop="onDeleteGroup(row.group.id)"
                aria-label="Delete group"
              >
                <AppIcon name="action.delete" :size="16" />
              </button>
            </div>
          </div>
        </li>
        <li
          v-else-if="
            row.kind === 'sprite' && (row.group === null || !collapse.isCollapsed(row.group.id))
          "
          class="sprite"
          v-bind="{ 'data-sprite-id': String(row.sprite.id) }"
          :class="{
            selected: session.selectedSpriteIds.value.has(row.sprite.id),
            grouped: row.group !== null,
            'group-hidden': row.group !== null && !row.group.visible,
          }"
          :draggable="rowDraggable(row)"
          @click="onSelect(row.sprite.id, $event)"
          @pointerenter="onRowEnter(row.sprite.id, $event)"
          @dragstart="onSpriteDragStart(row, $event)"
          @dragover.prevent
          @drop.stop="onDrop(row)"
        >
          <SpriteThumbnail :sprite="row.sprite" />
          <div class="sprite-body">
            <div class="row sprite-title">
              <AppIcon
                v-if="row.sprite.text && editingId !== row.sprite.id"
                class="kind"
                name="tool.text"
                :size="12"
              />
              <span
                v-if="editingId !== row.sprite.id"
                class="label"
                :title="row.sprite.name ?? ''"
                @dblclick.stop="onLabelDblClick(row.sprite.id)"
                >{{ spriteLabel(row.sprite) }}</span
              >
              <button
                v-if="editingId !== row.sprite.id"
                class="cap"
                :disabled="captioningId === row.sprite.id"
                title="Caption sprite with VLM"
                @click.stop="onCaption(row.sprite.id)"
              >
                <AppIcon name="action.describe" :size="16" />
              </button>
              <input
                v-else
                :ref="onEditInputRef"
                class="rename"
                :value="row.sprite.name ?? ''"
                @click.stop
                @keydown="onRenameKeydown($event, row.sprite.id)"
                @blur="onRenameBlur($event, row.sprite.id)"
              />
            </div>

            <div class="row">
              <button
                class="vis"
                title="toggle sprite visibility"
                :aria-pressed="row.sprite.visible"
                @click.stop="onToggleVisible(row.sprite.id)"
              >
                <AppIcon :name="row.sprite.visible ? 'state.visible' : 'state.hidden'" :size="16" />
              </button>

              <button
                class="vis"
                title="download sprite as PNG"
                @click.stop="onDownload(row.sprite.id)"
              >
                <AppIcon name="action.download" :size="16" />
              </button>

              <EffectButtons
                :sprite="row.sprite"
                :target-ids="editTargets(row.sprite.id)"
                :open-property="openEffect?.spriteId === row.sprite.id ? openEffect.property : null"
                @toggle="(property, buttons) => onToggleEffect(row.sprite.id, property, buttons)"
              />

              <button
                class="del"
                title="delete sprite"
                @click.stop="onDelete(row.sprite.id)"
                aria-label="Delete"
              >
                <AppIcon name="action.delete" :size="16" />
              </button>
            </div>
          </div>
          <EffectSlider
            v-if="openEffect?.spriteId === row.sprite.id"
            :key="openEffect.property"
            :buttons="openEffect.buttons"
            :property="openEffect.property"
            :sprite-id="row.sprite.id"
            :target-ids="editTargets(row.sprite.id)"
            @close="openEffect = null"
          />
        </li>
      </template>
    </ul>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { titleWithHotkey } from '@/hotkeys/format'
import { useGroupCollapse } from '@/composables/useGroupCollapse'
import { type AppearanceProperty, cancelAppearanceDraft } from '@/composables/useAppearanceDraft'
import { dispatchAction } from '@/application/actions'
import { useSessionState } from '@/composables/useSessionState'
import { useSpriteBlink } from '@/composables/useSpriteBlink'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useTargetDrivenPanel } from '@/composables/usePanelVisibility'
import { captionSpriteName } from '@/composables/useSpriteName'
import { useToastStore } from '@/composables/useToastStore'
import { canvasToBlob, downloadBlob, sanitizeFilename } from '@/composables/useDownloadBlob'
import { renderSpriteForExport } from '@/canvas/render'
import { textLabel } from '@/canvas/text'
import type { CanvasSprite, CanvasSpriteGroup, GroupId, SpriteId } from '@/types/canvas'
import SpriteThumbnail from './SpriteThumbnail.vue'
import EffectButtons from './EffectButtons.vue'
import EffectSlider from './EffectSlider.vue'

const toast = useToastStore()

const doc = useDocumentReader()
const session = useSessionState()
const collapse = useGroupCollapse()
const spriteBlink = useSpriteBlink()
const prefs = useUiPrefs()
// Target-driven per usePanelVisibility: visible while anything is selected,
// or always when pinned (persisted via prefs).
const panel = useTargetDrivenPanel(
  () => session.selectedSpriteIds.value.size > 0,
  prefs.spritesPanelPinned,
)
const visible = panel.visible
const pinned = panel.isPinned!
const pinToggle = panel.togglePin!

// ---------------------------------------------------------------------------
// Resolution map — shown while its button is held, like its hotkey
// (@doc docs/frontend/resolution-map.md)
// ---------------------------------------------------------------------------

function hideResolutionMap(): void {
  session.resolutionMapVisible.value = false
}

// The release counts wherever it happens, also after the pointer left the
// button or the panel closed.
function onResolutionMapPress(event: PointerEvent): void {
  if (event.button !== 0 || event.ctrlKey) return
  session.resolutionMapVisible.value = true
  window.addEventListener('pointerup', hideResolutionMap, { once: true })
  window.addEventListener('pointercancel', hideResolutionMap, { once: true })
}

// ---------------------------------------------------------------------------
// Display rows — one pass over the reversed sprite list, emitting a group
// header row right above the block's topmost member. Row objects carry the
// sprite's real array index so DnD never derives positions from the row
// list (header rows would otherwise shift the mapping).
// ---------------------------------------------------------------------------

interface SpriteRow {
  kind: 'sprite'
  sprite: CanvasSprite
  index: number
  group: CanvasSpriteGroup | null
}

interface GroupRow {
  kind: 'group'
  group: CanvasSpriteGroup
  topIndex: number
}

type PanelRow = SpriteRow | GroupRow

const rows = computed<PanelRow[]>(() => {
  const sprites = doc.sprites.value
  const groupOf = new Map<SpriteId, CanvasSpriteGroup>()
  for (const group of doc.groups.value) {
    for (const id of group.spriteIds) groupOf.set(id, group)
  }
  const out: PanelRow[] = []
  for (let i = sprites.length - 1; i >= 0; i--) {
    const sprite = sprites[i]
    if (!sprite) continue
    const group = groupOf.get(sprite.id) ?? null
    if (group && group.spriteIds[group.spriteIds.length - 1] === sprite.id) {
      out.push({ kind: 'group', group, topIndex: i })
    }
    out.push({ kind: 'sprite', sprite, index: i, group })
  }
  return out
})

/** The row label: the name, else a text box's first line, else the id prefix. */
function spriteLabel(sprite: CanvasSprite): string {
  if (sprite.name !== null) return sprite.name
  const line = sprite.text ? textLabel(sprite.text) : ''
  return line !== '' ? line : sprite.id.slice(0, 6)
}

function rowKey(row: PanelRow): string {
  return row.kind === 'group' ? `group-${String(row.group.id)}` : String(row.sprite.id)
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function onSelect(id: SpriteId, event: MouseEvent): void {
  if (event.shiftKey) {
    session.toggleSelection(id)
  } else {
    session.replaceSelection([id])
  }
}

/** Points out the sprite on the canvas; a held button means a gesture is passing through. */
function onRowEnter(id: SpriteId, event: PointerEvent): void {
  if (event.buttons === 0) spriteBlink.blink(id)
}

/** Header body click: select all members; shift-click adds/toggles them. */
function onGroupSelect(group: CanvasSpriteGroup, event: MouseEvent): void {
  if (event.shiftKey) {
    const anySelected = group.spriteIds.some((id) => session.selectedSpriteIds.value.has(id))
    for (const id of group.spriteIds) {
      if (anySelected) session.removeFromSelection(id)
      else session.addToSelection(id)
    }
  } else {
    session.replaceSelection(group.spriteIds)
  }
}

function isGroupSelected(group: CanvasSpriteGroup): boolean {
  return group.spriteIds.every((id) => session.selectedSpriteIds.value.has(id))
}

// Reveal newly selected sprites: the list scrolls so the first newly selected
// sprite's row is visible. A sprite inside a collapsed group has no row, so
// its group header is revealed instead.
const listEl = ref<HTMLElement | null>(null)
let previousSelection = new Set<SpriteId>()

function revealSprite(id: SpriteId): void {
  const list = listEl.value
  if (!list) return
  let el = list.querySelector<HTMLElement>(`[data-sprite-id="${CSS.escape(String(id))}"]`)
  if (!el) {
    const group = doc.findGroupOf(id)
    if (group) {
      el = list.querySelector<HTMLElement>(`[data-group-id="${CSS.escape(String(group.id))}"]`)
    }
  }
  el?.scrollIntoView({ block: 'nearest' })
}

watch(
  () => [...session.selectedSpriteIds.value],
  (ids) => {
    const added = ids.find((id) => !previousSelection.has(id))
    previousSelection = new Set(ids)
    if (added === undefined) return
    // Wait for the panel (and any new rows) to render before measuring.
    void nextTick(() => revealSprite(added))
  },
  { flush: 'post' },
)

// ---------------------------------------------------------------------------
// Header Group / Ungroup affordance (same commands as ⌘G / ⌘⇧G)
// ---------------------------------------------------------------------------

const canGroupSelection = computed(() => session.selectedSpriteIds.value.size >= 2)
const canUngroupSelection = computed(() =>
  doc.groups.value.some((group) =>
    group.spriteIds.some((id) => session.selectedSpriteIds.value.has(id)),
  ),
)

function selectedIdsInArrayOrder(): SpriteId[] {
  return doc.sprites.value
    .filter((sprite) => session.selectedSpriteIds.value.has(sprite.id))
    .map((sprite) => sprite.id)
}

function onGroupSelection(): void {
  const ids = selectedIdsInArrayOrder()
  if (ids.length >= 2) void dispatchAction({ type: 'group-create', spriteIds: ids })
}

function onUngroupSelection(): void {
  const ids = selectedIdsInArrayOrder()
  if (ids.length > 0) {
    void dispatchAction({
      type: 'group-move-sprites',
      spriteIds: ids,
      targetGroupId: null,
      targetIndex: null,
    })
  }
}

// ---------------------------------------------------------------------------
// Row actions
// ---------------------------------------------------------------------------

function onDelete(id: SpriteId): void {
  // The same `sprite-delete` intent the backspace hotkey dispatches — the
  // command's exec also removes the id from the selection.
  void dispatchAction({ type: 'sprite-delete', spriteIds: [id] })
}

// Appearance buttons: one slider open at a time, inside the pressed
// button's card. An edit on a selected row applies to the whole selection
// (array order); on an unselected row, to that sprite only. The sliders run
// through the shared appearance draft session — no handler here writes the
// store directly.
interface OpenEffect {
  spriteId: SpriteId
  property: AppearanceProperty
  /** The row's appearance buttons (presses there switch the slider). */
  buttons: HTMLElement
}

const openEffect = ref<OpenEffect | null>(null)

function editTargets(id: SpriteId): SpriteId[] {
  if (!session.selectedSpriteIds.value.has(id)) return [id]
  return selectedIdsInArrayOrder()
}

function onToggleEffect(id: SpriteId, property: AppearanceProperty, buttons: HTMLElement): void {
  const open = openEffect.value
  if (open && open.spriteId === id && open.property === property) {
    openEffect.value = null
    return
  }
  openEffect.value = { spriteId: id, property, buttons }
}

// The slider closes when its row goes away (deleted sprite, collapsed
// group, hidden panel).
watch(
  () => {
    const open = openEffect.value
    if (!open) return true
    return (
      visible.value &&
      open.buttons.isConnected &&
      doc.sprites.value.some((o) => o.id === open.spriteId)
    )
  },
  (stillShown) => {
    if (!stillShown) openEffect.value = null
  },
  { flush: 'post' },
)

// A drag interrupted by unmount aborts the draft: the before values are
// restored, no history entry.
onBeforeUnmount(() => cancelAppearanceDraft())

function onToggleVisible(id: SpriteId): void {
  const sprite = doc.sprites.value.find((o) => o.id === id)
  if (!sprite) return
  // One press, one undoable visibility command (no-op presses commit
  // nothing — the command factory filters them).
  void dispatchAction({
    type: 'sprite-toggle-visibility',
    spriteIds: [id],
    visible: !sprite.visible,
  })
}

// ---------------------------------------------------------------------------
// Group header actions
// ---------------------------------------------------------------------------

function onToggleGroupVisible(group: CanvasSpriteGroup): void {
  void dispatchAction({ type: 'group-set-visibility', groupId: group.id, visible: !group.visible })
}

function onToggleCollapse(id: GroupId): void {
  collapse.toggle(id)
}

function onDeleteGroup(id: GroupId): void {
  void dispatchAction({ type: 'group-delete', groupId: id })
}

// ---------------------------------------------------------------------------
// Per-sprite PNG download
// ---------------------------------------------------------------------------

/**
 * Download the sprite as a PNG at its own content resolution. The sprite's
 * `composite` surface (already `content` filtered through the sprite's own
 * alpha mask, per canvas.ts) is drawn alone — no other sprites are merged
 * in — with its opacity and effects applied
 * (@doc docs/frontend/canvas-operations.md#source-inclusion-and-effective-appearance).
 */
async function onDownload(id: SpriteId): Promise<void> {
  const sprite = doc.sprites.value.find((o) => o.id === id)
  if (!sprite) return

  const output = renderSpriteForExport(sprite)

  const blob = await canvasToBlob(output.canvas, 'image/png')
  if (!blob) {
    toast.push('Failed to encode the sprite as PNG', 'error')
    return
  }

  const name = sprite.name?.trim() || sprite.id.slice(0, 6)
  const filename = `${sanitizeFilename(name)}.png`
  downloadBlob(blob, filename)
}

// ---------------------------------------------------------------------------
// Inline rename (double-click the label) — sprite rows and group headers
// ---------------------------------------------------------------------------

const editingId = ref<SpriteId | null>(null)
const editingGroupId = ref<GroupId | null>(null)

// Function template ref: fires after the input mounts (focus-ready without
// a nextTick) and again with null on unmount. Separate refs per input kind —
// a shared function ref would overwrite one element with the other's.
const editInputEl = ref<HTMLInputElement | null>(null)
const groupEditInputEl = ref<HTMLInputElement | null>(null)

function focusInput(target: HTMLInputElement | null): void {
  if (target) {
    target.focus()
    target.select()
  }
}

function onEditInputRef(el: unknown): void {
  editInputEl.value = el instanceof HTMLInputElement ? el : null
  focusInput(editInputEl.value)
}

function onGroupEditInputRef(el: unknown): void {
  groupEditInputEl.value = el instanceof HTMLInputElement ? el : null
  focusInput(groupEditInputEl.value)
}

function onLabelDblClick(id: SpriteId): void {
  editingId.value = id
}

function onGroupLabelDblClick(id: GroupId): void {
  editingGroupId.value = id
}

/** Enter/blur commit; empty or whitespace-only resets to null (id slice). */
function commitRename(id: SpriteId, raw: string): void {
  if (editingId.value !== id) return
  // Renames are deliberate non-command transitions (never undoable) — the
  // shared application rename path the captioning flow also uses.
  void dispatchAction({ type: 'sprite-rename', spriteId: id, name: raw.trim() || null })
  editingId.value = null
}

/** Empty commit keeps the current group name (groups are never unnamed). */
function commitGroupRename(id: GroupId, raw: string): void {
  if (editingGroupId.value !== id) return
  const group = doc.groups.value.find((o) => o.id === id)
  const trimmed = raw.trim()
  void dispatchAction({
    type: 'group-rename',
    groupId: id,
    name: trimmed || group?.name || 'Group',
  })
  editingGroupId.value = null
}

function onRenameKeydown(event: KeyboardEvent, id: SpriteId): void {
  if (event.key === 'Enter') {
    commitRename(id, (event.target as HTMLInputElement).value)
  } else if (event.key === 'Escape') {
    // Cancel without commit; the guard in commitRename/onRenameBlur keeps
    // any blur this unmount may cause from re-committing.
    editingId.value = null
  }
}

function onGroupRenameKeydown(event: KeyboardEvent, id: GroupId): void {
  if (event.key === 'Enter') {
    commitGroupRename(id, (event.target as HTMLInputElement).value)
  } else if (event.key === 'Escape') {
    editingGroupId.value = null
  }
}

function onRenameBlur(event: FocusEvent, id: SpriteId): void {
  commitRename(id, (event.target as HTMLInputElement).value)
}

function onGroupRenameBlur(event: FocusEvent, id: GroupId): void {
  commitGroupRename(id, (event.target as HTMLInputElement).value)
}

// ---------------------------------------------------------------------------
// Manual VLM caption
// ---------------------------------------------------------------------------

const captioningId = ref<SpriteId | null>(null)

function onCaption(id: SpriteId): void {
  if (captioningId.value) return
  captioningId.value = id
  void captionSpriteName(id, { overwrite: true }).finally(() => {
    if (captioningId.value === id) captioningId.value = null
  })
}

// ---------------------------------------------------------------------------
// Drag & drop — block-aware (see the header comment for the semantics)
// ---------------------------------------------------------------------------

type DragPayload =
  | { kind: 'group'; groupId: GroupId }
  | { kind: 'sprite'; spriteId: SpriteId; arrayIndex: number }

const drag = ref<DragPayload | null>(null)

// A row being renamed is not HTML5-draggable (the browser would start a
// reorder drag instead of selecting text), and neither is a row whose
// appearance slider is open (dragging the slider would start a reorder).
function rowDraggable(row: SpriteRow): boolean {
  return editingId.value !== row.sprite.id && openEffect.value?.spriteId !== row.sprite.id
}

function headerDraggable(group: CanvasSpriteGroup): boolean {
  return editingGroupId.value !== group.id
}

function onSpriteDragStart(row: SpriteRow, event: DragEvent): void {
  if (!rowDraggable(row)) {
    event.preventDefault()
    return
  }
  drag.value = { kind: 'sprite', spriteId: row.sprite.id, arrayIndex: row.index }
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function onGroupDragStart(group: CanvasSpriteGroup, event: DragEvent): void {
  if (!headerDraggable(group)) {
    event.preventDefault()
    return
  }
  drag.value = { kind: 'group', groupId: group.id }
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function arrayIndexOf(id: SpriteId): number {
  return doc.sprites.value.findIndex((o) => o.id === id)
}

function onDrop(target: PanelRow): void {
  const payload = drag.value
  drag.value = null
  if (!payload) return

  if (payload.kind === 'group') {
    const targetGroupId = target.kind === 'group' ? target.group.id : (target.group?.id ?? null)
    if (targetGroupId === payload.groupId) return
    // The block's first member lands at the target row's array index.
    const targetIndex = target.kind === 'group' ? target.topIndex : target.index
    void dispatchAction({ type: 'group-reorder-block', groupId: payload.groupId, targetIndex })
    return
  }

  if (target.kind === 'group') {
    if (doc.findGroupOf(payload.spriteId)?.id === target.group.id) {
      // Dropped on its own header → move to the top of its own block:
      // one undoable `reorderSprites` command via the shared slot move.
      const topId = target.group.spriteIds[target.group.spriteIds.length - 1]
      if (topId) {
        void dispatchAction({
          type: 'zorder-move-sprite',
          spriteId: payload.spriteId,
          targetIndex: arrayIndexOf(topId),
        })
      }
      return
    }
    void dispatchAction({
      type: 'group-move-sprites',
      spriteIds: [payload.spriteId],
      targetGroupId: target.group.id,
      targetIndex: target.topIndex,
    })
    return
  }

  // Target is a sprite row.
  const targetSprite = target.sprite
  if (payload.spriteId === targetSprite.id) return
  const sourceGroupId = doc.findGroupOf(payload.spriteId)?.id ?? null
  if (target.group) {
    if (sourceGroupId === target.group.id) {
      // z reorder within the own block: one undoable `reorderSprites`
      // command (the dragged member takes the target row's z slot).
      void dispatchAction({
        type: 'zorder-move-sprite',
        spriteId: payload.spriteId,
        targetIndex: target.index,
      })
    } else {
      void dispatchAction({
        type: 'group-move-sprites',
        spriteIds: [payload.spriteId],
        targetGroupId: target.group.id,
        targetIndex: target.index,
      })
    }
    return
  }
  if (sourceGroupId) {
    // A member dropped onto a loose row (outside any block) ungroups.
    void dispatchAction({
      type: 'group-move-sprites',
      spriteIds: [payload.spriteId],
      targetGroupId: null,
      targetIndex: null,
    })
    return
  }
  // Loose onto loose → group the pair.
  void dispatchAction({ type: 'group-create', spriteIds: [payload.spriteId, targetSprite.id] })
}

function onDropOutside(): void {
  const payload = drag.value
  drag.value = null
  if (!payload || payload.kind !== 'sprite') return
  if (doc.findGroupOf(payload.spriteId)) {
    void dispatchAction({
      type: 'group-move-sprites',
      spriteIds: [payload.spriteId],
      targetGroupId: null,
      targetIndex: null,
    })
  }
}
</script>

<style scoped>
.sprites-panel {
  position: fixed;
  top: 24px;
  right: 24px;
  width: 300px;
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 10;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid #2c2c2c;
}
header h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.header-actions {
  display: flex;
  gap: 4px;
  margin-left: auto;
}
.affordance {
  background: transparent;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ccc;
  cursor: pointer;
  font-size: 10px;
  padding: 2px 5px;
}
.affordance:disabled {
  opacity: 0.4;
  cursor: default;
}
.header-icon {
  background: transparent;
  border: none;
  color: #ccc;
  cursor: pointer;
  display: flex;
  padding: 2px;
}
.header-icon.active {
  color: #4f8cff;
}
ul {
  list-style: none;
  margin: 0;
  padding: 4px;
  overflow-y: auto;
}
li {
  padding: 6px 8px;
  border-radius: 6px;
  cursor: grab;
}
li.selected {
  background: #1f2c4d;
}
li:active {
  cursor: grabbing;
}
.sprite {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  column-gap: 8px;
  margin-bottom: 4px;
  --effect-tab-bg: #2a2d35;
}
.sprite.selected {
  --effect-tab-bg: #2c3a5e;
}
.sprite.grouped {
  padding-left: 28px;
}
.group-header {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  margin-bottom: 4px;
  background: rgba(255, 255, 255, 0.04);
}
.chevron {
  background: transparent;
  border: none;
  color: #ccc;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px 0;
  width: 16px;
}
.count {
  font-size: 10px;
  color: #888;
}
.sprite-body {
  flex: 1;
  min-width: 0;
}
.sprite-title {
  margin-bottom: 4px;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.vis,
.cap,
.del {
  background: transparent;
  border: none;
  color: #ccc;
  cursor: pointer;
  display: flex;
  align-items: center;
  padding: 2px;
}
.vis:hover,
.cap:hover,
.del:hover {
  color: #fff;
}
.cap:disabled {
  opacity: 0.5;
  cursor: progress;
}
.kind {
  flex: none;
  opacity: 0.7;
}
.label {
  flex: 1;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rename {
  flex: 1;
  min-width: 0;
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 1px 4px;
  font: inherit;
  font-size: 12px;
}
.sprite.group-hidden {
  opacity: 0.55;
}
</style>
