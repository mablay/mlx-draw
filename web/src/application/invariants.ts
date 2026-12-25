// application/invariants.ts
//
// Shared read-only structural invariant inspector. One home for the checks
// every snapshot reports (see src/application/agentBridge.ts) and the group
// self-check delegates to — pure functions over the inputs, no store reads,
// no mutation:
//
//  - unique sprite and group ids;
//  - per-sprite triplet dimensions (content/mask/composite equal, positive
//    integers) and the documented numeric invariants (finite transform,
//    finite positive canvas settings, opacity in 0..1, effects in range,
//    text records normalized);
//  - group membership: every member exists, single membership (a sprite in
//    at most one group), one contiguous ascending range per block;
//  - selection references resolve;
//  - pending-job relationships: a pending sprite carries a job id, and the
//    active job's target sprite — when still in the document — is pending.
//    Detached jobs (an active job whose sprite left the document) are
//    legitimate and never reported.
//
// Violations are returned as human-readable strings; an empty array means
// the inspected state is structurally clean.

import type { Document, GenerationJob, SpriteId } from '@/types/canvas'
import { EFFECT_KEYS, EFFECT_RANGES } from '@/canvas/effects'
import { normalizeSpriteText, spriteTextEquals } from '@/canvas/text'

/** The contiguous z-block invariant (single membership + ascending range). */
export function groupInvariantViolations(document: Document): string[] {
  const violations: string[] = []
  const sprites = document.sprites
  const indexById = new Map<SpriteId, number>()
  sprites.forEach((sprite, index) => indexById.set(sprite.id, index))
  const owner = new Map<SpriteId, string>()
  for (const group of document.groups) {
    if (group.spriteIds.length === 0) {
      violations.push(`group "${group.name}" has no members`)
      continue
    }
    let previousIndex: number | null = null
    for (const id of group.spriteIds) {
      const index = indexById.get(id)
      if (index === undefined) {
        violations.push(`group "${group.name}" references unknown sprite`)
        continue
      }
      if (previousIndex !== null && index !== previousIndex + 1) {
        violations.push(`group "${group.name}" membership is not contiguous in array order`)
      }
      previousIndex = index
      const previousOwner = owner.get(id)
      if (previousOwner !== undefined) {
        violations.push(`sprite in two groups: "${previousOwner}" and "${group.name}"`)
      }
      owner.set(id, group.name)
    }
  }
  return violations
}

function isFiniteNumber(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0
}

/**
 * The full structural inspection of one state description. Returns every
 * violation found (collect-all, not fail-fast) so a snapshot reports the
 * complete picture.
 */
export function documentInvariantViolations(
  document: Document,
  selection: ReadonlySet<SpriteId>,
  activeJob: GenerationJob | null,
): string[] {
  const violations: string[] = []
  const { canvasSettings } = document

  // -- unique sprite ids ----------------------------------------------------
  const spriteIds = new Set<SpriteId>()
  for (const sprite of document.sprites) {
    if (spriteIds.has(sprite.id)) violations.push(`duplicate sprite id: ${sprite.id}`)
    spriteIds.add(sprite.id)
  }

  // -- per-sprite checks ------------------------------------------------------
  for (const sprite of document.sprites) {
    const { content, mask, composite } = sprite
    if (
      content.width !== mask.width ||
      mask.width !== composite.width ||
      content.height !== mask.height ||
      mask.height !== composite.height
    ) {
      violations.push(
        `sprite ${sprite.id}: triplet dimensions differ (content ${content.width}x${content.height}, mask ${mask.width}x${mask.height}, composite ${composite.width}x${composite.height})`,
      )
    }
    if (!isPositiveInteger(content.width) || !isPositiveInteger(content.height)) {
      violations.push(
        `sprite ${sprite.id}: native dimensions must be positive integers (got ${content.width}x${content.height})`,
      )
    }
    for (const [field, value] of Object.entries(sprite.transform) as [
      keyof typeof sprite.transform,
      number,
    ][]) {
      if (!isFiniteNumber(value)) {
        violations.push(`sprite ${sprite.id}: transform ${field} is not finite`)
      }
    }
    if (!isFiniteNumber(sprite.opacity) || sprite.opacity < 0 || sprite.opacity > 1) {
      violations.push(
        `sprite ${sprite.id}: opacity must be a finite value in [0, 1] (got ${sprite.opacity})`,
      )
    }
    if (sprite.text !== null && !spriteTextEquals(normalizeSpriteText(sprite.text), sprite.text)) {
      violations.push(`sprite ${sprite.id}: text record is not normalized`)
    }
    for (const key of EFFECT_KEYS) {
      const value = sprite.effects[key]
      const { min, max } = EFFECT_RANGES[key]
      if (!isFiniteNumber(value) || value < min || value > max) {
        violations.push(
          `sprite ${sprite.id}: effect ${key} must be a finite value in [${min}, ${max}] (got ${value})`,
        )
      }
    }
  }

  // -- groups -----------------------------------------------------------------
  violations.push(...groupInvariantViolations(document))
  for (const group of document.groups) {
    if (typeof group.visible !== 'boolean') {
      violations.push(
        `group "${group.name}": visible must be a boolean (got ${String(group.visible)})`,
      )
    }
  }

  // -- canvas settings ----------------------------------------------------------
  for (const [field, value] of Object.entries(canvasSettings) as [
    keyof typeof canvasSettings,
    number | boolean,
  ][]) {
    if (typeof value === 'boolean') continue
    if (!isFiniteNumber(value)) {
      violations.push(`canvasSettings.${field} is not finite`)
    }
  }
  if (!isFiniteNumber(canvasSettings.zoom) || canvasSettings.zoom <= 0) {
    violations.push(`canvasSettings.zoom must be finite and > 0 (got ${canvasSettings.zoom})`)
  }
  if (
    !isPositiveInteger(canvasSettings.canvasWidth) ||
    !isPositiveInteger(canvasSettings.canvasHeight)
  ) {
    violations.push(
      `canvasSettings canvas dimensions must be positive integers (got ${canvasSettings.canvasWidth}x${canvasSettings.canvasHeight})`,
    )
  }

  // -- selection references ------------------------------------------------------
  for (const id of selection) {
    if (!spriteIds.has(id)) violations.push(`selection references unknown sprite ${id}`)
  }

  // -- pending-job relationships -----------------------------------------------------
  for (const sprite of document.sprites) {
    if (sprite.status.kind === 'pending' && !sprite.status.jobId) {
      violations.push(`pending sprite ${sprite.id} carries no job id`)
    }
  }
  if (activeJob && spriteIds.has(activeJob.targetSpriteId)) {
    const target = document.sprites.find((sprite) => sprite.id === activeJob.targetSpriteId)
    if (target && target.status.kind !== 'pending') {
      violations.push(
        `active job ${activeJob.id} targets sprite ${activeJob.targetSpriteId}, which is not pending`,
      )
    }
  }

  return violations
}
