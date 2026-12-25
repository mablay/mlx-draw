import type { CaseDefinition } from '../types'

// Replace: an empty sprite over the portrait whose alpha mask holds the
// blazer, selected with Magic Mask; the blazer is drawn anew in another
// material, the shirt and the hair stay.
export const replaceBlazer: CaseDefinition = {
  name: 'replace-blazer',
  fixture: 'replace-blazer.webp',
  op: 'redraw',
  variant: 'replace',
  target: { name: 'blazer-mask' },
  params: {
    prompt:
      'studio photo of a woman wearing an emerald green crushed velvet blazer over a light blue shirt, shiny velvet fabric, plain light blue wall',
    seed: 1207,
    seedMode: 'fixed',
    model: 'kandoo-juggernaut-xl-ragnarok',
  },
}
