import type { CaseDefinition } from '../types'

// Expand with a cropped context: the same charcoal portrait extended to the
// right while the frame crops into its left side and top. The model sees
// only the rest of the portrait, and the result covers only the frame.
export const expandCrop: CaseDefinition = {
  name: 'expand-crop',
  fixture: 'expand-charcoal.webp',
  op: 'redraw',
  variant: 'expand',
  expand: { left: -300, top: -200, right: 448, bottom: 0 },
  target: { name: 'portrait' },
  params: {
    prompt:
      'charcoal drawing of an old woman with curly hair and round glasses in a wool cardigan, sitting in an armchair beside a bright window with potted plants, rough charcoal strokes, textured cream paper, monochrome',
    seed: 1207,
    seedMode: 'fixed',
    model: 'kandoo-juggernaut-xl-ragnarok',
  },
}
