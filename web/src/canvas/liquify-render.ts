// canvas/liquify-render.ts
//
// The WebGL half of Liquify (@doc docs/liquify.md): draws a liquify grid,
// textured with one raster, onto an offscreen canvas (the live view) or
// into a render target read back as pixels (the commit). The grid's
// positions are in the raster's own pixels, so a view is just a rect of that
// space mapped onto the output.
//
// The live view samples the sprite's composite, premultiplied and
// mip-mapped, at screen resolution. A commit samples content and mask
// separately, un-premultiplied and without mip-maps, one output pixel per
// raster pixel, and writes them straight through (no blending), so the
// warped content and the warped mask stay aligned texel for texel.

import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  ClampToEdgeWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  NearestFilter,
  NoBlending,
  NoColorSpace,
  OrthographicCamera,
  RawShaderMaterial,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  WebGLRenderer,
  WebGLRenderTarget,
  DoubleSide,
  type Texture,
} from 'three'
import type { RasterSurface } from '@/types/canvas'
import { createRasterSurface } from './raster'
import type { LiquifyGrid } from './liquify-mesh'

const VERTEX_SHADER = /* glsl */ `
  precision highp float;
  attribute vec2 position;
  attribute vec2 uv;
  uniform vec4 view;
  uniform float flipY;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec2 clip = (position - view.xy) / view.zw * 2.0 - 1.0;
    gl_Position = vec4(clip.x, clip.y * flipY, 0.0, 1.0);
  }
`

const FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  uniform sampler2D map;
  varying vec2 vUv;
  void main() {
    gl_FragColor = texture2D(map, vUv);
  }
`

/** A rect of the raster's local pixel space. */
export interface LiquifyViewRect {
  x: number
  y: number
  width: number
  height: number
}

function textureOf(canvas: HTMLCanvasElement, live: boolean): CanvasTexture {
  const texture = new CanvasTexture(canvas)
  texture.flipY = false
  texture.premultiplyAlpha = live
  texture.colorSpace = NoColorSpace
  texture.generateMipmaps = live
  texture.minFilter = live ? LinearMipmapLinearFilter : LinearFilter
  texture.magFilter = LinearFilter
  texture.wrapS = ClampToEdgeWrapping
  texture.wrapT = ClampToEdgeWrapping
  texture.needsUpdate = true
  return texture
}

export class LiquifyRenderer {
  readonly canvas: HTMLCanvasElement
  readonly maxSide: number
  private readonly renderer: WebGLRenderer
  private readonly scene = new Scene()
  private readonly camera = new OrthographicCamera()
  private readonly geometry = new BufferGeometry()
  private readonly positionAttribute: BufferAttribute
  private readonly material: RawShaderMaterial
  private readonly liveTexture: CanvasTexture

  constructor(
    private readonly grid: LiquifyGrid,
    viewSource: HTMLCanvasElement,
  ) {
    this.canvas = document.createElement('canvas')
    this.renderer = new WebGLRenderer({
      canvas: this.canvas,
      alpha: true,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    })
    this.renderer.setClearColor(0x000000, 0)
    this.renderer.setPixelRatio(1)
    // One mesh, nothing to sort — and sorting would compute a 3D bounding
    // sphere over positions that are 2D.
    this.renderer.sortObjects = false
    this.maxSide = Math.min(8192, this.renderer.capabilities.maxTextureSize)

    const uvs = new Float32Array(grid.identity.length)
    for (let i = 0; i < grid.identity.length; i += 2) {
      uvs[i] = grid.identity[i]! / grid.width
      uvs[i + 1] = grid.identity[i + 1]! / grid.height
    }
    this.positionAttribute = new BufferAttribute(grid.positions, 2)
    this.geometry.setAttribute('position', this.positionAttribute)
    this.geometry.setAttribute('uv', new BufferAttribute(uvs, 2))
    this.geometry.setIndex(new BufferAttribute(grid.index, 1))

    this.liveTexture = textureOf(viewSource, true)
    this.material = new RawShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        map: { value: this.liveTexture },
        view: { value: [0, 0, grid.width, grid.height] },
        flipY: { value: -1 },
      },
      blending: NoBlending,
      depthTest: false,
      depthWrite: false,
      side: DoubleSide,
    })
    const mesh = new Mesh(this.geometry, this.material)
    mesh.frustumCulled = false
    this.scene.add(mesh)
  }

  private draw(texture: Texture, view: LiquifyViewRect, flipY: number): void {
    this.positionAttribute.needsUpdate = true
    const uniforms = this.material.uniforms
    uniforms.map!.value = texture
    uniforms.view!.value = [view.x, view.y, view.width, view.height]
    uniforms.flipY!.value = flipY
    this.renderer.render(this.scene, this.camera)
  }

  /** The live view of `view` at `width × height`; the result is `this.canvas` (premultiplied alpha). */
  render(view: LiquifyViewRect, width: number, height: number): HTMLCanvasElement {
    const w = Math.max(1, Math.min(this.maxSide, Math.round(width)))
    const h = Math.max(1, Math.min(this.maxSide, Math.round(height)))
    this.renderer.setSize(w, h, false)
    this.renderer.setRenderTarget(null)
    this.renderer.clear()
    this.draw(this.liveTexture, view, -1)
    return this.canvas
  }

  /**
   * One raster warped by the grid at its own size: texels written straight
   * through, read back un-premultiplied. Row 0 of the read-back is the
   * raster's top row, because the commit draws without the live view's flip.
   */
  warpRaster(source: RasterSurface): RasterSurface {
    const { width, height } = this.grid
    const target = new WebGLRenderTarget(width, height, {
      format: RGBAFormat,
      type: UnsignedByteType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: false,
      generateMipmaps: false,
    })
    const texture = textureOf(source.canvas, false)
    try {
      this.renderer.setRenderTarget(target)
      this.renderer.setClearColor(0x000000, 0)
      this.renderer.clear()
      this.draw(texture, { x: 0, y: 0, width, height }, 1)
      const pixels = new Uint8Array(width * height * 4)
      this.renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels)
      const out = createRasterSurface(width, height)
      out.ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), width, height), 0, 0)
      out.markDirty()
      return out
    } finally {
      this.renderer.setRenderTarget(null)
      this.material.uniforms.map!.value = this.liveTexture
      texture.dispose()
      target.dispose()
    }
  }

  dispose(): void {
    this.geometry.dispose()
    this.liveTexture.dispose()
    this.material.dispose()
    this.renderer.dispose()
    // Browsers cap live WebGL contexts, so the context is released at once.
    this.renderer.forceContextLoss()
  }
}
