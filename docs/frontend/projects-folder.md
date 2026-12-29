# Projects folder

The user can connect one folder on disk as the **projects folder**. MLX Draw
then lists the projects in it, opens them, and saves each project back into
its own file, instead of downloading a new copy on every save. A project file
is the ordinary project format ([project file format](../project-file-format.md)):
a `.webp` whose visible image is the cover, so the operating system's previews
and any image viewer show the picture.

Connecting a folder is optional. Without one, saving downloads the file and
opening goes through the file picker, as before.

## Browser support and access

Folder access uses the browser's File System Access API, which Chromium-based
browsers (Chrome, Edge) offer. The app already needs Chromium for WebP
encoding, so this adds no new requirement; in other browsers the feature
shows as unavailable and the download path stays.

The user picks the folder in the browser's folder picker, with read and write
access. The browser keeps that folder handle for the site, and MLX Draw
stores it in IndexedDB (database `mlxdraw-folder`, store `folder`, key
`handle`), so the folder stays connected across visits. Nothing outside the
folder is read or written, and only its top level is used: subfolders are
ignored.

Whether access still holds after a reload is the browser's decision. When the
browser asks, it offers "Allow this time", "Allow on every visit" and
"Don't allow":

- With "Allow on every visit" the folder is usable right after a reload.
- Otherwise access lapses with the session. MLX Draw never prompts on its
  own at startup (a prompt needs a click or a key press), so the folder
  shows as needing access until the user saves, or clicks "Allow access"
  in the project browser. The prompt then appears first, before any work.
- "Don't allow", or access the browser reports as denied, disconnects the
  folder.

## Folder states

| State            | Meaning                                                    |
| ---------------- | ---------------------------------------------------------- |
| unsupported      | The browser cannot open folders.                           |
| none             | No folder is connected.                                    |
| needs permission | A folder is connected, but access must be granted again.   |
| ready            | The folder can be listed, read and written.                |

A folder that has been moved or deleted is noticed on the next listing or
save: it is disconnected with a message, and that save downloads instead.

**Disconnect** (in the burger menu, after a confirm) forgets the folder and
the save link. The files on disk stay as they are.

## The save link and the unsaved marker

The **save link** records which file the live document saves to: the
document's id, the file name, and whether the document changed since it was
last saved there. It is stored next to the folder handle (key `link`), so
after a reload — when startup restore brings the same document back from
browser storage — the next save still goes to the same file. The link counts
only while its document id matches the live document's; a new or uploaded
project has no file until its first save.

The **unsaved marker** is the link's "changed" flag. Any document edit after
a save to the file sets it; a save clears it. Swapping in a whole document
(opening, uploading, starting a new project, startup restore) is not an edit.
An edit made while a save is running keeps the marker on, since the file holds
the state the save started from. The burger menu's "Save project" row shows a
dot while the marker is on.

Autosave is unrelated to the folder: it keeps writing browser storage only,
about a second and a half after the last edit. Files on disk change only on
an explicit save.

## Saving

"Save project" (burger menu, ⌘S by default, or the `project-save` action)
encodes the document once and stores it in browser storage as always. Then:

1. **No usable folder** (unsupported, none, or access refused at the prompt):
   the file is downloaded as `<name>.webp`. The first such save in a browser
   that can open folders mentions once that a projects folder can be
   connected in the menu.
2. **Linked document**: the file is overwritten in place. Before writing,
   the existing file's metadata is read (no raster is decoded): if the file
   now belongs to another project — someone saved another project under that
   name — the document is treated as unlinked, so the other project is never
   overwritten. A linked file that has disappeared is simply written again.
3. **Unlinked document**: the **Project name dialog** asks for a name,
   prefilled with the document name unless it is "Untitled". Characters that
   file names cannot hold become underscores. A name whose file already
   holds another project, or any file that is not a project of this
   document, is an inline error and the dialog stays open. Confirming renames
   the document, writes the file and links it. Cancelling saves nothing.

Files are written through the browser's writable stream, which writes to a
temporary file and replaces the target only when the write completes, so a
failed save leaves the previous file intact. The success message names the
file and the folder.

## Save progress

Encoding a project takes time that grows with the number of sprites: every
sprite stores two images (its content and its mask), on top of the cover
image. While "Save project" runs, a status line in the toast area reads
"Saving project… 12 of 30 sprites" above a progress bar that fills as each
sprite is encoded — the count is the sprites the file will hold, the same
sprites the sprites panel lists apart from any still being generated. The
cover is encoded first and not counted. Then the line reads "writing file"
while the file and the browser-storage copy are written. It appears only
after a quarter of a second, so quick saves do not flash it, and disappears
when the save ends, before the success or error message. Pressing Save again
while a save runs does not start a second one; it waits for the running
save. The name dialog of a first save comes before the progress line.
Autosave shows no progress.

## Opening a project

Opening a project from the folder (a card in the project browser, or the
`project-open` action) adopts it through the same path as an upload: it is
refused while a generation is running or unapplied
[Liquify strokes](../liquify.md#the-session) or
[Magic Mask points](../magic-mask.md#the-session) exist, and it clears undo
history and the selection. The document name becomes the file name without `.webp` — the
file name is the truth, so a rename in the operating system's file manager
carries over. The file becomes the document's save target, without unsaved
changes.

## The project browser

The burger menu's "Projects folder" row and ⌘O (by default) open the
project browser, a modal dialog on the transient layer
(the layer of the Models dialog). Esc or a click beside it closes it. What it
shows follows the folder state:

- **unsupported**: an explanation that a browser such as Chrome or Edge is
  needed, and "Upload project file…".
- **none**: what the feature does — MLX Draw reads and writes `.webp`
  projects in one folder the user picks, and nothing outside it — with
  "Choose folder…" and "Upload project file…".
- **needs permission**: "Allow access to “folder”", which shows the
  browser's prompt, and "Choose another folder…".
- **ready**: the folder name, "Change folder…" and a refresh button above a
  grid of the projects, most recently modified first. Each card shows the
  cover, the name, how long ago the file changed, and a "current" badge on
  the live document's file.

Only top-level `.webp` files whose chunk headers carry project metadata are
listed; plain images and other files are skipped. The check reads only chunk
headers. A card's cover is the file itself, shown as an image (WebP viewers
show only the cover), loaded lazily and released when the browser closes.

Opening a card asks "Discard unsaved changes?" first, unless the current
document is saved to its file with no changes since. Reopening the current
file while it has unsaved changes asks to revert to the saved file instead. "Upload project file…"
keeps the upload's own replace confirm.

Renaming, deleting and duplicating projects happen in the operating system's
file manager; the browser has no such actions and no "Save as".

## Burger menu entries

In order: New project; the **Projects folder** row — the folder name,
"Reconnect" with the folder name while access is needed, "Not connected", or
"Not available here" — which opens the project browser and has a
"Disconnect" button while a folder is connected; Upload project…; Save
project (with the unsaved dot); Download PNG; Keyboard shortcuts…. Below a
separator, Safe mode and Backend follow. Opening a project from the folder
goes through the project browser; Upload project… opens a project file from
anywhere on the computer without linking it to the folder.

## Automation

The `project-save` action takes an optional `name` for an unlinked
document's first save into the folder; without it the name dialog opens and
the action resolves only when a person answers it, a dismissed dialog being a
no-op. The `project-open` action opens a file by name and is available only
while the folder is ready. The agent bridge's snapshot reports the folder
state, its name, the live document's file and the unsaved marker
([agent bridge](./agent-bridge.md#snapshots)).
