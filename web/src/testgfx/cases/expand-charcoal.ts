import type { CaseDefinition } from '../types'

// Expand: a charcoal portrait extended to both sides and below
// (896 × 1216 → 1792 × 1600); hair, clothes, paper and drawing style run
// past the picture's edges and have to continue.
export const expandCharcoal: CaseDefinition = {
  name: 'expand-charcoal',
  fixture: 'expand-charcoal.webp',
  op: 'redraw',
  variant: 'expand',
  expand: { left: 448, top: 0, right: 448, bottom: 384 },
  target: { name: 'portrait' },
  params: {
    prompt:
      'charcoal drawing of an old woman with curly hair and round glasses in a wool cardigan, sitting in an armchair beside a bright window with potted plants, rough charcoal strokes, textured cream paper, monochrome',
    seed: 1207,
    seedMode: 'fixed',
    model: 'kandoo-juggernaut-xl-ragnarok',
  },
}
