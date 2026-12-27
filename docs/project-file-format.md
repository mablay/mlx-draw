# Project File Format

An MLX Draw project file (`.webp`) is a **still WebP with custom chunks**. Its only image is the document's cover — the finished picture — so every image viewer, file explorer, and OS preview shows exactly that, without animation. The sprite rasters and the JSON metadata live in additional RIFF chunks with MLX Draw's own FourCCs. The WebP container specification tells readers to ignore chunks they do not know, so viewers skip them while the app reads them back. The file is a fully spec-compliant WebP: the RIFF size covers every byte, nothing trails.

## Layout

```
RIFF <size: u32 LE> WEBP            ← size covers the whole file
  VP8X   canvas = cover w/h; flags: alpha 0x10 when the cover carries alpha; no animation flag
  ALPH   (optional) cover alpha
  VP8L | VP8   cover image data      ← the one image viewers show
  CDPF   sprite 0 content
  CDPF   sprite 0 mask
  CDPF   sprite 1 content
  ...    interleaved content/mask per sprite, z-order = JSON array order
  CDPJ   <version: u8> (= 4) <JSON, UTF-8>
```

Standard RIFF chunk framing throughout: FourCC, `u32 LE` size, payload, one pad byte when the payload length is odd (handled on read and write). The custom chunks sit after the image data, the position the WebP container specification reserves for unknown chunks. A reader walks the chunk list, takes the single `CDPJ` chunk for the metadata and the `CDPF` chunks, in order, for the rasters; a cheap sniff only walks chunk headers looking for `CDPJ`.

## Rasters

- **Cover.** The same picture the PNG export renders — the whole document fitted to its visible content, nothing clipped — uniformly scaled to about one megapixel, so saving costs the same however large the document grows. It is the file's image for viewers only; it is never reconstructed into a sprite.
- **`CDPF` chunks — one content + one mask chunk per persistable sprite**, interleaved (`content₀, mask₀, content₁, mask₁, …`). JSON `sprites[i]` maps to `CDPF` chunks `2i` (content) and `2i + 1` (mask); the decoder requires the `CDPF` count to equal `2 · sprites.length`.
- Each `CDPF` payload is a complete, minimal standalone still WebP (`RIFF … WEBP`, a `VP8X` header only when the raster carries an `ALPH` chunk, then the image data) at the surface's **native resolution**. The browser decodes it natively — no wasm/WebP library — into a fresh raster surface of that size.
- The **composite is never stored** — it is derived (`content` × `mask`) and recomputed through the normal write funnel on load; the same shared compositing primitive every other content-through-mask path uses (see [canvas-operations](frontend/canvas-operations.md#the-sprite-triplet-and-its-invariants)).
- Raster geometry is storage-only: sprite transforms (rotation, scale, negative or off-canvas coordinates in infinite world space) live exclusively in the JSON.
- Pending-generation sprites are excluded from encoding; decoded sprites come back in `idle` status.
- Sprite effects are **never baked** into the rasters: the chunks hold each sprite's raw content and mask, and the effect values travel in the JSON, so effects stay editable after a reload.

## Encoding

Every raster (cover and sprites) is encoded with `canvas.toBlob('image/webp', 1)`. Of the resulting single-image WebP only the `ALPH` / `VP8 ` / `VP8L` sub-chunks are kept: ICCP/EXIF/XMP are dropped (Chromium emits an ICCP even at quality 1) along with the browser's own `VP8X`, so the codec controls the container around them.

At quality 1.0 Chromium emits **lossless VP8L**, so round-trips are bit-exact including alpha. The format itself is codec-agnostic — lossy `VP8` + `ALPH` rasters are equally valid on decode. The format guarantee is *visually lossless with byte-exact alpha*; bit-exactness is a property of the Chromium encoder, not of the format. If a browser cannot produce `image/webp` at all (Safari/Firefox fall back to PNG), encoding fails with a clear error instead of silently writing a PNG.

## JSON metadata

The `CDPJ` chunk payload is a version byte followed by the JSON, UTF-8, to the end of the chunk. The JSON is the serialized document (`id`, `name`, `canvasSettings`) plus an ordered `sprites` array — per sprite `id`, `name` (`null` = unnamed; files that lack the key decode as `null`), `transform`, `opacity`, an optional `effects` object (below), an optional `text` object (below), `visible`, `provenance` (runtime status and pixels are not stored) — plus an optional `groups` array (below) and `version` (echoed by the version byte; see Versions). Array order is z-order and raster chunk order: position is the only link between the raster and metadata halves.

### Sprite effects

A sparse `effects` object lists only a sprite's non-neutral effect values: `exposure` (stops, −3..3, neutral 0), `contrast` (0..2, neutral 1), `saturation` (0..2, neutral 1), `hue` (degrees, −180..180, neutral 0), and `blur` (sprite-local pixels, 0..64, neutral 0). A sprite with only neutral effects has no key. On decode a missing key or value is neutral and an out-of-range value is clamped into its range (see [sprite effects](frontend/sprite-effects.md#model)).

### Text boxes

A text box carries a `text` object with its editable record: `content` (the text, `\n` for line breaks), `fontId` (a bundled font), `fontSize` (raster pixels), `color` (`#rrggbb`), `bold`, `italic`, `align` (`left`, `center`, `right`) and `verticalAlign` (`top`, `middle`, `bottom`). Every other sprite has no key. Its content and mask chunks are written like any sprite's, so the cover and the chunk count are unchanged. On decode the stored pixels are kept as they are, never drawn again; an unknown font falls back to the default, sizes are clamped, a bad colour or alignment takes the default, and a value that is not a record with string `content` decodes as a plain sprite (see [text boxes](frontend/text-boxes.md#model)).

### Groups

An optional `groups` array — per group `id`, `name`, `spriteIds` (members in z-order, ascending `sprites` array index), `visible` (hides every member at render and bake time without touching their own flags; anything but `false` decodes as visible), and `collapsed` (the Sprites Panel collapse state; a missing or non-boolean value decodes as expanded). Sprite groups are contiguous blocks in the `sprites` array: every group's members form one consecutive range and `spriteIds` equals those sprites' ids in array order.

The decoder is defensive: a missing or invalid key decodes as no groups, and any entry referencing an unknown sprite id or violating the contiguity invariant is dropped record-by-record (the sprites themselves decode normally) — the tolerance is for hand-edited files, since app-written files satisfy the invariant (every reorder path maintains the record's member order). A pending-generation sprite is excluded from encoding, so a group holding one loses that member on disk; on decode, the affected group is dropped by the same contiguity check (in-memory it never happens — pending sprites stay members).

Decode: find the single `CDPJ` chunk, check its version byte, parse and validate the JSON (its `version` must equal the version byte), check the `CDPF` count, and decode each `CDPF` payload with `createImageBitmap` into a raster surface at its native size.

### Versions

The writer always writes the current version, **5**. Every project saved with version 4 or later opens in all later versions of the app; versions before 4 are rejected.

A file with a **newer** version than the app knows is opened as far as the app understands it, with a warning that stays until closed: parts may be missing, saving here loses them, and the app should be updated. When such a file cannot be read at all, the error asks for the update.

### Extending the format

Every change to the format raises the version, small additions included, so that an older app knows when to warn. No list of capabilities is needed. An older app keeps opening the file, without the new part, when the change is one of these:

- **A new JSON key.** Unknown keys are ignored. The reader gives a missing key a default, which is what older files get.
- **New binary data.** It goes into a chunk with a FourCC of its own, and the JSON entry it belongs to refers to it. Unknown chunks are skipped. `CDPF` stays reserved for the content and mask pairs, because sprites find theirs by position and the count is checked.

Any other change needs a conversion from the previous version in the reader. `id`, `name`, `version` and the version byte keep their place in every version. Each version has a sample file that must always open; samples are added, never changed.

## Storage and lifecycle

- IndexedDB (db `mlxdraw`, store `projects`, key `current`) holds **the exact blob "Save Project" writes** — one artifact, one encode path, one decode path shared by startup restore, upload and opening from the projects folder.
- "Save Project" writes the same blob to the document's file in the connected [projects folder](frontend/projects-folder.md), or downloads it when no folder is connected. The disk file changes only on an explicit save; browser storage also on autosave.
- Autosave writes that blob 1.5 s after the last document mutation and flushes on tab hide / pagehide.
- On startup the app restores from IndexedDB: absent → empty document; corrupt blob → error toast and the empty document stays, with the blob deliberately left in place for possible recovery. Upload goes through the same decode path after a destructive confirm and is refused while a generation is running.

## Known trade-offs

- Opening the file in any image editor and re-saving drops the custom chunks silently — the result is a valid WebP of the cover, but no longer a reconstructable project. The file carries no protection against this; treat it as an archival artifact.
