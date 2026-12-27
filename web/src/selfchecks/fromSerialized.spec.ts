// src/selfchecks/fromSerialized.spec.ts
//
// Dev-only self-check for the reconstruction helper.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// It reuses codec.spec's buildFixture (the document the codec round-trip was
// validated against): encode → decode → fromSerialized, then asserts the
// rebuilt Document — header fields copied out of the metadata, one idle
// CanvasSprite per persisted sprite in z-order, content/mask surfaces reused
// from the decoded pairs by reference, composites recomputed with the
// write-funnel math (content × mask alpha, rasterized at build time),
// sprite effects decoded from the sparse key (missing values neutral,
// out-of-range values clamped), the fixture's group record restored
// exactly (z-ordered members, detached
// from the decoded metadata), metadata detached by copy, and the two
// structural guards (triplet-count mismatch, content/mask size mismatch)
// throwing.

import { decode, encode } from '@/project/codec'
import { fromSerialized, spriteFromSerialized } from '@/project/fromSerialized'
import { createRasterSurface } from '@/canvas/raster'
import { identityTransform } from '@/canvas/geometry'
import { type SpriteEffects, type SpriteId, type RasterSurface } from '@/types/canvas'
import { buildFixture } from './codec.spec'
import { neutralEffects } from '@/canvas/effects'

export interface CheckResult {
  name: string
  pass: boolean
  actual: string
  expected: string
}

type CheckAssert = (name: string, fn: () => void | Promise<void>) => Promise<void>

const RGB_TOLERANCE = 3

function throwMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function expectEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual) ?? String(actual)
  const e = JSON.stringify(expected) ?? String(expected)
  if (a !== e) throw new Error(`${label}: actual ${a}, expected ${e}`)
}

function pixel(surface: RasterSurface, x: number, y: number): [number, number, number, number] {
  const d = surface.ctx.getImageData(x, y, 1, 1).data
  return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, d[3] ?? 0]
}

function expectPixelWithin(
  surface: RasterSurface,
  x: number,
  y: number,
  expected: [number, number, number, number],
  label: string,
): void {
  const actual = pixel(surface, x, y)
  for (let channel = 0; channel < 4; channel++) {
    const a = actual[channel] ?? 0
    const e = expected[channel] ?? 0
    if (Math.abs(a - e) > RGB_TOLERANCE) {
      throw new Error(
        `${label} @(${x},${y}): actual rgba(${actual.join(',')}), expected rgba(${expected.join(',')}), tolerance ${RGB_TOLERANCE}`,
      )
    }
  }
}

async function expectThrows(fn: () => Promise<unknown> | unknown, needle: string): Promise<string> {
  try {
    await fn()
  } catch (error) {
    const message = throwMessage(error)
    if (needle && !message.includes(needle)) {
      throw new Error(`threw, but message misses "${needle}": ${message}`)
    }
    return message
  }
  throw new Error(`expected a throw containing "${needle}", but nothing threw`)
}

function expectThrowsSync(fn: () => unknown, needle: string): void {
  try {
    fn()
  } catch (error) {
    const message = throwMessage(error)
    if (needle && !message.includes(needle)) {
      throw new Error(`threw, but message misses "${needle}": ${message}`)
    }
    return
  }
  throw new Error(`expected a throw containing "${needle}", but nothing threw`)
}

function makeAssert(results: CheckResult[]): CheckAssert {
  return async (name, fn) => {
    try {
      await fn()
      results.push({ name, pass: true, actual: 'ok', expected: 'ok' })
    } catch (error) {
      results.push({
        name,
        pass: false,
        actual: throwMessage(error),
        expected: 'pass',
      })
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

export async function runFromSerializedSelfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const assert = makeAssert(results)

  try {
    const { doc, cover } = buildFixture()
    const blob = await encode(doc, cover)
    const decoded = await decode(await blob.arrayBuffer())
    const restored = fromSerialized(decoded)

    await assert('document header rebuilt from meta, settings copied by value', () => {
      expectEq(restored.id, 'doc-fixture', 'restored.id')
      expectEq(restored.name, 'codec-fixture', 'restored.name')
      expectEq(
        restored.canvasSettings,
        {
          panX: 0,
          panY: 0,
          zoom: 1,
          snapEnabled: true,
          canvasWidth: 1024,
          canvasHeight: 768,
        },
        'restored.canvasSettings',
      )
      restored.canvasSettings.canvasWidth = 1
      expectEq(
        decoded.meta.canvasSettings.canvasWidth,
        1024,
        'meta canvasWidth unaffected by restored mutation',
      )
    })

    await assert(
      'one idle sprite per persisted sprite, in z-order (pending stays excluded)',
      () => {
        expectEq(restored.sprites.length, 2, 'restored.sprites.length')
        expectEq(
          restored.sprites.map((o) => o.id),
          ['sprite-a', 'sprite-b'],
          'sprite ids in z-order',
        )
        expectEq(
          restored.sprites.map((o) => o.status),
          [{ kind: 'idle' }, { kind: 'idle' }],
          'all statuses idle',
        )
      },
    )

    await assert(
      'sprite metadata matches meta (name, transform, opacity, effects, visible, provenance)',
      () => {
        const spriteA = restored.sprites[0]
        const spriteB = restored.sprites[1]
        if (!spriteA || !spriteB) throw new Error('missing restored sprites')
        expectEq(spriteA.name, null, 'A name')
        expectEq(spriteB.name, null, 'B name')
        expectEq(
          spriteA.transform,
          { x: 12.5, y: -3.25, scaleX: 1.5, scaleY: 0.75, rotation: 30 },
          'A transform',
        )
        expectEq(spriteA.opacity, 0.8, 'A opacity')
        expectEq(
          spriteA.effects,
          { exposure: 1, contrast: 1, saturation: 0.25, hue: -30, blur: 2 },
          'A effects (sparse key, neutral contrast filled in)',
        )
        expectEq(spriteA.visible, true, 'A visible')
        expectEq(
          spriteA.provenance,
          {
            mode: 'redraw',
            prompt: 'a test prompt',
            model: 'test-checkpoint',
            seed: 123456,
            seedMode: 'increment',
            parentSpriteId: 'sprite-b',
            padding: 5,
            variant: 'expand',
            expand: { left: 12, top: 0, right: 3, bottom: 40 },
          },
          'A provenance',
        )
        expectEq(
          spriteB.transform,
          { x: 0.1, y: 200, scaleX: 1, scaleY: 1, rotation: 0 },
          'B transform',
        )
        expectEq(spriteB.opacity, 1, 'B opacity')
        expectEq(spriteB.effects, neutralEffects(), 'B effects (no key → neutral)')
        expectEq(spriteB.visible, false, 'B visible')
        expectEq(spriteB.provenance, null, 'B provenance')
      },
    )

    await assert('group record restored exactly, members in z-order, detached from meta', () => {
      expectEq(
        restored.groups,
        [
          {
            id: 'codec-group-ab',
            name: 'Codec group',
            spriteIds: ['sprite-a', 'sprite-b'],
            visible: true,
            collapsed: true,
          },
        ],
        'restored.groups == the fixture record',
      )
      // The restored record references the rebuilt sprites' ids (which the
      // earlier check pins to z-order), not copies of metadata strings.
      const group = restored.groups[0]
      if (!group) throw new Error('missing restored group')
      expectEq(
        group.spriteIds,
        restored.sprites.filter((o) => group.spriteIds.includes(o.id)).map((o) => o.id),
        'member ids reference restored sprites in z-order',
      )
      // Mutating the restored record must leave the decoded metadata
      // untouched: the group is rebuilt by copy, not aliased into the
      // metadata JSON.
      group.spriteIds = []
      group.name = 'mutated'
      expectEq(
        decoded.meta.groups,
        [
          {
            id: 'codec-group-ab',
            name: 'Codec group',
            spriteIds: ['sprite-a', 'sprite-b'],
            visible: true,
            collapsed: true,
          },
        ],
        'meta.groups unaffected by restored-record mutation',
      )
    })

    await assert(
      'content/mask reused from decoded pairs by reference; composite is a fresh surface',
      () => {
        const pairA = decoded.triplets[0]
        const spriteA = restored.sprites[0]
        if (!pairA || !spriteA) throw new Error('missing decoded pair / restored sprite')
        if (spriteA.content !== pairA.content)
          throw new Error('content is not the decoded surface reference')
        if (spriteA.mask !== pairA.mask)
          throw new Error('mask is not the decoded surface reference')
        const composite = spriteA.composite
        if (composite === pairA.content || composite === pairA.mask)
          throw new Error('composite aliases content or mask')
        expectEq([composite.width, composite.height], [64, 48], 'composite size')
      },
    )

    await assert('composite pixels = content filtered through mask alpha', () => {
      const composite = restored.sprites[0]?.composite
      if (!composite) throw new Error('missing restored composite')
      // Sprite A content: quadrants red | green (top rows), blue |
      // transparent (bottom rows). Mask alpha bands left→right: 0, 1, 51,
      // 128, 255 — red samples avoid x ≥ 32 (green's first pixel).
      expectPixelWithin(composite, 6, 12, [0, 0, 0, 0], 'red × alpha 0')
      expectPixelWithin(composite, 19, 12, [255, 0, 0, 1], 'red × alpha 1')
      expectPixelWithin(composite, 29, 12, [255, 0, 0, 51], 'red × alpha 51')
      expectPixelWithin(composite, 45, 12, [0, 255, 0, 128], 'green × alpha 128')
      expectPixelWithin(composite, 57, 12, [0, 255, 0, 255], 'green × alpha 255')
      expectPixelWithin(composite, 6, 35, [0, 0, 0, 0], 'blue × alpha 0')
      expectPixelWithin(composite, 29, 35, [0, 0, 255, 51], 'blue × alpha 51')
      expectPixelWithin(composite, 45, 35, [0, 0, 0, 0], 'transparent × alpha 128')
      expectPixelWithin(composite, 57, 35, [0, 0, 0, 0], 'transparent × alpha 255')
      const compositeB = restored.sprites[1]?.composite
      if (!compositeB) throw new Error('missing restored composite B')
      expectPixelWithin(compositeB, 16, 16, [10, 20, 30, 255], 'B uniform')
    })

    await assert('composite is rasterized at build time (not aliased to content)', () => {
      const contentA = decoded.triplets[0]?.content
      const composite = restored.sprites[0]?.composite
      if (!contentA || !composite) throw new Error('missing surfaces for independence check')
      contentA.ctx.fillStyle = 'magenta'
      contentA.ctx.fillRect(0, 0, contentA.width, contentA.height)
      expectPixelWithin(
        composite,
        45,
        12,
        [0, 255, 0, 128],
        'composite unchanged after content mutation',
      )
    })

    await assert(
      'transform/provenance are copies (restored mutations leave meta untouched)',
      () => {
        const spriteA = restored.sprites[0]
        const metaA = decoded.meta.sprites[0]
        if (!spriteA || !metaA) throw new Error('missing sprites for copy check')
        spriteA.transform.x = 999
        expectEq(metaA.transform.x, 12.5, 'meta transform.x unaffected')
        if (spriteA.provenance) (spriteA.provenance as { seed: number }).seed = 999
        expectEq(
          (metaA.provenance as { seed: number } | undefined)?.seed,
          123456,
          'meta provenance.seed unaffected',
        )
      },
    )

    await assert('out-of-range and non-numeric effect values decode clamped or neutral', () => {
      const tamperedEffects = {
        exposure: 99,
        contrast: 'x',
        hue: 270,
        blur: -5,
      } as unknown as SpriteEffects
      const sprites = decoded.meta.sprites.map((sprite, index) =>
        index === 0 ? { ...sprite, effects: tamperedEffects } : sprite,
      )
      const tampered = fromSerialized({
        meta: { ...decoded.meta, sprites },
        triplets: decoded.triplets,
      })
      expectEq(
        tampered.sprites[0]?.effects,
        { exposure: 3, contrast: 1, saturation: 1, hue: 180, blur: 0 },
        'clamped / neutral effects',
      )
    })

    await assert('a group record without the collapsed key restores expanded', () => {
      const legacyGroups = (decoded.meta.groups ?? []).map(
        ({ collapsed: _collapsed, ...rest }) => rest,
      )
      const fromLegacy = fromSerialized({
        meta: { ...decoded.meta, groups: legacyGroups },
        triplets: decoded.triplets,
      })
      expectEq(
        fromLegacy.groups.map((group) => group.collapsed),
        [false],
        'collapsed defaults to false',
      )
    })

    await assert('fromSerialized rejects a triplet-count mismatch', async () => {
      await expectThrows(
        () => fromSerialized({ meta: decoded.meta, triplets: decoded.triplets.slice(0, 1) }),
        'mismatch',
      )
    })

    await assert('spriteFromSerialized rejects mismatched content/mask sizes', () => {
      expectThrowsSync(
        () =>
          spriteFromSerialized(
            {
              id: 'size-mismatch' as SpriteId,
              name: null,
              transform: identityTransform(),
              opacity: 1,
              effects: neutralEffects(),
              visible: true,
              provenance: null,
            },
            { content: createRasterSurface(8, 8), mask: createRasterSurface(4, 4) },
          ),
        'mask is 4×4',
      )
    })
  } catch (error) {
    results.push({
      name: 'fromSerialized self-check aborted (unexpected error)',
      pass: false,
      actual: throwMessage(error),
      expected: 'no error',
    })
  }

  logResults('project-from-serialized', results)
  return results
}
