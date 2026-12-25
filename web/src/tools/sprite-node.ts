// tools/sprite-node.ts
//
// Finding a sprite's Konva node: each sprite renders as a group named
// `sprite-<id>`. Shared by the pointer dispatcher (which sprite a hit
// belongs to) and the brush target resolver, without either importing the
// other.

import type Konva from 'konva'
import type { SpriteId } from '@/types/canvas'

/**
 * The sprite a Konva hit belongs to, found by walking up from the hit node
 * to the nearest `sprite-<id>`-named group.
 */
export function walkUpForSpriteId(node: Konva.Node | null): string | null {
  let cur: Konva.Node | null = node
  while (cur) {
    const name = cur.name()
    if (typeof name === 'string' && name.startsWith('sprite-')) {
      return name.slice('sprite-'.length)
    }
    cur = cur.getParent()
  }
  return null
}

/** A sprite's live group node on the stage, or null when it is not rendered. */
export function spriteNode(stage: Konva.Stage, id: SpriteId): Konva.Group | null {
  // Konva's findOne return type does not satisfy `Konva.Group` under
  // exactOptionalPropertyTypes; the class-name selector only matches groups.
  return (stage.findOne(`.sprite-${id}`) as unknown as Konva.Group | null) ?? null
}
