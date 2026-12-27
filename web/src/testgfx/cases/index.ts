// src/testgfx/cases/index.ts
//
// Case registry: imports every case module and exports CASES[]. Adding a
// regression case = drop a module in this folder and add it to the list
// below. Cases run serially through the Playwright spec (e2e/testgfx.spec.ts)
// against the live app + backend.

import type { CaseDefinition } from '../types'
import { blendArmchair } from './blend-armchair'
import { expandCharcoal } from './expand-charcoal'
import { expandCrop } from './expand-crop'
import { refineEyes } from './refine-eyes'
import { replaceBlazer } from './replace-blazer'

export const CASES: CaseDefinition[] = [
  refineEyes,
  replaceBlazer,
  blendArmchair,
  expandCharcoal,
  expandCrop,
]
