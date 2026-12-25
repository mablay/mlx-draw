// backend/geometry.ts
//
// Stateless client for the backend's single-image geometry route
// (`POST /geometry`, MoGe-3 on MLX; @doc docs/backend/geometry.md). Posts the
// multipart shape the segmentation route uses — a `params` JSON string plus
// the `image` RGBA PNG of a sprite's raster — and answers synchronously with
// a coarse grid of camera-space points, the normalised intrinsics, and one
// classification flag per grid cell.
//
// Transport only: the caller (the 3D Turn session) owns busy state and
// meshing. Every failure mode — network error, typed error envelope (422
// `invalid_params`, 503 `geometry_unavailable`), schema mismatch, size
// mismatch of the decoded arrays, the abort — surfaces as a thrown
// BackendError.

import { z } from 'zod'

import { BackendError, fetchJson } from '@/backend/base'

/**
 * Cell classification flags of the answer (@doc docs/backend/geometry.md#cell-classification).
 * Flags 2 (transparent) and 3 (invalid) are never meshed, so only the two
 * drawn flags are named.
 */
export const CELL_KEEP = 0
export const CELL_CUT = 1

/** A decoded geometry answer: typed arrays, ready for meshing. */
export interface GeometryResult {
  /** Grid vertices per row / vertex rows. */
  width: number
  height: number
  /** The uploaded raster's size in pixels. */
  sourceWidth: number
  sourceHeight: number
  /** Normalised pinhole intrinsics of the source image: fx, fy, cx, cy (fractions of width / height). */
  fx: number
  fy: number
  cx: number
  cy: number
  /** Camera space (X right, Y up, looking down −Z), row-major `(height, width, 3)`. */
  points: Float32Array
  /** Row-major `(height − 1, width − 1)` flags, see the CELL_* constants. */
  cells: Uint8Array
}

const responseSchema = z.object({
  width: z.number().int().min(2),
  height: z.number().int().min(2),
  source_width: z.number().int().min(1),
  source_height: z.number().int().min(1),
  intrinsics: z.array(z.array(z.number()).length(3)).length(3),
  points: z.string().min(1),
  cells: z.string().min(1),
})

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** IEEE 754 half → single, one value. */
function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1
  const exponent = (bits >> 10) & 0x1f
  const fraction = bits & 0x3ff
  if (exponent === 0) return sign * fraction * 2 ** -24
  if (exponent === 0x1f) return fraction ? NaN : sign * Infinity
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15)
}

function decodeFloat16(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out = new Float32Array(bytes.byteLength / 2)
  for (let i = 0; i < out.length; i++) out[i] = halfToFloat(view.getUint16(i * 2, true))
  return out
}

export function decodeGeometry(data: unknown): GeometryResult {
  let parsed: z.infer<typeof responseSchema>
  try {
    parsed = responseSchema.parse(data)
  } catch (err) {
    throw new BackendError('schema', 'geometry response failed validation', {
      issues: err instanceof z.ZodError ? err.issues : [],
    })
  }
  const points = decodeFloat16(decodeBase64(parsed.points))
  const cells = decodeBase64(parsed.cells)
  if (
    points.length !== parsed.width * parsed.height * 3 ||
    cells.length !== (parsed.width - 1) * (parsed.height - 1)
  ) {
    throw new BackendError('schema', 'geometry arrays do not match the declared grid', {
      issues: [],
    })
  }
  const k = parsed.intrinsics
  return {
    width: parsed.width,
    height: parsed.height,
    sourceWidth: parsed.source_width,
    sourceHeight: parsed.source_height,
    fx: k[0]![0]!,
    fy: k[1]![1]!,
    cx: k[0]![2]!,
    cy: k[1]![2]!,
    points,
    cells,
  }
}

export async function requestGeometry(
  image: Blob,
  options: { signal?: AbortSignal } = {},
): Promise<GeometryResult> {
  const form = new FormData()
  form.append('params', '{}')
  form.append('image', image, 'sprite.png')
  // A cold start loads the 5 GB model, so the transport limit is generous.
  const timeout = AbortSignal.timeout(180_000)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  const data = await fetchJson<unknown>('/geometry', { method: 'POST', body: form, signal })
  return decodeGeometry(data)
}
