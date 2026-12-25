// src/selfchecks/brush-target.spec.ts
//
// Which sprite a brush press paints on (tools/brush-hover.ts
// `brushSpriteAt`): without a selection the sprite hit under the pointer;
// with a selection never an unselected sprite — the topmost selected sprite
// containing the pointer, the one selected sprite beside it, nothing beside
// several, and never a hidden one.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).

import Konva from 'konva'
import { assembleSprite, createCanvasSpriteTriplet } from '@/canvas/sprite'
import { brushSpriteAt } from '@/tools/brush-hover'
import type { CanvasSprite, SpriteId, Transform, Vector2 } from '@/types/canvas'
import type { CheckResult } from './brush-coords.spec'

const SIZE = 100

function makeSprite(id: string, transform: Transform, visible = true): CanvasSprite {
  return assembleSprite(createCanvasSpriteTriplet(SIZE, SIZE), {
    id: id as SpriteId,
    name: id,
    transform,
    opacity: 1,
    visible,
    status: { kind: 'idle' },
    provenance: null,
  })
}

const at = (x: number, y: number): Transform => ({ x, y, scaleX: 1, scaleY: 1, rotation: 0 })

export function runBrushTargetSelfCheck(): CheckResult[] {
  // z-order, bottom first: `low` at 0..100, `high` overlapping it at
  // 50..150, `hidden` at 300..400, `scaled` (2×) covering 0..200 × 200..400.
  const sprites = [
    makeSprite('low', at(0, 0)),
    makeSprite('high', at(50, 0)),
    makeSprite('hidden', at(300, 0), false),
    makeSprite('scaled', { x: 0, y: 200, scaleX: 2, scaleY: 2, rotation: 0 }),
  ]
  const stage = new Konva.Stage({
    container: document.createElement('div'),
    width: 512,
    height: 512,
  })
  const results: CheckResult[] = []
  try {
    const layer = new Konva.Layer()
    stage.add(layer)
    for (const sprite of sprites) {
      const { x, y, scaleX, scaleY } = sprite.transform
      const group = new Konva.Group({
        name: `sprite-${sprite.id}`,
        x,
        y,
        scaleX,
        scaleY,
        visible: sprite.visible,
      })
      group.add(new Konva.Rect({ width: SIZE, height: SIZE, fill: '#888' }))
      layer.add(group)
    }
    layer.draw()

    function check(name: string, point: Vector2, selected: string[], expected: string | null) {
      const ids = new Set(selected as SpriteId[])
      const actual = brushSpriteAt(stage, point, sprites, ids)?.sprite.id ?? null
      results.push({
        name,
        pass: actual === expected,
        actual: String(actual),
        expected: String(expected),
      })
    }

    check('no selection: topmost hit', { x: 75, y: 50 }, [], 'high')
    check('no selection: empty canvas paints nothing', { x: 250, y: 50 }, [], null)
    check('selected sprite under an unselected one wins', { x: 75, y: 50 }, ['low'], 'low')
    check('press on a neighbour paints the one selected sprite', { x: 125, y: 50 }, ['low'], 'low')
    check('press on empty canvas paints the one selected sprite', { x: 250, y: 50 }, ['low'], 'low')
    check(
      'several selected: topmost containing the pointer',
      { x: 75, y: 50 },
      ['low', 'high'],
      'high',
    )
    check(
      'several selected: the only one containing the pointer',
      { x: 25, y: 50 },
      ['low', 'high'],
      'low',
    )
    check('several selected: beside all paints nothing', { x: 250, y: 50 }, ['low', 'high'], null)
    check('hidden selected sprite is never painted', { x: 350, y: 50 }, ['hidden'], null)
    check(
      'containment follows the sprite transform',
      { x: 150, y: 350 },
      ['low', 'scaled'],
      'scaled',
    )
  } finally {
    stage.destroy()
  }
  return results
}
