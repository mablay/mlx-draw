# Sprite Groups

Sprite groups organize a crowded sprite stack into named units without
introducing hierarchy. A group is a **contiguous block in the flat sprite
array**: the Sprites Panel's group order is the canvas render order, and a
sprite belongs to at most one group. Groups add exactly one render semantic —
a group-wide, non-destructive visibility switch — plus panel and selection
behavior on top of the existing flat z-order.

## Data model

```
groups: [{ id, name, spriteIds, visible, collapsed }]   // on the document
```

- `spriteIds` are the members in z-order within the block (ascending array
  index); `visible` hides every member when false, without touching the
  members' own visibility flags; `collapsed` is the Sprites Panel collapse
  state of the group header.
- **Contiguity invariant.** Every group's members form one consecutive range
  in `document.sprites`, and `spriteIds` equals those sprites' ids in array
  order. Every group mutation routes through the store actions that
  maintain both properties, and every z-order reorder maintains the
  membership order too: a within-block member move reorders members inside
  the block, so the record's `spriteIds` follows the array order. There is
  no nesting — one level only — and a single total z-order is preserved
  throughout (Konva child order, the codec's frame pairing, and all splice
  rules keep reading plain array order).
- Group order inside the `groups` array is **not** semantic — the block's
  position in `sprites` defines render order.
- Descendants stay with the entity. Sprites derived from a member (redraw,
  duplicate, empty sprite over a sprite, mask cut-out) are inserted directly above their source inside
  the block and join the group. A multi-source redraw joins the group only
  when all selected sprites share one group, else it lands on top of the
  stack ungrouped.

## Store primitives

All of these live on the document store; the structural ones are the only
sanctioned ways to touch group records:

- `createGroups(spriteIds)` — splices members into one contiguous block at
  the topmost member's position and appends the record.
- `dissolveGroup(groupId)` — removes the record; members stay in place as
  loose rows.
- `ungroupSprites(spriteIds)` — members leave their group and become loose
  rows. A member at a block edge stays in place; a member strictly between
  two remaining members is relocated to the nearer block edge (ties →
  above) so the remaining members stay contiguous.
- `moveSpritesToGroup(spriteIds, groupId, targetIndex)` — splices sprites
  into the target block at the drop z-position, clamped so the block stays
  contiguous.
- `reorderGroup(groupId, targetIndex)` — splices the member range as a unit;
  blocks never split, other blocks are never cut through.
- `removeFromGroups(spriteIds)` — drops ids from every group's membership;
  an emptied record disappears. The maintenance helper behind deletes and
  regroupings.
- `setGroupMembership(groupId, spriteIds)` — replaces one group's
  membership order, name and visibility untouched: the maintenance helper
  behind the reorder command's membership-only snapshots (an undo must
  never restore a whole record and clobber a later rename).
- `applySpriteOrder(order)` — rewrites the sprite array to a given id
  order; the helper behind command undo/redo that snapshots full z-orders.
- `renameGroup` — a plain state op, deliberately not undoable (consistent
  with per-sprite rename).
- `setGroupVisible` — the write funnel behind the group visibility command;
  the undoable transition itself is the command (see Commands and undo
  below).
- `insertSpriteAbove(sourceId, sprite)` — descendant placement: splices
  directly above the source and extends the source group's `spriteIds`.
- `findGroupOf(spriteId)` — lookup.

## Commands and undo

Five undoable command kinds cover the structural changes: `createGroup`,
`deleteGroup` (deletes the record **and all member sprites** as one unit;
undo restores both), `moveSpritesBetweenGroups` (including ungroup = move to
no group), `reorderGroup`, and `reorderSprites` (one nudge press of any
selection shape, or one within-block panel drop — full before/after z-order
plus membership-only group snapshots, so the record's member order always
stays equal to array order). Group visibility is undoable
(`setGroupVisibility`, one press one entry); within-block member reorder is
undoable with it. Group rename and per-sprite rename remain plain state ops, and so does
collapsing or expanding a group: it is saved and autosaved with the
document but never enters the undo history, and an undo that restores a
group record keeps the group's current collapse state. Individual
member deletes go through the normal `deleteSprites` command — the member
leaves its group, and an emptied group record disappears; undo restores
both. Hotkeys: ⌘G groups the current selection (2+ sprites), ⌘⇧G ungroups
the selected members.

## Sprites Panel

The panel shows the reversed (top-of-z-first) list as a sequence of group
header rows and loose sprite rows; an expanded group renders its member rows
indented inside the block.

- **Header row**: collapse chevron, name (double-click to rename inline),
  member count, group visibility toggle, delete button. Clicking the header
  body selects all members; shift-click adds or toggles. Member rows of a
  hidden group are dimmed; each member's own visibility toggle keeps
  showing its own flag.
- **Hovering a sprite row** blinks the sprite's outline on the canvas once,
  for about half a second, to show where it is without selecting it. Hidden
  sprites blink too. Moving the pointer in with a button held does nothing.
- **Group/Ungroup affordances** appear in the panel header when the current
  selection makes them applicable.
- **Collapse state** is stored on the group record, so it survives reload
  and travels with the project file. Toggling it is not undoable.
- **Drag** extends the native HTML5 drag-and-drop with block-aware drop
  semantics: dragging a header reorders the block; dragging a member within
  its block reorders z (one undoable reorder command, membership order kept
  in sync); dropping a member row on another group moves it
  there; dropping a loose row onto another sprite row groups the pair;
  dropping a member outside any block ungroups it. Rows always carry their
  real array indices — the rendered row list never substitutes for the
  underlying order, because header rows shift it and collapsed rows hide it.

## Selection semantics

Only the panel display and the canvas click-selection read the collapse
state — hit-testing, tools, and the marquee never do.

- Click on a member of a **collapsed** group selects all members — at
  pointer-down, so the drag that follows moves the whole block through the
  normal multi-sprite drag path.
- Click on a member of an **expanded** group (or a loose sprite) selects
  the individual.
- **Ctrl+click** always selects the individual and expands its group in the
  panel.
- **⌘+click** selects the sprite and every sprite that lies fully inside its
  rectangle, whatever their groups, and expands the clicked sprite's group in
  the panel. Only placement counts: empty and hidden sprites are included,
  and stacking order does not matter. Dragging moves them together.
  **⌘⇧+click** adds the same sprites to the selection and **⌘⌥+click** removes
  them from it.
- The z-order nudge hotkeys (`,` / `.`) clamp a member at its block's
  edges; a selection that covers a whole group moves the block as a unit.

## Group visibility

`group.visible` is the one render semantic a group carries. A sprite is
**effectively visible** when its own flag is on and its group (if any) is
visible. The live stage, the canvas flatten/export, every redraw extract,
the Magic Mask scope, the bounds passes, and every action that requires a
visible sprite (flatten, 3D Turn, Liquify, Magic Mask adoption, merge,
zoom to selection) all read effective visibility, so a hidden group's
members disappear everywhere at once. Hiding a group never writes the
members' own flags: showing it again restores exactly the members that
were shown before, and an individually hidden member stays hidden.

Per-sprite downloads are offered for pending and hidden rows as well,
which is exceptional regardless of group membership: a pending row exports
its current placeholder/preview frame and a hidden sprite — or a member of
a hidden group — exports as if visible. Group visibility does not affect
masks or jobs. A group visibility press is undoable: one press is one
command with the group's own flag before and after.

**Flatten keeps the membership.** A group contributes no appearance beyond
visibility, and a sprite can only be flattened while it is effectively
visible, so flattening a member bakes its own opacity and effects into its
content (resetting both) and leaves it in its group.

There is deliberately no group transform concept: transforming "the group"
is a batch transform on all members via the existing multi-sprite selection.

## Selection-bbox redraw

With 2+ sprites selected, redraw acts as if a fresh empty sprite were placed
over the selection's combined bounds and redrawn at its own ~1MP native
resolution: the extract is the flattened composite inside the combined
world bbox, the pending sprite covers the bbox with an all-white mask, and
provenance records the redraw with a null parent (multi-parent lineage is
not modeled). Independent of groups except for placement — see Descendants
above.

## Persistence

The `groups` key in the project-file JSON metadata
(`{ id, name, spriteIds, visible, collapsed }`; a record without
`collapsed` decodes as expanded, a record without `visible` decodes as
visible). The decoder is defensive — it drops entries referencing unknown
sprite ids or violating the contiguity invariant — but app-written files
never violate it: every reorder path maintains the record's member order.
Raster ↔ metadata pairing is untouched; autosave picks the key up
automatically.
