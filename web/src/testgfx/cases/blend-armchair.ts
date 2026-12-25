import type { CaseDefinition } from '../types'

// Blend: a reading woman, cut out of one illustration with Magic Mask and
// rotated onto the armchair of another. The band along her outline is drawn
// anew, which settles her into the cushions and adds contact shadows. The
// rotated crop reaches past the edge of the room.
export const blendArmchair: CaseDefinition = {
  name: 'blend-armchair',
  fixture: 'blend-armchair.webp',
  op: 'redraw',
  variant: 'blend',
  target: { name: 'girl reading a book' },
  params: {
    prompt:
      'woman sitting on a brown soft leather armchair, reading a book, feet on a side table, warm light, brown boots, jeans, leather jacket',
    seed: 380,
    seedMode: 'fixed',
    model: 'kandoo-juggernaut-xl-ragnarok',
  },
}
