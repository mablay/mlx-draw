// src/selfchecks/merge.spec.ts
//
// Dev-only self-check for the ⌘E / ⌘⇧E merge-selected hotkeys.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Runs against the real stores and the real hotkey bindings. It snapshots
// and restores everything it touches and clears the live scene so only
// fixture sprites take part. Asserts: availability gating (two visible
// non-pending sprites needed), the merged sprite's smallest-rect transform
// and ~1MP size-contract raster, pixel content of the merged sources (and
// that an unselected neighbor is not baked in), deletion of the sources vs.
// the shift variant keeping them, the merged sprite becoming the only
// selection, and the undo/redo round-trip.

import { createCanvasSpriteTriplet } from '@/canvas/sprite'
import { identityTransform } from '@/canvas/geometry'
import type { CanvasSprite, SpriteId } from '@/types/canvas'
import type { HotkeyBinding, HotkeyId } from '@/types/hotkey'
import { hotkeyBindings } from '@/hotkeys/registry'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function findBinding(id: HotkeyId): HotkeyBinding {
  const binding = hotkeyBindings.find((b) => b.id === id)
  if (!binding) throw new Error(`hotkey binding not found in registry: ${id}`)
  return binding
}

let counter = 0

function makeSprite(
  label: string,
  x: number,
  y: number,
  size: number,
  fill: string,
  status: CanvasSprite['status'] = { kind: 'idle' },
): CanvasSprite {
  const triplet = createCanvasSpriteTriplet(size, size)
  triplet.content.ctx.fillStyle = fill
  triplet.content.ctx.fillRect(0, 0, size, size)
  triplet.composite.ctx.drawImage(triplet.content.canvas, 0, 0)
  counter++
  return {
    id: `merge-spec-${label}-${counter}` as SpriteId,
    name: null,
    content: triplet.content,
    mask: triplet.mask,
    composite: triplet.composite,
    transform: { ...identityTransform(), x, y },
    opacity: 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status,
    provenance: null,
  }
}

export async function runMergeSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((g) => ({ ...g, spriteIds: [...g.spriteIds] }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  async function assert(name: string, fn: () => void): Promise<void> {
    try {
      fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: error instanceof Error ? error.message : String(error),
        expected: 'pass',
      })
    }
  }

  const ids = (): string[] => doc.sprites.value.map((s) => String(s.id))
  const selected = (): string[] => [...session.selectedSpriteIds.value].map(String).sort()

  try {
    doc.sprites.value.length = 0
    doc.groups.value.length = 0

    await assert('gates: needs two visible, non-pending selected sprites', () => {
      const merge = findBinding('merge-selected')
      const a = makeSprite('g-a', 0, 0, 100, '#ff0000')
      const b = makeSprite('g-b', 0, 0, 100, '#00ff00')
      const pending = makeSprite('g-p', 0, 0, 100, '#0000ff', {
        kind: 'pending',
        jobId: 'job' as never,
      })
      doc.addSprite(a)
      doc.addSprite(b)
      doc.addSprite(pending)
      session.replaceSelection([a.id])
      expectEq(merge.available(), false, 'single sprite')
      session.replaceSelection([a.id, pending.id])
      expectEq(merge.available(), false, 'one idle + one pending')
      session.replaceSelection([a.id, b.id])
      expectEq(merge.available(), true, 'two idle sprites')
      expectEq(findBinding('merge-selected-keep').available(), true, 'keep variant too')
      doc.sprites.value.length = 0
    })

    await assert('merge: smallest rect, ~1MP raster, only selected pixels, sources deleted', () => {
      const red = makeSprite('red', 0, 0, 100, '#ff0000')
      const blue = makeSprite('blue', 300, 100, 100, '#0000ff')
      const neighbor = makeSprite('neighbor', 150, 50, 100, '#00ff00')
      doc.addSprite(red)
      doc.addSprite(neighbor)
      doc.addSprite(blue)
      session.replaceSelection([red.id, blue.id])
      findBinding('merge-selected').run({ event: new KeyboardEvent('keydown') })

      expectEq(ids().includes(String(red.id)), false, 'red deleted')
      expectEq(ids().includes(String(blue.id)), false, 'blue deleted')
      expectEq(ids().includes(String(neighbor.id)), true, 'unselected neighbor stays')
      const [mergedId] = [...session.selectedSpriteIds.value]
      const merged = doc.sprites.value.find((s) => s.id === mergedId)
      if (!merged) throw new Error('merged sprite missing')
      expectEq(selected(), [String(merged.id)], 'only the merged sprite is selected')
      expectEq(merged.status.kind, 'idle', 'idle')

      const t = merged.transform
      expectEq([t.x, t.y, t.rotation], [0, 0, 0], 'origin at rect corner')
      expectEq(
        [Math.round(merged.content.width * t.scaleX), Math.round(merged.content.height * t.scaleY)],
        [400, 200],
        'covers the 400×200 union rect',
      )
      const mp = (merged.content.width * merged.content.height) / (1024 * 1024)
      expectEq(mp > 0.9 && mp < 1.1, true, `~1MP raster (got ${mp.toFixed(3)})`)
      expectEq(merged.content.width % 64, 0, 'width /64-aligned')
      expectEq(merged.content.height % 64, 0, 'height /64-aligned')

      const px = (wx: number, wy: number): number[] => {
        const x = Math.floor(wx / t.scaleX)
        const y = Math.floor(wy / t.scaleY)
        return [...merged.content.ctx.getImageData(x, y, 1, 1).data]
      }
      expectEq(px(50, 50), [255, 0, 0, 255], 'red source rastered')
      expectEq(px(350, 150), [0, 0, 255, 255], 'blue source rastered')
      expectEq(px(200, 75)[3], 0, 'neighbor not baked into the gap')
      expectEq(px(375, 25)[3], 0, 'uncovered corner stays transparent')

      stack.undo()
      expectEq(
        ids(),
        [String(red.id), String(neighbor.id), String(blue.id)],
        'undo restores z-order',
      )
      expectEq(selected(), [String(red.id), String(blue.id)].sort(), 'undo reselects sources')
      stack.redo()
      expectEq(ids().length, 2, 'redo deletes sources again')
      expectEq(selected().length, 1, 'redo selects merged sprite')
      doc.sprites.value.length = 0
    })

    await assert('merge with shift keeps the sources and selects only the merged sprite', () => {
      const a = makeSprite('k-a', 0, 0, 64, '#ff0000')
      const b = makeSprite('k-b', 64, 0, 64, '#00ff00')
      doc.addSprite(a)
      doc.addSprite(b)
      session.replaceSelection([a.id, b.id])
      findBinding('merge-selected-keep').run({ event: new KeyboardEvent('keydown') })
      expectEq(doc.sprites.value.length, 3, 'sources kept plus merged')
      expectEq(ids().slice(0, 2), [String(a.id), String(b.id)], 'sources untouched')
      expectEq(selected().length, 1, 'one selected')
      expectEq(selected().includes(String(a.id)), false, 'selection is not a source')
      stack.undo()
      expectEq(ids(), [String(a.id), String(b.id)], 'undo removes merged sprite')
      doc.sprites.value.length = 0
    })
  } finally {
    doc.sprites.value.length = 0
    doc.sprites.value.push(...spritesSnapshot)
    doc.groups.value.length = 0
    doc.groups.value.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    const u = stack.stack.value.undoable
    u.length = 0
    u.push(...undoableSnapshot)
    const r = stack.stack.value.redoable
    r.length = 0
    r.push(...redoableSnapshot)
  }

  for (const r of results)
    console.log(`[merge] ${r.pass ? 'PASS' : 'FAIL'} ${r.name} — ${r.actual}`)
  return results
}
