// e2e/agent-vlm-quality.spec.ts
//
// Quality gate for the agent bridge's `describeCapture` against the real
// backend VLM. Part of the real-GPU graphics configuration (test:gfx).
//
// Three serial stages:
//  1. 21 closed-label probes (document / sprite / region captures). Every
//     probe is asked in two full passes; each answer must contain exactly
//     one label from its closed set, equal the known-by-construction
//     expected label, and be identical across both passes.
//  2. Six open-ended scenes. Each answer is screened automatically for the
//     required facts and for prohibited hallucinations; a human reviews the
//     raw answers before they are accepted as the baseline.
//  3. The reviewed baseline (test-gfx/baselines/agent-vlm-quality.json,
//     committed, never written by the run) must exist and agree with this
//     run: same model and revision, same capture/VLM-input hashes, same
//     question set, and the same answers. Any difference — a changed
//     answer, model, revision or prompt — fails until re-reviewed.
//
// Every run writes raw timestamped artifacts (report.json, a proposed
// candidate-baseline.json, the VLM-input PNGs) under
// test-gfx/artifacts/agent-vlm-quality/. Accepting a baseline is a manual
// copy of the reviewed candidate; the run never updates it.
//
// VLM text never replaces exact raster assertions — this gate only decides
// whether `describeCapture` is trustworthy enough to expose.

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { AgentDescribeCaptureOutcome } from '@/types/agent'
import {
  OPEN_SCENES,
  PROBES,
  SCENES,
  type OpenScene,
  type ProbeCapture,
  type Scene,
} from './agent-vlm-scenes'

const backendUrl = process.env.MLXDRAW_BACKEND_URL ?? 'http://127.0.0.1:8788'
const artifactRoot = path.resolve(process.cwd(), 'test-gfx', 'artifacts', 'agent-vlm-quality')
const baselinePath = path.resolve(process.cwd(), 'test-gfx', 'baselines', 'agent-vlm-quality.json')
const runDir = path.join(artifactRoot, new Date().toISOString().replace(/[:.]/g, '-'))

// --- records ---------------------------------------------------------------

interface DescribeRecord {
  question: string
  answer: string
  model: string
  modelRevision: string
  sha256: string
  vlmInputSha256: string
  width: number
  height: number
}

interface ProbeRecord extends DescribeRecord {
  id: string
  expected: string
  /** The single label found per pass, or 'none' / 'ambiguous:a,b'. */
  labels: string[]
  rawAnswers: string[]
}

interface OpenRecord extends DescribeRecord {
  id: string
  missingFacts: string[]
  hallucinations: string[]
}

const probeRecords: ProbeRecord[] = []
const openRecords: OpenRecord[] = []

// --- helpers ---------------------------------------------------------------

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

/** Resolve an answer to its single closed label, or describe why not. */
function resolveLabel(answer: string, labels: string[]): string {
  const tokens = new Set(words(answer))
  const found = labels.filter((label) => tokens.has(label))
  if (found.length === 1) return found[0]!
  return found.length === 0 ? 'none' : `ambiguous:${found.join(',')}`
}

function matchesPattern(text: string, pattern: string): boolean {
  return new RegExp(`\\b${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)
}

function git(...args: string[]): string {
  try {
    return execFileSync('git', args, { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

/** Load a scene into the live document, replacing whatever is there. */
async function loadScene(page: Page, scene: Scene): Promise<void> {
  await page.evaluate(async (scene) => {
    const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
    const { useDocumentStore } = (await import(
      specifier('composables', 'useDocumentStore.ts')
    )) as typeof import('@/composables/useDocumentStore')
    const doc = useDocumentStore()
    const surface = (width: number, height: number) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) throw new Error('2D context unavailable')
      return { width, height, canvas, ctx, markDirty() {} }
    }
    doc.sprites.value.length = 0
    for (const def of scene.sprites) {
      const content = surface(def.width, def.height)
      for (const rect of def.rects) {
        content.ctx.fillStyle = rect.color
        content.ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
      }
      const mask = surface(def.width, def.height)
      mask.ctx.fillStyle = 'rgb(255, 255, 255)'
      mask.ctx.fillRect(0, 0, def.width, def.height)
      const composite = surface(def.width, def.height)
      composite.ctx.drawImage(content.canvas, 0, 0)
      doc.addSprite({
        id: def.id,
        name: null,
        content,
        mask,
        composite,
        transform: { x: def.x, y: def.y, scaleX: 1, scaleY: 1, rotation: 0 },
        opacity: 1,
        effects: { exposure: 0, contrast: 1, saturation: 1, hue: 0, blur: 0 },
        text: null,
        visible: def.visible ?? true,
        status: { kind: 'idle' },
        provenance: null,
      } as unknown as Parameters<typeof doc.addSprite>[0])
    }
  }, scene)
}

async function describe(
  page: Page,
  capture: ProbeCapture,
  question: string,
): Promise<DescribeRecord> {
  const outcome = (await page.evaluate(
    async ({ capture, question }) => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const bridge = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      return bridge.describeCapture(capture, question)
    },
    { capture, question },
  )) as AgentDescribeCaptureOutcome
  if (!outcome.ok) {
    throw new Error(`describeCapture rejected: ${outcome.error}`)
  }
  return {
    question: outcome.question,
    answer: outcome.answer,
    model: outcome.model,
    modelRevision: outcome.modelRevision,
    sha256: outcome.sha256,
    vlmInputSha256: outcome.vlmInputSha256,
    width: outcome.width,
    height: outcome.height,
  }
}

function sceneOf(id: string): Scene {
  const scene = SCENES.find((s) => s.id === id)
  if (!scene) throw new Error(`unknown scene "${id}"`)
  return scene
}

// --- stages ----------------------------------------------------------------

test.describe.configure({ mode: 'serial' })

test.describe('agent VLM quality gate', () => {
  test('preflight: web and backend are running', async ({ request }) => {
    expect((await request.get('/')).ok(), 'web dev server unreachable — `pnpm dev`').toBeTruthy()
    expect(
      (await request.get(`${backendUrl}/health`)).ok(),
      `backend unreachable at ${backendUrl} — \`pnpm serve\``,
    ).toBeTruthy()
  })

  test('21 closed-label probes are correct and identical on two runs', async ({ page }) => {
    expect(PROBES).toHaveLength(21)
    await mkdir(runDir, { recursive: true })
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    const records = new Map<string, ProbeRecord>()
    for (let pass = 0; pass < 2; pass++) {
      for (const probe of PROBES) {
        await loadScene(page, sceneOf(probe.scene))
        const result = await describe(page, probe.capture, probe.question)
        const label = resolveLabel(result.answer, probe.labels)
        const existing = records.get(probe.id)
        if (!existing) {
          records.set(probe.id, {
            ...result,
            id: probe.id,
            expected: probe.expected,
            labels: [label],
            rawAnswers: [result.answer],
          })
        } else {
          existing.labels.push(label)
          existing.rawAnswers.push(result.answer)
          // Hashes are deterministic for the same scene: a drift between
          // passes is a capture problem, not a model problem.
          expect(result.sha256, `${probe.id}: capture hash stable across passes`).toBe(
            existing.sha256,
          )
          expect(result.vlmInputSha256, `${probe.id}: VLM-input hash stable`).toBe(
            existing.vlmInputSha256,
          )
        }
      }
    }
    probeRecords.push(...records.values())
    await writeFile(path.join(runDir, 'probes.json'), `${JSON.stringify(probeRecords, null, 2)}\n`)

    const failures = probeRecords.filter(
      (record) =>
        record.labels.length !== 2 ||
        record.labels[0] !== record.expected ||
        record.labels[1] !== record.expected,
    )
    expect(
      failures.map((r) => `${r.id}: expected ${r.expected}, got [${r.labels.join(' | ')}]`),
      'every probe answers correctly and identically on both runs',
    ).toEqual([])
  })

  test('six open-ended scenes are screened and recorded', async ({ page }) => {
    expect(OPEN_SCENES).toHaveLength(6)
    await mkdir(runDir, { recursive: true })
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    for (const open of OPEN_SCENES satisfies OpenScene[]) {
      await loadScene(page, sceneOf(open.scene))
      const result = await describe(page, open.capture, open.question)
      const missingFacts = open.requiredFacts
        .filter((f) => !f.anyOf.some((p) => matchesPattern(result.answer, p)))
        .map((f) => f.fact)
      const hallucinations = open.prohibited.filter((p) => matchesPattern(result.answer, p))
      openRecords.push({ ...result, id: open.id, missingFacts, hallucinations })
    }
    await writeFile(path.join(runDir, 'open.json'), `${JSON.stringify(openRecords, null, 2)}\n`)

    expect(
      openRecords.map((r) => ({
        id: r.id,
        missingFacts: r.missingFacts,
        hallucinations: r.hallucinations,
      })),
      'no required fact is missing and no prohibited statement appears',
    ).toEqual(openRecords.map((r) => ({ id: r.id, missingFacts: [], hallucinations: [] })))
  })

  test('the run agrees with the reviewed baseline', async () => {
    expect(probeRecords.length, 'probe stage ran first').toBe(21)
    expect(openRecords.length, 'open-ended stage ran first').toBe(6)

    const health = (await (await fetch(`${backendUrl}/health`)).json()) as { version?: string }
    const model = probeRecords[0]!
    const candidate = {
      reviewed: false,
      note:
        'Review every open-ended answer for material false statements, then set ' +
        '"reviewed": true and copy this file to test-gfx/baselines/agent-vlm-quality.json.',
      model: model.model,
      modelRevision: model.modelRevision,
      backendVersion: health.version ?? 'unknown',
      repositoryRevision: git('rev-parse', 'HEAD'),
      platform: {
        os: os.platform(),
        arch: os.arch(),
        release: os.release(),
        node: process.version,
      },
      probes: probeRecords.map((r) => ({
        id: r.id,
        question: r.question,
        expected: r.expected,
        answer: r.rawAnswers[0],
        sha256: r.sha256,
        vlmInputSha256: r.vlmInputSha256,
      })),
      openScenes: openRecords.map((r) => ({
        id: r.id,
        question: r.question,
        answer: r.answer,
        sha256: r.sha256,
        vlmInputSha256: r.vlmInputSha256,
      })),
    }
    await mkdir(runDir, { recursive: true })
    await writeFile(
      path.join(runDir, 'candidate-baseline.json'),
      `${JSON.stringify(candidate, null, 2)}\n`,
    )

    let raw: string
    try {
      raw = await readFile(baselinePath, 'utf8')
    } catch {
      throw new Error(
        `no reviewed baseline at ${baselinePath} — review ${path.join(runDir, 'candidate-baseline.json')}, ` +
          'set "reviewed": true and commit it',
      )
    }
    const baseline = JSON.parse(raw) as typeof candidate
    expect(baseline.reviewed, 'the baseline is marked reviewed').toBe(true)
    expect(baseline.model, 'model id matches the reviewed baseline').toBe(candidate.model)
    expect(baseline.modelRevision, 'model revision matches the reviewed baseline').toBe(
      candidate.modelRevision,
    )
    expect(
      candidate.probes.map(({ id, question, sha256, vlmInputSha256 }) => ({
        id,
        question,
        sha256,
        vlmInputSha256,
      })),
      'probe questions and capture hashes match',
    ).toEqual(
      baseline.probes.map(({ id, question, sha256, vlmInputSha256 }) => ({
        id,
        question,
        sha256,
        vlmInputSha256,
      })),
    )
    expect(
      candidate.openScenes,
      'open-ended questions, hashes and answers match the reviewed ones',
    ).toEqual(baseline.openScenes)
  })
})
