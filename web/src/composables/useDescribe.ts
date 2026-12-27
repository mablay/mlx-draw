// composables/useDescribe.ts
//
// The one Describe request of the Generation Panel: asks the VLM for a
// prompt and holds the request's state outside the panel, so the cancel
// hotkey can stop it. A cancelled or failed request answers null and leaves
// the prompt to its caller unchanged; only a failure shows a notice.

import { ref } from 'vue'
import { describeImage } from '@/vlm/vlmClient'
import {
  EXPAND_LIGHT_QUESTION,
  EXPAND_MEDIUM_QUESTION,
  expandDescribePrompt,
} from '@/vlm/expandDescribe'
import { useToastStore } from './useToastStore'

const describing = ref(false)
let controller: AbortController | null = null

/** Two closed questions whose matched answers start an Expand prompt. */
async function askForExpand(image: string, signal: AbortSignal): Promise<string | null> {
  const medium = await describeImage(image, EXPAND_MEDIUM_QUESTION, signal)
  signal.throwIfAborted()
  const light = await describeImage(image, EXPAND_LIGHT_QUESTION, signal)
  const prompt = expandDescribePrompt(medium, light)
  if (prompt === null && !signal.aborted) {
    useToastStore().push('Describe found no medium or light it could name', 'info')
  }
  return prompt
}

/** The prompt for `image` (a data URL), or null when there is none to use. */
async function describe(image: string, forExpand: boolean): Promise<string | null> {
  if (controller) return null
  const own = new AbortController()
  controller = own
  describing.value = true
  try {
    const prompt = forExpand
      ? await askForExpand(image, own.signal)
      : await describeImage(image, undefined, own.signal)
    return own.signal.aborted ? null : prompt
  } catch {
    if (!own.signal.aborted) useToastStore().push('Description failed', 'error')
    return null
  } finally {
    if (controller === own) {
      controller = null
      describing.value = false
    }
  }
}

/** Stop the running request, if any; the panel is free again at once. */
function cancelDescribe(): void {
  if (!controller) return
  controller.abort()
  controller = null
  describing.value = false
  useToastStore().push('Describe cancelled', 'info')
}

export function useDescribe() {
  return { describing, describe, cancelDescribe }
}
