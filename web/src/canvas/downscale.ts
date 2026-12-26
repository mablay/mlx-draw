// canvas/downscale.ts
//
// Shrinks straight (non-premultiplied) RGBA pixels by area averaging: every
// output pixel is the average of the source pixels it covers, partly
// covered ones by their share. Colours are averaged by their alpha, so the
// hidden colours under transparent pixels do not bleed into a soft edge;
// where everything covered is transparent, the hidden colours are averaged
// themselves and stay available under the mask.

/** For each output index: the first source index it covers and the share of each. */
function coverage(source: number, target: number): { start: number; shares: number[] }[] {
  const ratio = source / target
  return Array.from({ length: target }, (_, i) => {
    const from = i * ratio
    const to = Math.min(source, (i + 1) * ratio)
    const start = Math.floor(from)
    const shares: number[] = []
    for (let s = start; s < to; s++) {
      shares.push((Math.min(to, s + 1) - Math.max(from, s)) / ratio)
    }
    return { start, shares }
  })
}

/** Values kept per output pixel: colour × alpha (3), alpha, plain colour (3). */
const CHANNELS = 7

/** `rgba` (straight, `width` × `height`) shrunk to `outWidth` × `outHeight`. */
export function downscaleStraight(
  rgba: Uint8Array,
  width: number,
  height: number,
  outWidth: number,
  outHeight: number,
): Uint8Array {
  const columns = coverage(width, outWidth)
  const out = new Uint8Array(outWidth * outHeight * 4)
  const sums = new Float64Array(outWidth * CHANNELS)
  coverage(height, outHeight).forEach(({ start, shares }, outY) => {
    sums.fill(0)
    shares.forEach((rowShare, dy) => {
      const row = (start + dy) * width * 4
      for (let outX = 0; outX < outWidth; outX++) {
        const column = columns[outX]!
        const at = outX * CHANNELS
        for (let dx = 0; dx < column.shares.length; dx++) {
          const share = rowShare * column.shares[dx]!
          const p = row + (column.start + dx) * 4
          const r = rgba[p]! * share
          const g = rgba[p + 1]! * share
          const b = rgba[p + 2]! * share
          const a = rgba[p + 3]!
          sums[at]! += r * a
          sums[at + 1]! += g * a
          sums[at + 2]! += b * a
          sums[at + 3]! += a * share
          sums[at + 4]! += r
          sums[at + 5]! += g
          sums[at + 6]! += b
        }
      }
    })
    for (let outX = 0; outX < outWidth; outX++) {
      const at = outX * CHANNELS
      const p = (outY * outWidth + outX) * 4
      const alpha = sums[at + 3]!
      for (let k = 0; k < 3; k++) {
        out[p + k] = Math.round(alpha > 0 ? sums[at + k]! / alpha : sums[at + 4 + k]!)
      }
      out[p + 3] = Math.round(alpha)
    }
  })
  return out
}
