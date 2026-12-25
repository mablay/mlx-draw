// backend/inpaint.ts
//
// Stateless client for the backend's object-removal fill route
// (`POST /inpaint`, Big-LaMa on MLX; @doc docs/backend/inpainting.md#the-route).
// Posts the picture and its hole as two blobs at the same size and answers
// the filled picture as a PNG blob at that size. The hole is every mask
// pixel above 0: an alpha-bearing mask is read by its alpha, any other by
// its luminance. Pixels outside the hole come back exactly as sent, so the
// caller blends the answer through its own fade.
//
// Transport only: the caller (Magic Mask's removal) owns busy state and
// sprite creation. Every failure (network error, typed error envelope with
// 422 `invalid_params` or 503 `inpainting_unavailable`, the 30 s abort)
// surfaces as a thrown BackendError, so the caller has one error path.

import { fetchBlob } from '@/backend/base'

export async function inpaintFill(
  image: Blob,
  hole: Blob,
  options: { signal?: AbortSignal } = {},
): Promise<Blob> {
  const form = new FormData()
  form.append('image', image, 'image.png')
  form.append('mask', hole, 'mask.png')
  // The caller's signal (session cancel) aborts alongside the fixed 30 s
  // transport timeout; the first fill also loads the model.
  const timeout = AbortSignal.timeout(30_000)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  return fetchBlob('/inpaint', { method: 'POST', body: form, signal })
}
