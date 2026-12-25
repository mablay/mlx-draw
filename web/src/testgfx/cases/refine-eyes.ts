import type { CaseDefinition } from '../types'

// Refine: an empty sprite over the eyes of a man in a full-body picture, where
// the eyes are only about 40 pixels apart. The region is redrawn at about one
// megapixel, which adds irises, lashes, brow hairs and skin texture.
export const refineEyes: CaseDefinition = {
  name: 'refine-eyes',
  fixture: 'refine-eyes.webp',
  op: 'redraw',
  target: { name: 'eyes' },
  params: {
    prompt:
      'close up photo of a smiling man, smile lines, eye focus, brown iris, brown eyebrow, coarse skin',
    seed: 356,
    seedMode: 'fixed',
    retainPercent: 70,
    effort: 8,
    paddingPercent: 10,
    autoColor: true,
    model: 'kandoo-juggernaut-xl-ragnarok',
  },
}
