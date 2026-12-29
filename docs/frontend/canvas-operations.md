# Canvas Operations Architecture

How the canvas domain model relates to the pure operations over it, and
where side effects live. The layout is three layers with dependencies
flowing one way, no cycles:

1. **Domain data** — the document/sprite/group/generation types, the
   serialized forms, and the generation defaults. Types only: no browser
   allocation, no Konva, no rendering.
2. **Pure operations** — focused modules under the canvas operations
   folder, one concern each: raster surfaces, document predicates, sprite
   construction, geometry, bounds, masks, and scene rendering. No store
   access — callers hand in documents and sprites, and pure functions
   return values.
3. **Store side effects** — the document store and job store own
   everything with identity or lifecycle: insertion and splice rules,
   stable composite identity, Konva cache invalidation, command
   snapshots, job submission and callbacks.

Feature contracts (export, Magic Mask, groups, brush, persistence) stay
in their own documents; this one describes the shared operation layer.

## The sprite triplet and its invariants

A sprite carries three same-resolution surfaces — content, mask,
composite — plus transform, opacity, visibility, status, and provenance.
Invariants every construction and mutation path must preserve:

- All three surfaces share one size, the native resolution, never resized.
- The composite is exactly *content drawn through the mask's alpha*,
  produced by the single compositing primitive: clear → source-over
  content draw → destination-in mask draw → state reset → dirty mark.
- Fresh triplets always come from the one factory: opaque white mask,
  composite pre-composited, so a newly-built sprite is fully revealed
  and visible.
- The assembler is the one construction literal. It trusts the triplet
  as-is and never recomposites it — deep-clone duplication relies on
  that, carrying the source's composite over untouched. Any content
  painted onto a triplet after its creation must therefore be
  recomposited through the shared primitive before assembly, or the
  composite is left stale.
- In the live document the composite's identity is stable across
  mutations (rebuilt in place), with an explicit Konva cache
  invalidation after each recomposite; content and mask swap by
  identity so reactive bindings re-render. Fresh surfaces built outside
  the store (deserialization, sprite construction, cut-outs) acquire no
  stage dependencies.

## Geometry and spaces

Three coordinate spaces matter: **world space** (the infinite pannable/
zoomable canvas), a sprite's **local raster space** (its own pixel
coordinates), and offscreen render space (the pixel grid of a flatten,
extract, or scope composite).

Sprite world matrices are computed through throwaway Konva nodes so the
projection matches the live stage's transform order exactly — never
hand-rolled TRS math. Mutable transform instances are fresh per call
and never shared after inversion. Projected corners accumulate through
one shared min/max fold, finalized by flooring the min, ceiling the
max, and keeping at least a 1×1 rect.

Diffusion works best on upright pictures, so past a 45° tilt a committed
transform turns the rasters losslessly to keep the sprite's top edge topmost
(not for text boxes and pending sprites).

## Source inclusion and effective appearance

One scene-source predicate decides which sprites every pass sees:
**effectively visible and non-transient**. Effectively visible means the
sprite's own visibility flag is on and its group, if it has one, is
visible; transient means a pending generation or the Magic Mask frame.
Scene rendering and the bounds passes all select through it, so they can
never disagree about the sprite set. The below-frame variant (sources
strictly under a frame sprite in z-order) restricts the Magic Mask scope
and its flattened cut-out to the same sprite set. One deliberate
exception sits beside the scene renderer: the single-sprite export
operation draws exactly one existing composite regardless of
visibility or status — no source selection, no neighbors — which is
what preserves the sprites panel's hidden/pending download behavior.

Each sprite draws with its own opacity as the draw alpha and its
non-destructive effects as a canvas filter (see
[sprite effects](./sprite-effects.md)) — the same opacity and the same
filter the live stage node applies, so every offscreen pass bakes exactly
what the screen shows. The single-sprite export keeps opacity and effects
but skips the source filtering. The rasters stay untouched; masks, jobs,
hit-testing, and bounds ignore both.

## Bounds variants

Two distinct bounds notions, both
[exact and never rounded](scale-free-canvas.md), serve different
consumers, plus one emptiness test:

- **Full-raster world bounds** — the transformed corners of each
  sprite's entire composite raster, transparent margins included.
  Used by the fitted export, zoom-to-fit, and Magic Mask frame
  adoption.
- **Sampled visible-footprint bounds** — the non-transparent pixels of
  each composite, scanned at reduced resolution (≤ 256 samples on the
  long side, alpha ≥ 10, half-sample edge expansion) and projected
  rotation-aware. Used by the selection fit.
- **Emptiness** — a composite whose sampled footprint is null carries
  no painted pixels at all; this runtime observation backs the
  bake-clip hotkey. Nothing about emptiness is stored.

The mask module keeps a separate **exact stencil footprint** — a
full-resolution alpha scan over an already sprite-sized stencil,
distinct from the sampled pass above and from the Magic Mask /
eyedropper alpha threshold of 8.

## Compositing and mask operations

All content×mask compositing goes through the one primitive described
under triplet invariants — the write funnel, project deserialization,
sprite construction, Magic Mask cut-outs, and the self-check fixtures
alike. Mask operations compose with it:

- **Luminance → alpha** converts the backend's grayscale mask PNG into
  a real-alpha app mask.
- **Soft erase** subtracts a source's alpha through destination-out,
  scaled by an opacity ceiling — the same operation the erase and hide
  brush strokes commit with, preserving byte-exact undo snapshots.
- **Mask mapping into sprite space** composes a sprite's inverse world
  matrix with the mask-to-world transform, resamples at high quality,
  and intersects with painted alpha (the sprite's composite, or the
  flattened picture for a cut-out) to produce its stencil.
- **Removal band** builds a Magic Mask removal's hole and fade from the
  cut-out stencil with the redraw's change-mask builder (see
  [redraw change mask](redraw-change-mask.md#the-band)), computed only
  around the object and placed in the target's space; the patch sprite
  takes the fade as its mask (see
  [object removal](../object-removal.md#the-hole-and-the-fade)).

## Sprite construction

One generic assembler plus one triplet factory back every construction
site: seed/import, empty sprite, text box, deserialization, Magic Mask
cut-outs, duplication, and the three pending variants. A text box's content
is its text drawn into the factory triplet, then recomposited (see
[text boxes](./text-boxes.md#rendering)). Duplication deep-clones
all three surfaces with a new id and idle status. The three pending
builders share one internal construction path and differ exactly in:

| Variant            | Placeholder        | Mask               | Transform              | Provenance      |
| ------------------ | ------------------ | ------------------ | ---------------------- | --------------- |
| generate           | source content     | opaque (factory)   | source-fitting         | null            |
| single redraw      | extract            | scaled source mask | source-fitting         | source as parent|
| selection redraw   | extract            | opaque (factory)   | unrotated rect-fitting | null parent     |

Pending sprites are assembled once at submission and then live through
the preview/completion lifecycle owned by the job store; construction
stays pure and synchronous.

## The shared scene renderer

One spec-driven renderer backs export flattening, redraw extraction,
flatten-in-place, the Magic Mask scope composite, and the Magic Mask cut-out
source (the scene below the frame in a target sprite's own space). A
render spec names:

- **Source** — the document's scene sources, optionally restricted to
  those below a frame sprite.
- **Destination** — one of three mappings: a world offset with uniform
  scale, an arbitrary world rectangle with per-axis output scaling, or
  a source sprite's local space through its inverse world transform.
- **Output** — explicit pixel dimensions and a smoothing quality: high, or
  medium for model inputs (no overshoot at enlarged edges). Both average
  the pixels of a sprite drawn smaller, so thin lines stay whole.
- **Appearance** — always each sprite's own opacity and effects filter.

The renderer composes the destination's pre-matrix with each sprite's
fresh Konva-backed world matrix, draws in z-order, then resets
transform, alpha, filter, and composite operation and marks the output
dirty. A sprite with effects draws clipped to the output pixels it can
reach (its transformed rect, grown by three blur radii): a canvas filter
processes its whole clip region, so an unclipped filtered draw would cost
the full output area for every such sprite.
The public operations are thin wrappers that compute bounds and
dimensions and build the spec:

- **Fixed flatten** — configured canvas size, identity world mapping.
- **Fitted flatten** — content union bounds, off-frame content
  included, always at about 1MP, up or down, with high smoothing;
  blank fallback at the configured size when nothing is visible. The
  PNG export and the project cover are both this render.
- **Native extract / generation-sized extract / rect extract** —
  sprite-local or rect-local rendering; the latter two size their
  output through the generation size contract so the result is
  directly submittable.
- **Scope composite** — below-frame sources only, clipped to the
  frame's world rect, uniformly scaled to about 1MP with high
  smoothing.

Offscreen rendering complements the live stage and never replaces it:
the stage keeps Konva nodes with Vue-driven bindings, while export and
extraction read the same composites through this renderer. The
single-sprite export is not part of this renderer — it is the focused
one-composite operation described under source inclusion above.
