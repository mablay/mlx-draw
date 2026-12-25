# Models Dialog

The Models dialog is the app's single model-management surface: a
near-fullscreen modal that answers "what is on this machine, what could be
installed, and how much disk does it all take". All model installation
happens here — every other surface (the Generation panel's model dropdown,
the burger menu's Backend rows) is local-only and steers the user into this dialog
when something is missing.

## Layout

A single scrollable modal under a sticky header. The header shows the
title and the backend-reported disk usage: checkpoints total, support
assets total, and the sum. Below it, four sections.

### Features

The opt-in features ([backend side](../backend/features.md)):
captions and Describe, voice prompt, Replace with Blend and Expand, and 3D
Turn. Each row says what the feature does and how large its download is, and
carries an Enable button. **Enable all** enables every feature that is
missing or failed and shows the total size. A running download shows its
progress; a failed one shows its error and a Try again button.

Using a feature that is not enabled opens the feature dialog instead: what
the feature does, its size, **Enable and download**, or **Not now**. The
control stays clickable for this reason. While the model downloads the same
dialog shows the progress; it can be closed, and a toast says when the
feature is ready.

Captions also run by themselves, after a generation. That automatic caption
offers the feature once per browser; after a "Not now" new sprites keep their
default name until the user enables captions or presses the caption button.

### Core models

The models every installation needs: DMD2 LoRA, TAESD decoder, NSFW
detector, CLIP tokenizers, the selection and soft-edge models and the LaMa
object-removal model. They are auto-managed, so there is nothing to install
or delete here, only status: label, status glyph (ready / downloading /
failed / missing) and the cached size. A failed one shows its error and
retries on the next backend start.

### Local models

Every installed checkpoint: label, detected architecture, size, and
source. Two sources exist:

- **Models root** files are user-managed — they show a read-only badge and
  cannot be deleted through the app.
- **HF-cache** entries come from catalog installs and carry a Delete
  button. Deleting is guarded by the destructive confirm and frees real
  disk (the backend removes the cache blobs, not just the links); a toast
  reports the freed bytes. Deleted entries can be re-installed from the
  catalog at any time.

### Remote catalog

The not-yet-installed catalog entries (already-installed ones are hidden —
they appear under Local models). Each entry shows its title, the Hub's
last-month download count at listing time (the listing's popularity
signal, shown without opening Details; bundled fallback entries carry no
count), its size when known, and its distillation keyword flags if any.
Actions per entry:

- **Details** expands the verification response: architecture, embedded
  LoRA/embedding key counts, repo and layout, and a link to the entry's
  Hugging Face model page. Verification is a cheap
  ranged header fetch, done once per entry and cached; a failure shows the
  error and the Hugging Face link inside the expansion, and collapsing and
  re-expanding retries.
- **Install** runs verify → size confirmation → install. The install is a
  long-running synchronous download without progress or cancel, so the
  button shows an indeterminate busy state and only one install can run at
  a time. After it finishes the local list refreshes and the entry moves
  to Local models.

The section header has a search input next to the Refresh button. Search
queries the Hub live (the default list comes from the cached snapshot):
each keystroke commits after a short debounce, Enter commits immediately,
and Escape clears the search and falls back to the default page. A failed
search shows the error line in place of the list.

Catalog results are paginated with an opaque cursor: when a next page
exists, a Load more button at the section bottom appends it to the
current list. Refresh (or clearing the search) resets to the un-searched
first page; a failed Load more keeps the current page and its cursor for
a retry. Install ids are stable slugs, so a searched entry installs
exactly like one from the default list.

## Status and polling

The local model state (installed list, support-asset statuses, disk
usage) comes from the backend's model endpoint, re-fetched on demand
(opening the dialog, Setup Check re-runs, after installs and deletes).
While any support asset reports `downloading` — the startup bootstrapper
at work — the frontend polls the local state every few seconds so rows
flip to ready without a manual refresh; polling stops once nothing is
downloading.

## Relationship to other surfaces

- **Generation panel**: the model dropdown lists installed checkpoints
  only. With nothing installed it shows an inline "No models installed —
  open Models" call-to-action instead of a dropdown. A "Models…" button
  next to the label opens the dialog. Describe, the microphone and the
  submit button of Replace, Blend and Expand open the feature dialog while
  their feature is not enabled.
- **3D Turn**: choosing the tool without the feature opens the feature
  dialog and returns to the select tool.
- **Magic Mask panel**: Remove and Isolate are disabled, with the reason
  in their tooltip, while the LaMa support asset is not ready.
- **Backend section of the burger menu**: the checkpoint row's action is an "Open Models" button;
  the support-assets row ignores features that are not enabled and otherwise
  reflects the same per-asset statuses (downloading
  shows as a background-progress line, DMD2 absence still blocks
  generation).
