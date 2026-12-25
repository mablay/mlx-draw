// composables/useJobsStore.ts
//
// Read/entry facade over the generation-effect runtime
// (`application/jobEffects.ts`) — the same module-singleton pattern as
// useDocumentStore, so GenerationPanel reads (`activeJob`, prompt/token
// metadata), the adoption and Magic Mask busy guards, the action
// registry's generation handlers, and the graphics-harness consumers keep
// one stable surface while the runtime owns the lifecycles:
//
//  - `activeJob` — the active job's read projection; `→ null` is the
//    authoritative terminal transition (cleared only at the job's terminal
//    callback).
//  - `generationBusy` — `activeJob` OR a redraw's in-flight extract encode
//    (preparation is reserved before any sprite exists).
//  - `submitGenerate` / `submitRedraw` / `submitReplace` /
//    `submitExpand` / `submitSelectionBboxRedraw` —
//    push a pure submission command through the shared commit path and
//    start the effect once, outside `exec` (the runtime's entries; the
//    action registry resolves `job-generate` / `job-redraw` here). Each
//    returns a `GenerationSubmission`: refusals report `submitted: false`
//    after their toast, submissions carry the job identity and a `settled`
//    promise resolving only at the effect's terminal handling (plus the
//    attached auto-caption for a completion).
//  - `cancelActiveJob` — requests transport cancellation; terminal
//    handling stays with the job's own callbacks. `activeJobSettlement`
//    exposes the live effect's settlement promise so the cancel action
//    can await the same terminal.

import { useJobEffects } from '@/application/jobEffects'

export function useJobsStore() {
  return useJobEffects()
}
