// canvas/turn-render.ts
//
// The WebGL half of 3D Turn (@doc docs/turn-3d.md): draws a turn mesh, posed
// and projected into a rect of the sprite's local raster space, onto an
// offscreen canvas. One renderer serves the live session (screen
// resolution, re-rendered on pose changes) and the commit (the source's
// native detail).
//
// Drawing: the texture is the sprite's composite, premultiplied. Pass one
// draws texels with alpha at or above one half, opaque and depth-writing,
// so the nearest surface wins; pass two blends the softer edge texels over
// it without writing depth. A texture lookup by cell coordinate tints the
// stretched (cut) cells when the highlight is on.

import {
  BufferAttribute,
  BufferGeometry,
  Camera,
  CanvasTexture,
  CustomBlending,
  DataTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  NearestFilter,
  NoColorSpace,
  OneFactor,
  OneMinusSrcAlphaFactor,
  RedFormat,
  Scene,
  ShaderMaterial,
  UnsignedByteType,
  WebGLRenderer,
  ClampToEdgeWrapping,
} from 'three'
import {
  clipPlanes,
  poseMatrix,
  projectionMatrix,
  type LocalRect,
  type TurnCutMode,
  type TurnMesh,
  type TurnPose,
} from './turn-mesh'

const VERTEX_SHADER = /* glsl */ `
  attribute vec2 cell;
  varying vec2 vUv;
  varying vec2 vCell;
  void main() {
    vUv = uv;
    vCell = cell;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D map;
  uniform sampler2D flags;
  uniform vec2 flagSize;
  uniform float highlight;
  uniform float softPass;
  varying vec2 vUv;
  varying vec2 vCell;
  void main() {
    vec4 c = texture2D(map, vUv);
    if (softPass < 0.5) {
      if (c.a < 0.5) discard;
    } else {
      if (c.a >= 0.5 || c.a <= 0.0) discard;
    }
    float flag = texture2D(flags, (floor(vCell) + 0.5) / flagSize).r * 255.0;
    if (highlight > 0.5 && flag > 0.5 && flag < 1.5) {
      c.rgb = mix(c.rgb, vec3(1.0, 0.35, 0.0) * c.a, 0.45);
    }
    gl_FragColor = c;
  }
`

export interface TurnRenderRequest {
  pose: TurnPose
  mode: TurnCutMode
  highlight: boolean
  /** The local raster rect to render. */
  view: LocalRect
  /** Output size in pixels. */
  width: number
  height: number
}

export class TurnRenderer {
  readonly canvas: HTMLCanvasElement
  private readonly renderer: WebGLRenderer
  private readonly scene = new Scene()
  private readonly camera = new Camera()
  private readonly geometry = new BufferGeometry()
  private readonly texture: CanvasTexture
  private readonly flagTexture: DataTexture
  private readonly materials: ShaderMaterial[]
  private readonly meshes: Mesh[]
  private readonly stretchIndex: BufferAttribute
  private readonly holesIndex: BufferAttribute
  readonly maxSide: number

  constructor(
    private readonly mesh: TurnMesh,
    textureCanvas: HTMLCanvasElement,
  ) {
    this.canvas = document.createElement('canvas')
    this.renderer = new WebGLRenderer({
      canvas: this.canvas,
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    })
    this.renderer.setClearColor(0x000000, 0)
    this.renderer.setPixelRatio(1)
    this.maxSide = Math.min(8192, this.renderer.capabilities.maxTextureSize)

    this.texture = new CanvasTexture(textureCanvas)
    this.texture.flipY = false
    this.texture.premultiplyAlpha = true
    this.texture.colorSpace = NoColorSpace
    this.texture.generateMipmaps = true
    this.texture.minFilter = LinearMipmapLinearFilter
    this.texture.magFilter = LinearFilter
    this.texture.wrapS = ClampToEdgeWrapping
    this.texture.wrapT = ClampToEdgeWrapping
    this.texture.needsUpdate = true

    const cellCols = mesh.cols - 1
    const cellRows = mesh.rows - 1
    this.flagTexture = new DataTexture(
      mesh.cellFlags,
      cellCols,
      cellRows,
      RedFormat,
      UnsignedByteType,
    )
    this.flagTexture.magFilter = NearestFilter
    this.flagTexture.minFilter = NearestFilter
    this.flagTexture.generateMipmaps = false
    this.flagTexture.unpackAlignment = 1
    this.flagTexture.needsUpdate = true

    this.geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3))
    this.geometry.setAttribute('uv', new BufferAttribute(mesh.uvs, 2))
    this.geometry.setAttribute('cell', new BufferAttribute(mesh.cellCoords, 2))
    this.stretchIndex = new BufferAttribute(mesh.stretchIndex, 1)
    this.holesIndex = new BufferAttribute(mesh.holesIndex, 1)
    this.geometry.setIndex(this.stretchIndex)

    const make = (soft: boolean): ShaderMaterial => {
      const material = new ShaderMaterial({
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        uniforms: {
          map: { value: this.texture },
          flags: { value: this.flagTexture },
          flagSize: { value: [cellCols, cellRows] },
          highlight: { value: 0 },
          softPass: { value: soft ? 1 : 0 },
        },
        side: DoubleSide,
        depthTest: true,
        depthWrite: !soft,
        transparent: soft,
      })
      if (soft) {
        material.blending = CustomBlending
        material.blendSrc = OneFactor
        material.blendDst = OneMinusSrcAlphaFactor
        material.blendSrcAlpha = OneFactor
        material.blendDstAlpha = OneMinusSrcAlphaFactor
        material.premultipliedAlpha = true
      }
      return material
    }
    this.materials = [make(false), make(true)]
    this.meshes = this.materials.map((material) => {
      const object = new Mesh(this.geometry, material)
      object.matrixAutoUpdate = false
      object.frustumCulled = false
      this.scene.add(object)
      return object
    })
  }

  /** Draw one view; the result is `this.canvas` at `width × height` (premultiplied alpha). */
  render(request: TurnRenderRequest): HTMLCanvasElement {
    const width = Math.max(1, Math.min(this.maxSide, Math.round(request.width)))
    const height = Math.max(1, Math.min(this.maxSide, Math.round(request.height)))
    this.renderer.setSize(width, height, false)

    this.geometry.setIndex(request.mode === 'holes' ? this.holesIndex : this.stretchIndex)

    const model = poseMatrix(request.pose)
    for (const object of this.meshes) {
      object.matrix.copy(model)
      object.matrixWorldNeedsUpdate = true
    }
    const { near, far } = clipPlanes(request.pose)
    this.camera.projectionMatrix.copy(
      projectionMatrix(this.mesh, request.pose, request.view, near, far),
    )
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    for (const material of this.materials) {
      material.uniforms.highlight!.value = request.highlight ? 1 : 0
    }
    this.renderer.render(this.scene, this.camera)
    return this.canvas
  }

  dispose(): void {
    this.geometry.dispose()
    this.texture.dispose()
    this.flagTexture.dispose()
    for (const material of this.materials) material.dispose()
    this.renderer.dispose()
    // Browsers cap live WebGL contexts, so the context is released at once.
    this.renderer.forceContextLoss()
  }
}
