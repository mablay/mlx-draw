// tools/eyedropper.ts
//
// Hold-`w` eyedropper sampling. The "composited pixel" is read from the
// world layer's own scene canvas — the surface the user is actually
// looking at, with every visible sprite already blended in their stack
// order and per-sprite opacity — so there is no second compositing pass
// and no per-pixel rework: one 1×1 getImageData per sample, one small
// drawImage per magnifier frame.
//
// Both the sample and the magnifier render map a container-relative CSS
// point onto the world canvas's backing bitmap through the canvas's
// pixel ratio (Konva sizes the bitmap to logical size × ratio).

import type Konva from 'konva'

export interface SampledPixel {
  r: number
  g: number
  b: number
}

/** The world layer's scene canvas element and its pixel ratio, or null when the stage has no world layer. */
export function worldSceneCanvas(stage: Konva.Stage): {
  canvas: HTMLCanvasElement
  pixelRatio: number
} | null {
  const world = stage.findOne('.world-layer') as unknown as Konva.Layer | null
  if (!world) return null
  const scene = world.getCanvas()
  return {
    canvas: scene._canvas,
    pixelRatio: scene.getPixelRatio(),
  }
}

/**
 * The composited world pixel under a client (viewport) point, or null when
 * the point maps outside the world canvas or onto transparency — sampling
 * empty canvas keeps the current brush color instead of producing a color
 * from nothing. Pixels with only trace alpha (below the threshold) count as
 * empty for the same reason: the user aims at visibly painted pixels.
 */
export function sampleCompositedPixel(
  stage: Konva.Stage,
  clientX: number,
  clientY: number,
): SampledPixel | null {
  const scene = worldSceneCanvas(stage)
  if (!scene) return null
  const rect = stage.container().getBoundingClientRect()
  const x = Math.floor((clientX - rect.left) * scene.pixelRatio)
  const y = Math.floor((clientY - rect.top) * scene.pixelRatio)
  if (x < 0 || y < 0 || x >= scene.canvas.width || y >= scene.canvas.height) return null
  const data = scene.canvas.getContext('2d')?.getImageData(x, y, 1, 1)
  if (!data) return null
  const [r, g, b, a] = data.data
  if ((a ?? 0) < 8) return null
  return { r: r ?? 0, g: g ?? 0, b: b ?? 0 }
}

/** A sampled pixel as the hex string the brush color pref (and its `<input type=color>` editor) consumes. */
export function pixelToHex(pixel: SampledPixel): string {
  const channel = (value: number): string => value.toString(16).padStart(2, '0')
  return `#${channel(pixel.r)}${channel(pixel.g)}${channel(pixel.b)}`
}
