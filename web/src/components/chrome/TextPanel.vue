<!--
  TextPanel.vue — the text tool's panel (@doc docs/frontend/text-boxes.md#the-text-panel),
  anchored bottom-center in the generation panel's slot. Visible while the
  text tool is active.

  With no single text box selected it only says what to do. Otherwise it
  edits the selected box: the text itself (Enter is a line break), font,
  size, colour, bold and italic, horizontal and vertical alignment, and
  Rasterize. A double click on a text box focuses the text field. Typing and size drags preview live through the text draft and
  commit as one history entry after a pause, on blur, or when the box or
  the tool changes; Escape in the text field reverts the uncommitted run.
  Every other control dispatches one `text-edit`. Style choices become the
  style of the next new text box.
-->
<template>
  <aside v-if="visible" class="text-panel" :class="{ 'session-panel-waiting': !sprite }">
    <p v-if="!sprite" class="hint-line">
      Drag on the canvas to place a text box, or click a text box to edit it
      <HotkeyHint id="text-tool" />
    </p>
    <template v-else-if="text">
      <textarea
        ref="textareaRef"
        class="content"
        rows="3"
        spellcheck="false"
        aria-label="Text"
        :value="content"
        @input="onInput"
        @blur="onBlur"
        @keydown.escape.prevent="onEscape"
      />
      <div class="controls">
        <label>
          Font
          <select :value="text.fontId" @change="onFont">
            <option v-for="font in FONT_CATALOGUE" :key="font.id" :value="font.id">
              {{ font.label }}
            </option>
          </select>
        </label>
        <label title="Font size on the canvas">
          Size
          <input
            type="range"
            :min="Math.log(FONT_SIZE_MIN)"
            :max="Math.log(sizeMax)"
            step="0.01"
            :value="Math.log(text.fontSize)"
            @input="onSizeInput"
            @change="onSizeChange"
          />
          <span class="value">{{ worldSize }}</span>
        </label>
        <label title="Text colour">
          Colour
          <input type="color" :value="text.color" @change="onColor" />
        </label>
        <div class="segment" role="group" aria-label="Style">
          <button
            type="button"
            :class="{ on: text.bold }"
            title="Bold"
            aria-label="Bold"
            @click="patch({ bold: !text.bold })"
          >
            <b>B</b>
          </button>
          <button
            type="button"
            :class="{ on: text.italic }"
            title="Italic"
            aria-label="Italic"
            @click="patch({ italic: !text.italic })"
          >
            <i>I</i>
          </button>
        </div>
        <div class="segment" role="group" aria-label="Horizontal alignment">
          <button
            v-for="option in ALIGNS"
            :key="option.id"
            type="button"
            :class="{ on: text.align === option.id }"
            :title="option.title"
            @click="patch({ align: option.id })"
          >
            {{ option.label }}
          </button>
        </div>
        <div class="segment" role="group" aria-label="Vertical alignment">
          <button
            v-for="option in VERTICAL_ALIGNS"
            :key="option.id"
            type="button"
            :class="{ on: text.verticalAlign === option.id }"
            :title="option.title"
            @click="patch({ verticalAlign: option.id })"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
      <div class="actions">
        <span class="hint">Enter adds a line · text past the box is cut off</span>
        <button
          type="button"
          title="Turn the text into plain pixels you can paint on (undo brings the text back)"
          @click="rasterize"
        >
          Rasterize
        </button>
      </div>
    </template>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { dispatchAction } from '@/application/actions'
import { FONT_CATALOGUE } from '@/canvas/fonts'
import { applyTextPatch, clampFontSize, FONT_SIZE_MAX, FONT_SIZE_MIN } from '@/canvas/text'
import { useDocumentReader } from '@/composables/useDocumentReader'
import { useSessionState } from '@/composables/useSessionState'
import { useTextDraft } from '@/composables/useTextDraft'
import { useTextEditRequest } from '@/composables/useTextEditRequest'
import { useUiPrefs, type TextStyle } from '@/composables/useUiPrefs'
import type { SpriteId, SpriteText, TextAlign, TextVerticalAlign } from '@/types/canvas'
import type { SpriteTextPatch } from '@/types/action'
import HotkeyHint from './HotkeyHint.vue'

/** Pause in typing after which the run is committed as one history entry. */
const TYPING_COMMIT_MS = 800

const ALIGNS: { id: TextAlign; label: string; title: string }[] = [
  { id: 'left', label: 'Left', title: 'Align left' },
  { id: 'center', label: 'Centre', title: 'Centre' },
  { id: 'right', label: 'Right', title: 'Align right' },
]
const VERTICAL_ALIGNS: { id: TextVerticalAlign; label: string; title: string }[] = [
  { id: 'top', label: 'Top', title: 'Align to the top' },
  { id: 'middle', label: 'Middle', title: 'Centre vertically' },
  { id: 'bottom', label: 'Bottom', title: 'Align to the bottom' },
]

const doc = useDocumentReader()
const session = useSessionState()
const prefs = useUiPrefs()
const draft = useTextDraft()

const visible = computed(() => session.activeTool.value === 'text')

/** The one selected text box, or null. */
const sprite = computed(() => {
  const ids = [...session.selectedSpriteIds.value]
  if (ids.length !== 1) return null
  const found = doc.sprites.value.find((o) => o.id === ids[0])
  return found?.text && found.status.kind === 'idle' ? found : null
})
const text = computed<SpriteText | null>(() => sprite.value?.text ?? null)

/** Screen-independent size: the font size in world units, after any stretch. */
const worldSize = computed(() => {
  const s = sprite.value
  if (!s?.text) return ''
  return String(Math.round(s.text.fontSize * Math.abs(s.transform.scaleY) * 10) / 10)
})
const sizeMax = computed(() =>
  Math.max(FONT_SIZE_MIN * 2, Math.min(FONT_SIZE_MAX, (sprite.value?.content.height ?? 0) * 2)),
)

// The textarea's value: local while typing so the caret never jumps, and
// re-read from the document whenever the box or its committed text changes.
const content = ref('')
const textareaRef = ref<HTMLTextAreaElement | null>(null)
let typingTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => [sprite.value?.id, text.value?.content] as const,
  ([, next]) => {
    if (document.activeElement === textareaRef.value && draft.spriteId.value) return
    content.value = next ?? ''
  },
  { immediate: true },
)

// A different box or leaving the tool ends the run on the previous box.
watch(
  () => sprite.value?.id ?? null,
  (_next, previous: SpriteId | null) => {
    if (previous) flushDraft()
  },
)
watch(visible, (now) => {
  if (!now) flushDraft()
})

// A double click on a text box: focus the field, caret at the end. The
// panel may only be mounting now, so wait for the render first.
watch(
  () => useTextEditRequest().request.value,
  async (request) => {
    if (!request) return
    await nextTick()
    const field = textareaRef.value
    if (!field || sprite.value?.id !== request.spriteId) return
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  },
  { flush: 'post' },
)

function clearTypingTimer(): void {
  if (typingTimer !== null) clearTimeout(typingTimer)
  typingTimer = null
}

function flushDraft(): void {
  clearTypingTimer()
  void draft.commit()
}

function onInput(event: Event): void {
  const s = sprite.value
  if (!s?.text) return
  content.value = (event.target as HTMLTextAreaElement).value
  void draft.preview(s.id, { ...s.text, content: content.value })
  clearTypingTimer()
  typingTimer = setTimeout(flushDraft, TYPING_COMMIT_MS)
}

function onBlur(): void {
  flushDraft()
}

function onEscape(): void {
  clearTypingTimer()
  draft.cancel()
  content.value = text.value?.content ?? ''
  textareaRef.value?.blur()
}

/** One `text-edit`; style fields also become the next new box's style. */
function patch(fields: SpriteTextPatch): void {
  const s = sprite.value
  if (!s) return
  const style: Partial<TextStyle> = {}
  for (const key of ['fontId', 'color', 'bold', 'italic', 'align', 'verticalAlign'] as const) {
    const value = fields[key]
    if (value !== undefined) Object.assign(style, { [key]: value })
  }
  if (Object.keys(style).length > 0)
    prefs.lastTextStyle.value = { ...prefs.lastTextStyle.value, ...style }
  clearTypingTimer()
  void dispatchAction({ type: 'text-edit', spriteId: s.id, text: fields })
}

function onFont(event: Event): void {
  patch({ fontId: (event.target as HTMLSelectElement).value })
}

function onColor(event: Event): void {
  patch({ color: (event.target as HTMLInputElement).value })
}

function sizeFrom(event: Event): number {
  return clampFontSize(Math.round(Math.exp(Number((event.target as HTMLInputElement).value))))
}

function onSizeInput(event: Event): void {
  const s = sprite.value
  if (!s?.text) return
  void draft.preview(s.id, applyTextPatch(s.text, { fontSize: sizeFrom(event) }))
}

function onSizeChange(): void {
  flushDraft()
}

function rasterize(): void {
  const s = sprite.value
  if (!s) return
  clearTypingTimer()
  void dispatchAction({ type: 'text-rasterize', spriteId: s.id })
}

onBeforeUnmount(flushDraft)
</script>

<style scoped>
.text-panel {
  position: fixed;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  width: min(720px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: rgba(20, 20, 20, 0.92);
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 10;
  color: #ddd;
  font-size: 12px;
}
.hint-line {
  margin: 0;
  color: #bbb;
}
.content {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 48px;
  background: #111;
  color: #eee;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  padding: 6px 8px;
  font: inherit;
  font-size: 13px;
}
.content:focus {
  outline: none;
  border-color: #2f5cff;
}
.controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
.controls label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #bbb;
}
.controls select {
  background: #1a1a1a;
  color: #ddd;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  padding: 3px 6px;
  font: inherit;
}
.controls input[type='range'] {
  width: 110px;
}
.controls input[type='color'] {
  width: 28px;
  height: 22px;
  padding: 0;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  background: none;
}
.value {
  min-width: 3em;
  color: #999;
  font-variant-numeric: tabular-nums;
}
.segment {
  display: flex;
}
.segment button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-left: none;
  color: #bbb;
  padding: 4px 9px;
  font: inherit;
  cursor: pointer;
}
.segment button:first-child {
  border-left: 1px solid #2c2c2c;
  border-radius: 6px 0 0 6px;
}
.segment button:last-child {
  border-radius: 0 6px 6px 0;
}
.segment button.on {
  background: #2f5cff;
  border-color: #2f5cff;
  color: white;
}
.actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.hint {
  margin-right: auto;
  color: #888;
}
.actions button {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  color: #ddd;
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}
.actions button:focus-visible,
.segment button:focus-visible {
  outline: none;
  border-color: #2f5cff;
  box-shadow: 0 0 0 1px #2f5cff;
}
</style>
