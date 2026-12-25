// composables/useTextEditRequest.ts
//
// A request to type into a text box: a double click on a text box raises
// it, and the Text panel answers by focusing its text field with the caret
// at the end (@doc docs/frontend/text-boxes.md#the-text-tool). Session
// state only; each request carries a fresh sequence number so a second
// double click on the same box focuses the field again.

import { shallowRef } from 'vue'
import type { SpriteId } from '@/types/canvas'

const request = shallowRef<{ spriteId: SpriteId; sequence: number } | null>(null)
let sequence = 0

export function useTextEditRequest() {
  function requestTextEdit(spriteId: SpriteId): void {
    sequence += 1
    request.value = { spriteId, sequence }
  }
  return { request, requestTextEdit }
}
