# Hotkeys

Every keyboard shortcut of the app lives in one central hotkey table. Each
entry names an action, its default key combination, the context it is live
in (its scope), the section it is listed under in the Keyboard Shortcuts
dialog, and an availability condition checked against the live app state at
the moment the key is pressed. The user can rebind any entry; their changes
are stored in the browser and apply everywhere a shortcut is used or shown.

Pointer gestures with modifier keys (for example Shift while turning in 3D
Turn, or Option to reverse a Liquify stroke) belong to the tools' pointer
bindings, not to the hotkey table, and are not configurable.

## Combos

A combo is one key plus an exact set of modifiers (Shift, Option, Command).
Ctrl counts as Command, so the same table works on macOS and elsewhere. The
key is the character the keyboard layout produces, compared without regard
to case, so `Z` with Shift held matches a combo written as `z` plus Shift.
A combo matches only when the pressed modifiers are exactly the combo's
modifiers.

## Scopes and precedence

Each entry belongs to one scope, the context in which it can be live:

| Scope                     | Live while                                    |
| ------------------------- | --------------------------------------------- |
| menu                      | the burger menu is open                       |
| Magic Mask grow step      | the Remove or Isolate grow step is showing    |
| Magic Mask                | a Magic Mask session runs                     |
| 3D Turn                   | a 3D Turn session runs                        |
| Liquify                   | a Liquify session runs                        |
| Crop                      | the Crop tool is active                       |
| Replace area              | a sprite's Replace area is edited             |
| brush                     | the brush tool is active                      |
| global                    | always (subject to each entry's availability) |

When a key is pressed, entries are tried in the order of this table (scope
precedence), and in table order within a scope. The first entry whose combo
matches and whose availability condition holds runs; the browser's own
handling of that key is suppressed. A matching entry whose condition is
false is skipped and the search continues. This is how session keys take a
key from a global action while the session is live: in Liquify, `b` selects
the bloat mode instead of the paint brush, and outside Liquify `b` is the
paint brush again. Likewise, during a Magic Mask session `r` is Remove
instead of the 3D Turn tool, and `i` is Isolate.

## Dispatch

One window-level key listener dispatches the table. It stays silent while
the destructive confirm dialog, the Keyboard Shortcuts dialog, the project
browser or the Project name dialog is open.
While a text field, slider, or other form control has focus, the control
keeps its native keys (including Command+Z as text undo); no table entry
reaches it.

Holding a key repeats its entry, except delete, cut and cancel: they act
once per press. Delete and cut select the next sprite, so a held key would
otherwise empty the canvas; a held Esc would leave a session and also cancel
the running work.

Some focused controls answer selected bindings themselves, with the user's
combos: the Generation Panel's prompt runs generate and redraw, all of that
panel's fields run cancel, and the
Magic Mask grow step's Grow and Fade sliders run Apply (Enter), Remove,
Isolate and Back.

Fixed text-field keys are not part of the table: Enter and Esc while
renaming a sprite or group, and in the Models dialog's search field, and
Esc to cancel a voice recording.

Save (⌘S) and open (⌘O) take the keys from the browser's own save-page
and open-file. Open only shows the project browser
([projects folder](./projects-folder.md#the-project-browser)).

Copy (⌘C) and cut (⌘X) are ordinary table entries. Paste (⌘V) is not: it
is the browser's own paste event, the only way the page receives the
clipboard's contents without a permission prompt, so it cannot be rebound
and does not appear in the shortcuts dialog (see
[clipboard](./clipboard.md#pasting)).

## Cancelling running work

Esc cancels the running generation
([job effects](./job-effects.md#cancellation)), a running
[Patch](./replace-area.md#patch) and a running Describe, which
leaves the prompt as it was. It also hides the
[live preview](./live-preview.md). The entry is global, so an open menu or a live
Magic Mask, 3D Turn, Liquify or Crop session takes Esc first, and the next press
cancels the work. The Models dialog and a voice recording also take their own
Esc first. While nothing runs or shows, the entry leaves the key alone.

## Hold gestures

A hold entry is active only while its key is down. There are two: the
eyedropper (default `w`, with the brush tool active), which samples the
canvas, and the [resolution map](./resolution-map.md) (default `z`).

The dispatcher never runs a hold entry, but while the entry is live it
keeps lower scopes from answering the same key. A dedicated listener arms
it on key-down under the dispatcher's own rules, and disarms it on key-up
of that key (other modifiers may be released first), on release of Command,
or when the window loses focus. The eyedropper also disarms on a tool
change. Command counts because macOS reports no key-up for a key released
while Command is down.

## User configuration

The combo an entry answers to is its effective combo: the user's override
if there is one, otherwise the default. Each entry has at most one combo,
or none when the user unbinds it. An unbound entry never runs and shows no
keycap.

Only overrides are stored, in the browser's local storage under
`mlxdraw-hotkey-overrides`, as a versioned record that maps an entry to its
combo, or to nothing for an unbound entry. Assigning an entry its default
combo removes the override, so later changes to a default reach every entry
the user never touched. Stored data is cleaned when read: unknown entries,
malformed combos and a record of another version are dropped, and Ctrl is
stored as Command.

### Conflicts

Two entries conflict when they share a combo within one scope. Entries in
different scopes may share a combo: precedence decides, as described above.
Where a session scope takes a key from a broader scope (global, or the
Magic Mask session under its grow step), the dialog notes it on the
session entry. The default table has no conflicts.

### Refused combos

The browser never passes some combinations to a page: Command+W, Command+Q,
Command+T, Command+N, Command+Shift+T and Command+Shift+N. The dialog
refuses them. A lone modifier press is not a combo; capture keeps waiting
for a key.

## Displaying shortcuts

Every place that shows a shortcut reads the effective combo, so displays
follow a rebind immediately: toolbox tooltips, the keycaps on panel buttons
(brush modes, Liquify, Magic Mask, 3D Turn), the Magic Mask hint line, and
the Sprites Panel's Group and Ungroup tooltips. Combos display with macOS
glyphs in Apple's order: Option ⌥, Shift ⇧, Command ⌘, then the key, with
letters upper-case and named keys as symbols (⏎ Enter, ⌫ Backspace, ⇥ Tab,
esc). Components never write a keycap or a combo by hand; the web
workspace's quality check rejects literal keycaps and combos in
parentheses in component templates.

## The shortcuts dialog

The burger menu's **Keyboard shortcuts…** row closes the menu and opens a
near-fullscreen modal in the transient layer, styled like the Models
dialog.

- **Header**: title, a filter field (matches the description, the section,
  or the exact combo text), a summary of how many shortcuts differ from the
  defaults, **Reset all** (asks for confirmation first), and a close button.
- **Body**: one section per group (Tools, Brush, Selection & sprites,
  Generation, Replace area, View, History & project, Magic Mask, Liquify, Crop,
  3D Turn, Menu).
  Each row shows the description, the scope when it is not global, any note
  about keys it takes from a broader scope, a dot when it differs from the
  default, and the current combo (a dash when unbound).
- **Row actions**: **Change**, **Unbind** when bound, and **Reset** when
  changed (its tooltip names the default).

**Change** starts capture on that row. The next key combination, Esc and
Enter included, is taken for the row. Cancel or a click outside the row
ends capture. A refused combo shows the reason and keeps capturing. A
combo another entry in the same scope already uses asks inline: Reassign
gives the combo to this row and leaves the other entry unbound; Cancel
keeps everything as it was.

Esc closes the dialog when no capture is running (or first dismisses an
open reassign question). The dialog's own Esc is fixed, because the
dispatcher is silent while the dialog is open.
