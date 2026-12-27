# Iconography

Every symbol in the interface comes from one outline icon set, drawn through
one shared component. This document describes the rules that keep the toolbox,
the panels, the menu and the dialogs looking like one product.

## Vocabulary

Icons are referred to by what they mean, never by how they look. The
vocabulary has six groups:

- **tool** — one per toolbox button (select, magic mask, generate, brush, …).
- **mode** — the Generate, Refine, Replace, Blend and Expand cells of the
  Generation panel's mode switch, drawn before the label. Generate uses the
  same icon as its toolbox button.
- **action** — something a button does (save, delete, download, close, …).
- **effect** — one per sprite appearance button in the Sprites Panel
  (opacity, exposure, contrast, saturation, hue, blur). A non-neutral effect
  highlights its icon in the accent tint.
- **state** — a condition a control shows (visible or hidden, pinned,
  ok, warning, busy, unknown).
- **disclosure** — the collapsed and expanded chevrons.

A single registry maps each meaning to one symbol. Changing a symbol is a
one-line edit there; no other place names artwork. One meaning has exactly one
symbol, and one symbol is never reused for a second meaning — for example the
Generate tool and the describe-a-sprite action are deliberately different.

## Sizes and states

- One stroke weight and one corner style for the whole set.
- Toolbox buttons draw icons at 20 px; panel row buttons at 16 px; inline
  markers next to text at 12–14 px.
- Icons take the surrounding text colour. Idle is muted, hover is brighter,
  the active tool sits on the accent fill, disabled is dimmed. A state change
  is therefore a colour change on the button, never a different glyph style.
- Busy icons rotate; every other icon is static.
- Status colours stay the shared ones: green for ok, amber for warning or
  busy, red for error, grey for missing or unknown.

## Accessibility

Icons are decorative. The button that holds an icon carries the accessible
label, and its tooltip shows the hotkey the user configured when one exists.
An icon-only control without a label is a defect.

## Rules for new icons

- No emoji and no typographic symbols as icons; they render differently per
  platform and cannot take the interface colours.
- Pick a symbol from the same set before drawing a custom one. A custom symbol
  must match the set's stroke, grid and corner style.
- Add the meaning to the registry first, then use it by name.
