// backend/sizes.ts
//
// Generation size contract (@doc docs/backend/size-contract.md) — the frontend
// mirror of `backend/mlxdraw_backend/size_contract.py`. The frontend computes
// all generation dimensions and produces compatible extract/mask sizes before
// submitting; the backend validates and rejects violations with a typed 422
// (`invalid_dimensions`) — never a silent rescale.
//
// Contract: any aspect ratio, pixel area 0.20–5.0 MP (1 MP = 1024² px),
// pixel W and H divisible by 64. With /64-aligned dims the final image maps
// 1:1 onto the pending sprite's content surface at exactly the declared dims.
//
// Lockstep: the fixture dims below duplicate the backend's
// `FIXTURE_DIMS` / pytest rejection cases; the self-check
// (`selfchecks/sizes.spec.ts`) pins accept/reject for both sides' shared list.

export const ALIGNMENT = 64
export const MIN_AREA_MP = 0.2
export const MAX_AREA_MP = 5.0

const MP = 1024 * 1024

/** The area every sprite aims at (@doc docs/backend/size-contract.md#sprite-size). */
const SPRITE_AREA_MP = 1
/** How far above its target an area may land before it is corrected. */
const AREA_TOLERANCE = 1.1

/** Shared fixture dims — must stay identical to the backend's FIXTURE_DIMS. */
export const FIXTURE_DIMS: readonly (readonly [number, number])[] = [
  [1024, 1024], // 1.0 MP square (UI target)
  [832, 1216], // ~0.96 MP portrait
  [1216, 832], // ~0.96 MP landscape
  [512, 512], // 0.25 MP — lowest /64-aligned square above the floor
  [576, 384], // 0.211 MP — near-minimum area
  [3200, 1472], // 4.49 MP — near-maximum area, any ratio allowed
  [1088, 960], // ~1.0 MP, non-square aspect
]

export interface Dimensions {
  width: number
  height: number
}

export class InvalidDimensionsError extends Error {
  readonly reason: string
  readonly width: number
  readonly height: number

  constructor(reason: string, width: number, height: number) {
    super(reason)
    this.name = 'InvalidDimensionsError'
    this.reason = reason
    this.width = width
    this.height = height
  }
}

export function validateDims(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new InvalidDimensionsError('width and height must be integers', width, height)
  }
  if (width % ALIGNMENT !== 0 || height % ALIGNMENT !== 0) {
    throw new InvalidDimensionsError(
      `pixel width and height must be divisible by ${ALIGNMENT}`,
      width,
      height,
    )
  }
  const areaMp = (width * height) / MP
  if (areaMp < MIN_AREA_MP) {
    throw new InvalidDimensionsError(
      `pixel area ${areaMp.toFixed(4)} MP is below the ${MIN_AREA_MP} MP floor`,
      width,
      height,
    )
  }
  if (areaMp > MAX_AREA_MP) {
    throw new InvalidDimensionsError(
      `pixel area ${areaMp.toFixed(4)} MP is above the ${MAX_AREA_MP} MP ceiling`,
      width,
      height,
    )
  }
}

export function isValidDims(width: number, height: number): boolean {
  try {
    validateDims(width, height)
  } catch {
    return false
  }
  return true
}

/**
 * The factor (at most 1) that brings a raster of outside origin or free
 * shape down to the sprite area. A raster within the tolerance keeps its
 * pixels: the app's own pictures land slightly above one megapixel, and
 * resampling them by a few percent would only blur them.
 */
export function spriteScale(width: number, height: number): number {
  const areaMp = (width * height) / MP
  return areaMp <= SPRITE_AREA_MP * AREA_TOLERANCE ? 1 : Math.sqrt(SPRITE_AREA_MP / areaMp)
}

/** The raster size `spriteScale` gives, in whole pixels. */
export function fitSpriteDims(width: number, height: number): Dimensions {
  const scale = spriteScale(width, height)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/**
 * The longest side of a new sprite's raster: the most the app's WebGL
 * renderers draw, and well inside what a WebP frame can hold.
 */
const NEW_SPRITE_MAX_SIDE = 8192
/** Keeps the aspect of a shape without extent finite. */
const MIN_WORLD_SIDE = 1e-9

/**
 * The raster size for a new sprite covering `width`×`height` world units:
 * about one megapixel at that aspect, in whole pixels. Not on the /64 grid
 * of `computeDims`, whose rounding changes the aspect of thin shapes: text
 * and brush strokes drawn on the raster would show it. A shape thinner than
 * 64:1 gets shorter at the side limit instead of longer. Only the aspect
 * counts, so a shape far below one world unit is sized like a large one
 * (@doc docs/backend/size-contract.md#sprite-size).
 */
export function newSpriteDims(width: number, height: number): Dimensions {
  const w = Math.max(MIN_WORLD_SIDE, width)
  const h = Math.max(MIN_WORLD_SIDE, height)
  const scale = Math.min(
    Math.sqrt((SPRITE_AREA_MP * MP) / (w * h)),
    NEW_SPRITE_MAX_SIDE / Math.max(w, h),
  )
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  }
}

/** Below this area a cropped sprite gets a finer raster. */
const CROP_MIN_AREA_MP = 0.8

/**
 * The raster size for a sprite cropped to `kept` raster pixels that cover
 * `onCanvas` world units. From 0.8 MP up the kept pixels stay as they are;
 * a smaller crop gets about one megapixel, shaped to its area on the canvas
 * like any new sprite. A raster that would be coarser on one axis (a
 * strongly stretched or very thin sprite) is refused in favour of the kept
 * pixels, so a crop never loses detail
 * (@doc docs/backend/size-contract.md#sprite-size).
 */
export function croppedSpriteDims(kept: Dimensions, onCanvas: Dimensions): Dimensions {
  const { width, height } = kept
  if ((width * height) / MP >= CROP_MIN_AREA_MP) return { width, height }
  const finer = computeDims(onCanvas.width, onCanvas.height)
  return finer.width < width || finer.height < height ? { width, height } : finer
}

/**
 * Source content's aspect ratio yields best quality between `[0.5, 2]`.
 */
export function withinAspectBound(width: number, height: number): boolean {
  const ratio = width / height
  return ratio >= 0.5 && ratio <= 2
}

/**
 * Aspect-preserving dims at ~`targetMp` MP, rounded to /64 and clamped into
 * the area window, and to at most the tolerance above the target (a very
 * thin shape, whose short side rounds up to one unit, gets shorter instead
 * of larger). Working in /64 units keeps every candidate aligned; the
 * proportional floor/ceil steps can only move the pair towards the window
 * edge it violates, so the result always satisfies the contract.
 */
export function computeDims(aspectWidth: number, aspectHeight: number, targetMp = 1): Dimensions {
  if (!(aspectWidth > 0) || !(aspectHeight > 0) || !(targetMp > 0)) {
    throw new InvalidDimensionsError(
      'computeDims requires positive aspect and target dimensions',
      aspectWidth,
      aspectHeight,
    )
  }
  const ratio = aspectWidth / aspectHeight
  const targetUnits = (targetMp * MP) / (ALIGNMENT * ALIGNMENT)
  let wUnits = Math.max(1, Math.round(Math.sqrt(targetUnits * ratio)))
  let hUnits = Math.max(1, Math.round(Math.sqrt(targetUnits / ratio)))
  const maxAreaMp = Math.min(MAX_AREA_MP, targetMp * AREA_TOLERANCE)
  const maxUnits = Math.floor((maxAreaMp * MP) / (ALIGNMENT * ALIGNMENT)) // 281 at 1 MP
  const minUnits = Math.ceil((MIN_AREA_MP * MP) / (ALIGNMENT * ALIGNMENT)) // 52
  let product = wUnits * hUnits
  let guard = 0
  while (product > maxUnits && guard++ < 10_000) {
    const factor = Math.sqrt(maxUnits / product)
    const nw = Math.max(1, Math.floor(wUnits * factor))
    const nh = Math.max(1, Math.floor(hUnits * factor))
    if (nw === wUnits && nh === hUnits) {
      if (wUnits >= hUnits && wUnits > 1) wUnits -= 1
      else if (hUnits > 1) hUnits -= 1
      else break
    } else {
      wUnits = nw
      hUnits = nh
    }
    product = wUnits * hUnits
  }
  guard = 0
  while (product < minUnits && guard++ < 10_000) {
    const factor = Math.sqrt(minUnits / product)
    const nw = Math.ceil(wUnits * factor)
    const nh = Math.ceil(hUnits * factor)
    if (nw === wUnits && nh === hUnits) {
      if (wUnits <= hUnits) wUnits += 1
      else hUnits += 1
    } else {
      wUnits = nw
      hUnits = nh
    }
    product = wUnits * hUnits
  }
  const dims = { width: wUnits * ALIGNMENT, height: hUnits * ALIGNMENT }
  validateDims(dims.width, dims.height)
  return dims
}
