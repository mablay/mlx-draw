// application/agentBridge.ts
//
// The first-class agent bridge — a stable, development-only, versioned
// module API for semantic canvas operation and structured state
// inspection. It reuses the application's own action registry, command
// stack, generation runtime, and scene renderer; it is NOT a parallel
// agent implementation and owns no document state of its own.
//
// Consumption contract: this module is exposed for **in-page dynamic
// import** only (`import('/src/application/agentBridge.ts')` from
// Playwright or CDP). It is never attached to `window`, has no server
// transport, and is not statically imported from the application bundle —
// the Knip entry keeps it development-importable without joining the
// production graph (web/knip.json).
//
// Versioning: `apiVersion` is 1. Incompatible changes to the exported
// surface or the snapshot/dispatch/capture/describe shapes (types/agent.ts)
// require a version bump.
//
// This phase exposed action discovery and truthful dispatch plus
// `capture()` (application/agentCapture.ts) and quality-gated VLM
// descriptions (`describeCapture`, application/agentDescribe.ts) on the
// same versioned surface.

import type {
  AgentActionDescription,
  AgentActionSummary,
  AgentCaptureOutcome,
  AgentDescribeCaptureOutcome,
  AgentDispatchResult,
  AgentSnapshot,
  AgentSnapshotExpandFrame,
  AgentSnapshotGroup,
  AgentSnapshotHistory,
  AgentSnapshotJob,
  AgentSnapshotMagicMask,
  AgentSnapshotLiquify,
  AgentSnapshotPointer,
  AgentSnapshotProjectsFolder,
  AgentSnapshotReplaceArea,
  AgentSnapshotSettings,
  AgentSnapshotSprite,
} from '@/types/agent'
import type { GroupId, SpriteId } from '@/types/canvas'
import { documentInvariantViolations } from './invariants'
import { documentRevision, eventSequence, recentJournalEvents } from './journal'
import { capture as captureImplementation } from './agentCapture'
import { describeCapture as describeCaptureImplementation } from './agentDescribe'
import { actionCatalog, actionDescription, dispatchAction, validateAction } from './actions'
import { committedMetadata } from '@/types/command'
import { useCommandStack } from '@/composables/useCommandStack'
import { useDocumentStore } from '@/composables/useDocumentStore'
import { useJobsStore } from '@/composables/useJobsStore'
import { useUiPrefs } from '@/composables/useUiPrefs'
import { useMagicMask } from '@/composables/useMagicMask'
import { useLiquify } from '@/composables/useLiquify'
import { useProjectsFolder } from '@/composables/useProjectsFolder'
import { useSessionState } from '@/composables/useSessionState'
import { useViewport } from '@/composables/useViewport'
import { useExpandFrame } from '@/composables/useExpandFrame'
import { useAreaPatch } from '@/composables/useAreaPatch'
import { useReplaceArea } from '@/composables/useReplaceArea'
import { maskSelection } from '@/canvas/replaceMask'
import { planExpand } from '@/canvas/expandPlan'

export const apiVersion = 1 as const

/**
 * Resolve the live pointer session into a plain summary, or null when no
 * session is active. Metadata only — no closures, no scratch surfaces.
 */
function pointerSummary(
  session: ReturnType<typeof useSessionState>['pointerSession']['value'],
): AgentSnapshotPointer | null {
  if (!session) return null
  if (session.kind === 'gesture') {
    return { kind: 'gesture', property: session.gesture.property }
  }
  const target = session.stroke.target
  return {
    kind: 'stroke',
    targetSpriteId: target.spriteId,
    targetLayer: target.kind === 'sprite-content' ? 'content' : 'mask',
    targetMode: target.mode,
  }
}

/** The session Expand frame with its render plan, or null while there is none. */
function expandFrameSummary(): AgentSnapshotExpandFrame | null {
  const frame = useExpandFrame().frame.value
  if (frame === null) return null
  const { spriteId, ...extension } = frame
  const sprite = useDocumentStore().sprites.value.find((o) => o.id === spriteId)
  if (!sprite) return null
  const planned = planExpand(sprite.content.width, sprite.content.height, extension)
  if (!planned.ok) {
    return {
      spriteId,
      extension,
      plan: null,
      refusal: planned.reason,
    }
  }
  const { render, scale, window } = planned.plan
  return {
    spriteId,
    extension: { ...planned.plan.extension },
    plan: { render: { ...render }, scale, window: { ...window } },
    refusal: null,
  }
}

/** The selected sprite's Replace area as a box and its coverage, or null. */
function replaceAreaSummary(): AgentSnapshotReplaceArea | null {
  const [only, ...others] = useSessionState().selectedSpriteIds.value
  if (only === undefined || others.length > 0) return null
  const target = useReplaceArea().targetFor(only)
  const { box } = target ? maskSelection(target.area) : { box: null }
  if (!target || !box) return null
  const { width, height, ctx } = target.area
  const { data } = ctx.getImageData(0, 0, width, height)
  let selected = 0
  for (let i = 3; i < data.length; i += 4) if (data[i]) selected++
  return {
    sourceSpriteId: target.source.id,
    box: { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 },
    coverage: selected / (width * height),
    rerunOf: target.rerunOf,
  }
}

/**
 * A fresh, detached, on-demand snapshot of the live application state:
 * revision/event sequence, document settings, sprite/group metadata,
 * session state, viewport, generation and Magic Mask summaries, the
 * Expand frame with its render plan, history
 * counts with top command metadata, the projects folder and the document's
 * file in it, recent journal events, and structural
 * invariant violations. Never persisted, never scheduled, and free of any
 * raster payload by construction.
 */
export function snapshot(): AgentSnapshot {
  const doc = useDocumentStore()
  const document = doc.document.value
  const session = useSessionState()
  const viewport = useViewport()
  const jobs = useJobsStore()
  const mask = useMagicMask()
  const stack = useCommandStack()
  const folder = useProjectsFolder()

  const groupByMember = new Map<SpriteId, GroupId>()
  for (const group of doc.groups.value) {
    for (const id of group.spriteIds) groupByMember.set(id, group.id)
  }

  const activeJob: AgentSnapshotJob | null = jobs.activeJob.value
    ? {
        jobId: jobs.activeJob.value.id,
        mode: jobs.activeJob.value.mode,
        targetSpriteId: jobs.activeJob.value.targetSpriteId,
        prompt: jobs.activeJob.value.params.prompt,
        ...(jobs.activeJob.value.variant ? { variant: jobs.activeJob.value.variant } : {}),
      }
    : null

  const undoable = stack.stack.value.undoable
  const redoable = stack.stack.value.redoable

  const settings: AgentSnapshotSettings = { ...document.canvasSettings }
  const sprites: AgentSnapshotSprite[] = document.sprites.map((sprite, index) => ({
    id: sprite.id,
    name: sprite.name,
    transform: { ...sprite.transform },
    nativeWidth: sprite.content.width,
    nativeHeight: sprite.content.height,
    opacity: sprite.opacity,
    effects: { ...sprite.effects },
    text: sprite.text ? { ...sprite.text } : null,
    visible: sprite.visible,
    status: { ...sprite.status },
    provenance: sprite.provenance ? { ...sprite.provenance } : null,
    zIndex: index,
    groupId: groupByMember.get(sprite.id) ?? null,
  }))
  const groups: AgentSnapshotGroup[] = doc.groups.value.map((group) => ({
    id: group.id,
    name: group.name,
    spriteIds: [...group.spriteIds],
    visible: group.visible,
    collapsed: group.collapsed,
  }))
  const magicMask: AgentSnapshotMagicMask = {
    state: mask.state.value,
    active: mask.active.value,
    frameSpriteId: mask.frameSpriteId.value,
    pointCount: mask.points.value.length,
    requestInFlight: mask.requestInFlight.value,
    candidateIndex: mask.candidateIndex.value,
    candidateCount: mask.candidateCount.value,
  }
  const liquifySession = useLiquify()
  const liquify: AgentSnapshotLiquify = {
    state: liquifySession.state.value,
    scope: liquifySession.scope.value?.kind ?? null,
    targetSpriteId: liquifySession.targetId.value,
    strokeCount: liquifySession.cursor.value,
    canRedoStroke: liquifySession.canRedoStroke.value,
  }
  const projectsFolder: AgentSnapshotProjectsFolder = {
    status: folder.status.value,
    folderName: folder.folderName.value,
    linkedFileName: folder.linkedFileName.value,
    unsaved: folder.unsaved.value,
  }
  const history: AgentSnapshotHistory = {
    undoableCount: undoable.length,
    redoableCount: redoable.length,
    topUndoable: undoable.length > 0 ? committedMetadata(undoable[undoable.length - 1]!) : null,
    topRedoable: redoable.length > 0 ? committedMetadata(redoable[redoable.length - 1]!) : null,
  }

  return {
    apiVersion,
    revision: documentRevision(),
    eventSequence: eventSequence(),
    documentId: document.id,
    documentName: document.name,
    settings,
    sprites,
    groups,
    selection: [...session.selectedSpriteIds.value],
    activeTool: session.activeTool.value,
    pointerSession: pointerSummary(session.pointerSession.value),
    viewport: { ...viewport.viewport },
    activeJob,
    generationBusy: jobs.generationBusy.value,
    generationMode: useUiPrefs().lastGenerationMode.value,
    expandFrame: expandFrameSummary(),
    replaceArea: replaceAreaSummary(),
    patchBusy: useAreaPatch().busy.value,
    magicMask,
    liquify,
    history,
    projectsFolder,
    recentEvents: recentJournalEvents(),
    invariantViolations: documentInvariantViolations(
      document,
      session.selectedSpriteIds.value,
      jobs.activeJob.value,
    ),
  }
}

// ---------------------------------------------------------------------------
// Discovery + dispatch — every gate stays in the action registry
// (src/application/actions.ts); the bridge adds runtime validation for
// untrusted JSON and the revision stamp only.
// ---------------------------------------------------------------------------

/** Sorted, compact catalog of every registered action type. */
export function listActions(): AgentActionSummary[] {
  return actionCatalog()
}

/**
 * Detailed description of one action type: summary, long description, and
 * its JSON Schema. With a candidate payload, the candidate is validated
 * with the action's own schema — a malformed candidate returns the
 * structured validation error (with issues), a valid one additionally
 * reports current availability through the registry's own predicate.
 * Unknown types return a structured rejection — never a throw.
 */
export function describeAction(type: string, candidate?: unknown): AgentActionDescription {
  return actionDescription(type, candidate)
}

/**
 * Dispatch one action after runtime-validating the untrusted input with
 * the per-type registry schema. Malformed input (including an unknown
 * type) returns a structured rejection carrying the issues — no mutation,
 * no availability check, no dispatch. Valid input goes through the same
 * `dispatchAction` path the rest of the app uses; the result carries the
 * handler's status/affected ids plus the committed-document revision read
 * after the promise settled. Generation actions resolve only after the
 * effect's terminal handling (and attached auto-caption) settle, and their
 * results carry the `job`/`caption` outcomes from the effect's own
 * metadata. The bridge never throws and never advances the revision for
 * no-ops or `project-save`.
 */
export async function dispatch(action: unknown): Promise<AgentDispatchResult> {
  const validation = validateAction(action)
  if (!validation.ok) {
    return {
      apiVersion,
      status: 'rejected',
      reason: validation.error,
      ...(validation.issues ? { issues: validation.issues } : {}),
      revision: documentRevision(),
    }
  }
  const result = await dispatchAction(validation.action)
  const out: AgentDispatchResult = {
    apiVersion,
    revision: documentRevision(),
    status: result.status,
  }
  if (result.status === 'rejected') {
    out.reason = result.reason
  } else {
    if (result.affectedSpriteIds) out.affectedSpriteIds = result.affectedSpriteIds
    if (result.affectedGroupIds) out.affectedGroupIds = result.affectedGroupIds
    if (result.job) out.job = result.job
    if (result.caption) out.caption = result.caption
  }
  return out
}

/**
 * On-demand pixel capture (application/agentCapture.ts): settle the live
 * rendering, then capture stage/document/sprite/region pixels through the
 * existing scene renderer with the journal's revision/event stamps read at
 * synchronous render time. The spec is runtime-validated untrusted JSON;
 * expected failures resolve to a structured rejection — never a throw.
 * Capture is never persisted, never scheduled, and never mutates the
 * document; the returned raster-derived data (hash, samples, optional PNG
 * base64) lives only in the capture result.
 */
export async function capture(spec: unknown): Promise<AgentCaptureOutcome> {
  return captureImplementation(spec, apiVersion)
}

/**
 * Quality-gated VLM description of one offscreen capture
 * (application/agentDescribe.ts): the fitted-document/sprite/region forms
 * only — stage captures are out of scope — captured through the existing
 * renderer, composited over opaque white for VLM input, and posted through
 * the app's own `/describe` transport with a 60-second guard
 * (`options.timeoutMs` overridable for tests). The backend's raw answer
 * and model identity pass through untouched — a description, never a
 * correctness verdict — and both hashes (raw capture, white-composited
 * VLM input) come back. Expected failures resolve to a structured
 * rejection; nothing mutates the document, nothing is persisted, nothing
 * is scheduled.
 */
export async function describeCapture(
  spec: unknown,
  question: unknown,
  options?: { timeoutMs?: number },
): Promise<AgentDescribeCaptureOutcome> {
  return describeCaptureImplementation(spec, question, apiVersion, options)
}
