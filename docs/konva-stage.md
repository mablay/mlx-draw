# Working with the Konva Stage

The canvas is a single vue-konva Stage; Vue renders its layers and nodes
declaratively, but Konva owns the actual rendering, the hit graph, and the
event timing. Most recurring pitfalls come from that split. This document
records the behaviors that repeatedly cost debugging time, so future work
on stage-level features can avoid rediscovering them. The layer stack
itself is specified in [ux-layout](ux-layout.md#layering-model).

## 1. Hit-testing and the listening flag

`stage.getIntersection` walks layers top-down and skips every layer marked
`listening: false`. Two consequences:

- Any full-canvas decorative layer (a tint, a grid, a ghost) must be
  `listening: false` at layer level. A hit-testable full-canvas overlay
  swallows every hit test on the stage — painting, selection, and every
  overlay's own target resolution die silently, with no error anywhere.
- Individual nodes can opt out with the same flag; a node that is not
  listening is invisible to hit tests even inside a listening layer.

Layers that draw screen-space-sized strokes (cursor rings, preview
rects) should divide widths, radii, and dash lengths by the stage zoom so
they stay a constant pixel size at any zoom level.

## 2. vue-konva mount timing

The Stage component swaps its detached placeholder container for the real
DOM wrapper in the Stage component's *own* mounted hook, which runs
**after** a child layer's mounted hook. Grabbing `stage.container()` in a
child's `onMounted` therefore binds DOM listeners to a div that never
enters the document: everything works after an HMR remount and is dead on
a fresh page load — the worst failure mode, because HMR "confirms" the
code works.

The reliable pattern is to bind container listeners after a tick:

- `await nextTick()` before resolving the container, guarded against
  unmount;
- resolving the stage via `layer.getNode().getStage()` is safe in a
  child's `onMounted` without any tick — the stage node exists since
  setup, only its DOM container is late.

## 3. Reactivity versus Konva redraws

<a id="reactivity"></a>

Vue components configure Konva nodes from reactive data; when a reactive
input changes, vue-konva updates the node's attributes and schedules a
redraw of that node's layer. But only attribute-level changes trigger
this — canvas pixel mutations are invisible to Vue, because
`HTMLCanvasElement` and its 2D context are host objects that Vue's
reactivity never wraps (reading them through a reactive proxy returns the
raw object, so 2D calls work unchanged).

Two established consequences, both load-bearing:

- Surfaces that change pixels are swapped **by identity**: every raster
  write goes through the document store's write funnel, which replaces
  the surface with a fresh instance so reactive bindings see an
  attribute change and re-render. New code that mutates a bound raster
  surface in place will render stale pixels with no error.
- Surfaces that are deliberately mutated in place (the composite that
  WorldLayer displays) need an explicit Konva cache invalidation after
  each recomposite, because the binding never re-fires for them. The
  recomposite itself is one shared compositing primitive shared by every
  content-through-mask path; its invariants are specified in
  [canvas-operations](frontend/canvas-operations.md#the-sprite-triplet-and-its-invariants).

Overlays that key on the pointer position re-evaluate only on the next
pointermove: Konva-side state that changes while the pointer is
stationary (a stroke committing, a sprite moving, a mask updating)
shows up one pointer event later. Hover-driven overlays should tolerate
roughly one event of staleness rather than adding per-frame redraw
machinery.

## 4. Compositing inside a layer

A layer renders its nodes onto one shared canvas, in template order, and
the per-node `globalCompositeOperation` applies against whatever is
already on that canvas. This enables alpha-preserving tints without any
pixel readback: draw the shape whose alpha should drive visibility
first (e.g. a mask surface, white with per-pixel alpha), then draw a
rect covering the viewport filled with the tint color and
`globalCompositeOperation: 'source-in'`. The result is the rect's color
multiplied by the shape's per-pixel alpha — destination color is
discarded, so the source shape's own RGB does not matter.

Keep such a layer free of unrelated content: every earlier node
participates in the composite, and anything drawn after the tint rect is
unaffected by it only because it draws normally on top.

## 5. Pointer state and hover

DOM chrome (panels, dialogs) sits above the stage in the page's stacking
order, so moving the pointer from canvas onto any panel fires
`pointerleave` on the stage container. The container's
`pointerenter`/`pointerleave` pair is therefore the exact
"over the canvas, not over chrome" signal, and hover-dependent overlays
should read it rather than inferring from mouse coordinates.

The container-relative screen point is also the coordinate space that
`stage.getIntersection` consumes. Map it to world space by inverting the
stage's absolute transform (`screen = world · zoom + pan`), and into a
target node's local pixels by inverting that node's absolute transform —
Konva owns the matrix math, including the degrees-vs-radians rotation
convention, so no code should hand-roll matrices.

## 6. Verifying stage features in a browser

Semantic state and pixels can be inspected through the
[agent bridge](frontend/agent-bridge.md), whose stage capture draws the
registered stage synchronously and includes the viewport, selection, and
tool overlays but no panels. Real pointer and keyboard behavior is the one
thing the bridge does not replace.

Stage behavior (hover, hit-testing, tints, cursor state) can be verified
without a human: run the dev server, attach a headless Chromium via
remote debugging, and drive it over the CDP —
`Input.dispatchKeyEvent` for hotkeys, `Input.dispatchMouseEvent` for
hover and strokes, `Page.captureScreenshot` for visual checks. Two
caveats:

- Keyboard events do not move the pointer. Hover-dependent UI (cursor
  ring, mask view, gesture HUD) needs an explicit `mouseMoved` dispatch
  before it will render.
- Browser profiles persist UI preferences in localStorage. Reusing a
  profile across sessions starts the app with the previous session's
  brush mode and sizes; use a fresh profile when a test depends on
  defaults.
