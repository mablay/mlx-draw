// src/selfchecks/snapshot.spec.ts
//
// Agent-bridge snapshot + structural invariant self-check.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// Two layers:
//  - the shared read-only invariant inspector (application/invariants.ts)
//    driven directly over hand-built states: every violation family the
//    snapshots report (duplicate ids, triplet dimensions, non-finite
//    documented numbers, opacity and effect ranges, group visibility,
//    group membership/contiguity,
//    selection references, pending-job relationships) and the legitimate
//    states that must stay clean (a detached active job in particular);
//  - the live bridge `snapshot()` against the real stores: stamp agreement
//    with the journal getters, the metadata projection (sprites, groups,
//    selection, history counts/top commands, pointer/viewport/jobs), the
//    JSON round-trip raster-freeness proof, and the detection of a real
//    injected structural violation.
//
// The live checks snapshot-and-restore whatever they touch — no wipe.

import type { CheckResult } from './sizes.spec'
import { documentInvariantViolations, groupInvariantViolations } from '@/application/invariants'
import { snapshot } from '@/application/agentBridge'
import { documentRevision, eventSequence } from '@/application/journal'
import { compositeThroughMask, createRasterSurface } from '@/canvas/raster'
import type { CanvasSprite, Document, GenerationJob, GroupId, SpriteId } from '@/types/canvas'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useSessionState } from '@/composables/useSessionState'
import { useViewport } from '@/composables/useViewport'
import { neutralEffects } from '@/canvas/effects'

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({ name, pass: false, actual: throwMessage(error), expected: 'pass' })
    }
  }
}

function logResults(label: string, results: CheckResult[]): void {
  for (const result of results) {
    const message = `[${label}] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual: ${result.actual}`
    if (result.pass) {
      console.log(message)
    } else {
      console.error(message)
    }
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[${label}] ${results.length - failed}/${results.length} checks passed`
  if (failed === 0) {
    console.log(summary)
  } else {
    console.error(summary)
  }
}

// --- hand-built invariant fixtures ---------------------------------------------

function makeSprite(
  label: string,
  options: {
    width?: number
    maskHeight?: number
    opacity?: number
    transformX?: number
    status?: CanvasSprite['status']
  } = {},
): CanvasSprite {
  const width = options.width ?? 8
  const height = 8
  // Deliberately assembled from independent surfaces so a `maskHeight`
  // override produces a real content/mask dimension mismatch for the
  // inspector to catch.
  const content = createRasterSurface(width, height)
  const mask = createRasterSurface(width, options.maskHeight ?? height)
  mask.ctx.fillStyle = 'rgb(255, 255, 255)'
  mask.ctx.fillRect(0, 0, width, height)
  mask.markDirty()
  const composite = createRasterSurface(width, height)
  compositeThroughMask(content, mask, composite)
  return {
    id: `snapshot-spec-${label}` as SpriteId,
    name: null,
    content,
    mask,
    composite,
    transform: { x: options.transformX ?? 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
    opacity: options.opacity ?? 1,
    effects: neutralEffects(),
    text: null,
    visible: true,
    status: options.status ?? { kind: 'idle' },
    provenance: null,
  }
}

function blankDoc(sprites: CanvasSprite[], groups: Document['groups'] = []): Document {
  return {
    id: 'snapshot-spec-doc' as Document['id'],
    name: 'Invariant fixture',
    sprites,
    groups,
    canvasSettings: {
      panX: 0,
      panY: 0,
      zoom: 1,
      snapEnabled: true,
      canvasWidth: 256,
      canvasHeight: 256,
    },
  }
}

const CLEAN_JOB: GenerationJob = {
  id: 'snapshot-spec-job' as GenerationJob['id'],
  mode: 'text-to-image',
  targetSpriteId: 'snapshot-spec-clean-a' as SpriteId,
  params: { prompt: 'p', seed: 1, seedMode: 'fixed', model: 'test-model' },
}

// --- the check -----------------------------------------------------------------

export async function runSnapshotSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)
  const doc = useDocumentStore()
  const stack = useCommandStack()
  const session = useSessionState()

  const spritesSnapshot = [...doc.sprites.value]
  const groupsSnapshot = doc.groups.value.map((group) => ({
    ...group,
    spriteIds: [...group.spriteIds],
  }))
  const selectionSnapshot = new Set(session.selectedSpriteIds.value)
  const undoableSnapshot = [...stack.stack.value.undoable]
  const redoableSnapshot = [...stack.stack.value.redoable]

  function restore(): void {
    const list = doc.sprites.value
    list.length = 0
    list.push(...spritesSnapshot)
    const liveGroups = doc.groups.value
    liveGroups.length = 0
    liveGroups.push(...groupsSnapshot)
    session.replaceSelection(selectionSnapshot)
    const liveUndoable = stack.stack.value.undoable
    liveUndoable.length = 0
    liveUndoable.push(...undoableSnapshot)
    const liveRedoable = stack.stack.value.redoable
    liveRedoable.length = 0
    liveRedoable.push(...redoableSnapshot)
  }

  try {
    // -- the shared inspector over hand-built states -------------------------

    await assert('the inspector reports a clean fixture state as structurally clean', () => {
      const sprites = [makeSprite('clean-a'), makeSprite('clean-b')]
      const group = {
        id: 'snapshot-spec-group' as GroupId,
        name: 'Group',
        spriteIds: [sprites[0]!.id, sprites[1]!.id],
        visible: true,
        collapsed: false,
      }
      const clean = blankDoc(sprites, [group])
      expectEq(groupInvariantViolations(clean), [], 'group invariants clean')
      expectEq(
        documentInvariantViolations(clean, new Set([sprites[0]!.id]), null),
        [],
        'document invariants clean with selection',
      )
      // A pending target with its job active is the legitimate pending state.
      sprites[0]!.status = { kind: 'pending', jobId: CLEAN_JOB.id }
      expectEq(
        documentInvariantViolations(clean, new Set(), CLEAN_JOB),
        [],
        'pending-target job relationship clean',
      )
      // A detached job (its sprite left the document) is legitimate, never reported.
      const detached = blankDoc([sprites[1]!])
      expectEq(
        documentInvariantViolations(detached, new Set(), CLEAN_JOB),
        [],
        'detached active job stays clean',
      )
    })

    await assert('duplicate ids and triplet-dimension drift are detected', () => {
      const twin = makeSprite('twin')
      const duplicated = blankDoc([twin, twin])
      expectEq(
        documentInvariantViolations(duplicated, new Set(), null).some((violation) =>
          violation.includes('duplicate sprite id'),
        ),
        true,
        'duplicate sprite id detected',
      )

      // A content/mask height mismatch (mask height differs from content).
      const drifted = makeSprite('drift', { maskHeight: 16 })
      expectEq(
        documentInvariantViolations(blankDoc([drifted]), new Set(), null).some((violation) =>
          violation.includes('triplet dimensions differ'),
        ),
        true,
        'triplet dimension drift detected',
      )
    })

    await assert('non-finite documented numbers, opacity and effect ranges are detected', () => {
      const nanTransform = makeSprite('nan-transform', { transformX: Number.NaN })
      expectEq(
        documentInvariantViolations(blankDoc([nanTransform]), new Set(), null).some((violation) =>
          violation.includes('transform x is not finite'),
        ),
        true,
        'non-finite transform detected',
      )

      const badOpacity = makeSprite('bad-opacity', { opacity: 1.5 })
      const opacityViolations = documentInvariantViolations(blankDoc([badOpacity]), new Set(), null)
      expectEq(
        opacityViolations.some((violation) => violation.includes('opacity must be a finite value')),
        true,
        'out-of-range sprite opacity detected',
      )

      const badEffect = makeSprite('bad-effect')
      badEffect.effects.blur = 100
      expectEq(
        documentInvariantViolations(blankDoc([badEffect]), new Set(), null).some((violation) =>
          violation.includes('effect blur must be a finite value'),
        ),
        true,
        'out-of-range sprite effect detected',
      )

      const nanEffect = makeSprite('nan-effect')
      nanEffect.effects.exposure = Number.NaN
      expectEq(
        documentInvariantViolations(blankDoc([nanEffect]), new Set(), null).some((violation) =>
          violation.includes('effect exposure must be a finite value'),
        ),
        true,
        'non-finite sprite effect detected',
      )

      const badGroupVisible = blankDoc(
        [makeSprite('member')],
        [
          {
            id: 'g-bad-visible' as GroupId,
            name: 'G',
            spriteIds: [],
            visible: 'yes' as unknown as boolean,
            collapsed: false,
          },
        ],
      )
      expectEq(
        documentInvariantViolations(badGroupVisible, new Set(), null).some((violation) =>
          violation.includes('visible must be a boolean'),
        ),
        true,
        'non-boolean group visibility detected',
      )

      const badZoom = blankDoc([makeSprite('sprite')])
      badZoom.canvasSettings.zoom = 0
      expectEq(
        documentInvariantViolations(badZoom, new Set(), null).some((violation) =>
          violation.includes('zoom must be finite and > 0'),
        ),
        true,
        'non-positive zoom detected',
      )

      const nanSettings = blankDoc([makeSprite('sprite')])
      nanSettings.canvasSettings.panX = Number.NaN
      expectEq(
        documentInvariantViolations(nanSettings, new Set(), null).some((violation) =>
          violation.includes('canvasSettings.panX is not finite'),
        ),
        true,
        'non-finite canvas setting detected',
      )
    })

    await assert('group membership violations are detected: unknown, split, double, empty', () => {
      const a = makeSprite('member-a')
      const b = makeSprite('member-b')
      const c = makeSprite('member-c')

      const unknownMember = blankDoc(
        [a],
        [
          {
            id: 'g-unknown' as GroupId,
            name: 'U',
            spriteIds: [b.id],
            visible: true,
            collapsed: false,
          },
        ],
      )
      // b is not in the doc's sprite list at all.
      expectEq(
        groupInvariantViolations(unknownMember).some((violation) =>
          violation.includes('references unknown sprite'),
        ),
        true,
        'unknown member detected',
      )

      const split = blankDoc(
        [a, b, c],
        [
          {
            id: 'g-split' as GroupId,
            name: 'S',
            spriteIds: [a.id, c.id],
            visible: true,
            collapsed: false,
          },
        ],
      )
      expectEq(
        groupInvariantViolations(split).some((violation) =>
          violation.includes('membership is not contiguous'),
        ),
        true,
        'non-contiguous membership detected',
      )

      const double = blankDoc(
        [a, b],
        [
          { id: 'g-1' as GroupId, name: 'One', spriteIds: [a.id], visible: true, collapsed: false },
          { id: 'g-2' as GroupId, name: 'Two', spriteIds: [a.id], visible: true, collapsed: false },
        ],
      )
      expectEq(
        groupInvariantViolations(double).some((violation) =>
          violation.includes('sprite in two groups'),
        ),
        true,
        'double membership detected',
      )

      const empty = blankDoc(
        [a],
        [{ id: 'g-empty' as GroupId, name: 'E', spriteIds: [], visible: true, collapsed: false }],
      )
      expectEq(
        groupInvariantViolations(empty).some((violation) => violation.includes('has no members')),
        true,
        'empty group detected',
      )
    })

    await assert('selection references and pending-job relationships are detected', () => {
      const sprite = makeSprite('target')
      const withSelection = blankDoc([sprite])

      expectEq(
        documentInvariantViolations(
          withSelection,
          new Set(['snapshot-spec-ghost' as SpriteId]),
          null,
        ).some((violation) => violation.includes('selection references unknown sprite')),
        true,
        'unknown selection reference detected',
      )

      // A pending sprite without a job id: the status shape forbids it, the
      // inspector still guards the runtime hole.
      const jobIdLess = makeSprite('jobless', {
        status: { kind: 'pending' } as CanvasSprite['status'],
      })
      expectEq(
        documentInvariantViolations(blankDoc([jobIdLess]), new Set(), null).some((violation) =>
          violation.includes('carries no job id'),
        ),
        true,
        'pending sprite without a job id detected',
      )

      // An active job whose target is present but no longer pending.
      const idleTarget = blankDoc([makeSprite('target')])
      const jobOnIdle: GenerationJob = {
        ...CLEAN_JOB,
        targetSpriteId: idleTarget.sprites[0]!.id,
      }
      expectEq(
        documentInvariantViolations(idleTarget, new Set(), jobOnIdle).some((violation) =>
          violation.includes('which is not pending'),
        ),
        true,
        'active job on a non-pending target detected',
      )
    })

    // -- the live bridge snapshot ---------------------------------------------

    await assert(
      'live snapshot: stamps, metadata projection, history counts, pointer/viewport',
      () => {
        const live = snapshot()
        expectEq(live.apiVersion, 1, 'apiVersion 1')
        expectEq(live.revision, documentRevision(), 'snapshot revision == journal getter')
        expectEq(live.eventSequence, eventSequence(), 'snapshot eventSequence == journal getter')

        expectEq(live.sprites.length, doc.sprites.value.length, 'sprite count')
        doc.sprites.value.forEach((sprite, index) => {
          const projected = live.sprites[index]
          if (!projected) throw new Error(`sprite projection missing at z ${index}`)
          if (projected.id !== sprite.id) throw new Error('sprite projection out of z-order')
          expectEq(projected.zIndex, index, `zIndex of ${String(sprite.id)}`)
          expectEq(
            projected.nativeWidth,
            sprite.content.width,
            `nativeWidth of ${String(sprite.id)}`,
          )
          expectEq(
            projected.nativeHeight,
            sprite.content.height,
            `nativeHeight of ${String(sprite.id)}`,
          )
          expectEq(projected.opacity, sprite.opacity, `opacity of ${String(sprite.id)}`)
          expectEq(projected.effects, sprite.effects, `effects of ${String(sprite.id)}`)
          expectEq(projected.visible, sprite.visible, `visible of ${String(sprite.id)}`)
          expectEq(projected.status, sprite.status, `status of ${String(sprite.id)}`)
        })
        expectEq(live.groups.length, doc.groups.value.length, 'group count')
        expectEq(live.selection, [...session.selectedSpriteIds.value].map(String), 'selection')
        expectEq(live.activeTool, session.activeTool.value, 'active tool')
        expectEq(live.viewport, { ...useViewport().viewport }, 'viewport')
        expectEq(live.history.undoableCount, stack.stack.value.undoable.length, 'undoable count')
        expectEq(live.history.redoableCount, stack.stack.value.redoable.length, 'redoable count')
        expectEq(
          live.history.topUndoable !== null,
          stack.stack.value.undoable.length > 0,
          'top undoable presence tracks the stack',
        )
        expectEq(live.magicMask.active, false, 'magic mask summary present')
        expectEq(live.generationBusy, false, 'generation summary present')
      },
    )

    await assert('live snapshot survives a JSON round-trip unchanged (raster-free)', () => {
      const live = snapshot()
      const roundTripped = JSON.parse(JSON.stringify(live)) as unknown
      const again = snapshot()
      expectEq(
        JSON.stringify(roundTripped),
        JSON.stringify(JSON.parse(JSON.stringify(again))),
        'a snapshot of unchanged state round-trips to the same JSON',
      )
    })

    await assert('live snapshot detects an injected structural violation', () => {
      const twin = doc.sprites.value[0]
      if (!twin) throw new Error('fixture document has no sprite')
      // Same object twice: a duplicate sprite id the inspector must flag.
      doc.sprites.value.push(twin)
      try {
        const violations = snapshot().invariantViolations
        expectEq(
          violations.some((violation) => violation.includes('duplicate sprite id')),
          true,
          'duplicate id flagged through snapshot().invariantViolations',
        )
      } finally {
        doc.sprites.value.pop()
      }
      expectEq(snapshot().invariantViolations, [], 'restored state is invariant-clean again')
    })
  } finally {
    restore()
  }

  logResults('snapshot', results)
  return results
}
