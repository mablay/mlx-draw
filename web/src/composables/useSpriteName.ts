// composables/useSpriteName.ts
//
// Shared auto/manual caption helper: asks the local VLM for a
// short caption of a sprite's `composite` (the sprite itself, not the
// scene) and writes it as the sprite's `name`. Auto-caption (generation
// completion) and the manual ✨ button both funnel through here:
//
//  - `overwrite: false` (auto) only fills a null name — a user rename is
//    never clobbered, checked both before the request and again after the
//    ~1s await (the user may rename mid-flight).
//  - `overwrite: true` (manual ✨) always overwrites.
//
// The post-await re-resolution also guards against the sprite being deleted
// while the request is in flight. Failures surface as one toast and resolve
// to a structured outcome — never a throw to the caller.

import type { SpriteId } from '@/types/canvas'
import type { CaptionOutcome } from '@/types/action'
import { applySpriteRename } from '@/application/rename'
import { useDocumentStore } from './useDocumentStore'
import { featureStatus, offerCaptionsOnce, requireFeature } from './useFeatures'
import { useToastStore } from './useToastStore'
import { captionImage } from '@/vlm/vlmClient'

export async function captionSpriteName(
  id: SpriteId,
  opts: { overwrite?: boolean } = {},
): Promise<CaptionOutcome> {
  const doc = useDocumentStore()
  const overwrite = opts.overwrite ?? false

  // Pre-await guard: skip work entirely for missing/pending sprites and for
  // anything already named when a non-overwriting caption was requested.
  const sprite = doc.sprites.value.find((o) => o.id === id)
  if (!sprite) return { outcome: 'skipped', reason: 'sprite not found' }
  if (sprite.status.kind === 'pending') return { outcome: 'skipped', reason: 'sprite pending' }
  if (!overwrite && sprite.name != null) return { outcome: 'skipped', reason: 'already named' }

  // Captions need an opt-in model. The ✨ button asks for it every time; the
  // automatic caption offers it once and otherwise leaves the name empty.
  const captions = featureStatus('captions')
  if (captions !== 'ready' && captions !== 'unknown') {
    if (overwrite) requireFeature('captions')
    else offerCaptionsOnce()
    return { outcome: 'skipped', reason: 'captions are not enabled' }
  }

  const dataUrl = sprite.composite.canvas.toDataURL('image/png')

  try {
    const caption = await captionImage(dataUrl, 'short')
    // Post-await guard: the sprite may have been deleted mid-flight, and a
    // non-overwriting caption must not clobber a rename made while waiting.
    const target = doc.sprites.value.find((o) => o.id === id)
    if (!target) return { outcome: 'skipped', reason: 'sprite deleted mid-flight' }
    if (!overwrite && target.name != null) {
      return { outcome: 'skipped', reason: 'sprite renamed mid-flight' }
    }
    // Through the shared rename transition — the same non-command path the
    // inline rename uses, not a direct store write.
    const name = caption.trim()
    applySpriteRename(id, name)
    return { outcome: 'applied', name }
  } catch {
    useToastStore().push('Caption failed', 'error')
    return { outcome: 'failed', reason: 'caption request failed' }
  }
}
