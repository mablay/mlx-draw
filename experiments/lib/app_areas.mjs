// Runs the app's own area code (web/src/canvas) outside the browser, so an experiment gets the crop, masks and fill the app
// would send. Only the picture's resampling happens on the Python side (areas.py), which calls this with one JSON request on
// stdin and gets one JSON answer on stdout. Pictures travel as files of raw values.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SRC = fileURLToPath(new URL('../../web/src/', import.meta.url))
registerHooks({
  resolve(specifier, context, next) {
    // The project reader imports the canvas library but does not draw with it.
    if (specifier === 'konva') return { url: 'data:text/javascript,export default {}', shortCircuit: true }
    if (!specifier.startsWith('@/')) return next(specifier, context)
    const file = SRC + specifier.slice(2)
    return next(pathToFileURL(existsSync(`${file}.ts`) ? `${file}.ts` : file).href, context)
  },
})

/** The part of a canvas the area code uses: whole-picture pixel access. */
class PixelCanvas {
  constructor(width, height, data = new Uint8ClampedArray(width * height * 4)) {
    Object.assign(this, { width, height, data })
  }
  getContext() {
    return {
      canvas: this,
      getImageData: () => ({ data: this.data }),
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (image) => { this.data = image.data },
      drawImage() {},
    }
  }
}
globalThis.document = { createElement: () => new PixelCanvas(0, 0) }

const surface = ({ file, width, height }) => {
  const canvas = new PixelCanvas(width, height, new Uint8ClampedArray(readFileSync(file)))
  return { width, height, canvas, ctx: canvas.getContext(), markDirty() {} }
}
const floats = (file) => new Float32Array(new Uint8Array(readFileSync(file)).buffer)
const save = (file, values) => writeFileSync(file, new Uint8Array(values.buffer, values.byteOffset, values.byteLength))

const commands = {
  async sizes({ width, height }) {
    return (await import('@/backend/sizes')).computeDims(width, height)
  },
  async schedule({ retain, effort }) {
    const { redrawSchedule } = await import('@/backend/quality')
    const { DEFAULT_RETAIN_PERCENT } = await import('@/types/canvas')
    return redrawSchedule(retain ?? DEFAULT_RETAIN_PERCENT, effort ?? undefined)
  },
  async fullSchedule() {
    return (await import('@/backend/quality')).schedule
  },
  async refineMask({ user, width, height, padding, maskOut }) {
    const { buildChangeMask } = await import('@/canvas/changeMask')
    const { DEFAULT_PADDING_PERCENT } = await import('@/types/canvas')
    const band = { grow: 0, fade: 0, edge: 0, protect: false }
    save(maskOut, buildChangeMask(floats(user), width, height, band, padding ?? DEFAULT_PADDING_PERCENT).values)
    return {}
  },
  async replaceCrop({ area }) {
    const { planReplaceCrop } = await import('@/canvas/replaceMask')
    const { width, height } = area
    const scene = { x0: 0, y0: 0, x1: width, y1: height }
    return planReplaceCrop({ content: { width, height } }, 'replace', scene, surface(area))
  },
  async replaceMask({ user, width, height, longer, maskOut, stripOut }) {
    const { buildReplaceShapeMask } = await import('@/canvas/replaceMask')
    const { STRIP_PX, stripBeside } = await import('@/canvas/edgeStrip')
    const { values } = buildReplaceShapeMask(floats(user), width, height, 'replace', longer, 1)
    save(maskOut, values)
    save(stripOut, stripBeside(Uint8Array.from(values, (v) => (v > 0 ? 1 : 0)), width, height, STRIP_PX, 1))
    return {}
  },
  async expandPlan({ width, height, extension }) {
    return (await import('@/canvas/expandPlan')).planExpand(width, height, extension)
  },
  async expandMask({ canvas, rect, outer, maskOut, stripOut, fillOut }) {
    const { buildExpandMask, rowMeanFill, withExpandStrip } = await import('@/canvas/expandMask')
    const picture = surface(canvas)
    const built = buildExpandMask(picture.canvas.data, canvas.width, canvas.height)
    if (!built.ok) return built
    const mask = withExpandStrip(built.mask, rect)
    save(maskOut, mask.values)
    save(stripOut, mask.strip ?? new Float32Array(mask.values.length))
    save(fillOut, rowMeanFill(picture, outer).ctx.getImageData().data)
    return { ok: true }
  },
  /** Opens a project as the app does; only the pictures themselves are not decoded. */
  async readProject({ file }) {
    globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} })
    const { decode, PROJECT_FORMAT_VERSION } = await import('@/project/codec')
    const { meta, triplets } = await decode(new Uint8Array(readFileSync(file)).buffer)
    return { meta, rasters: triplets.length, currentVersion: PROJECT_FORMAT_VERSION }
  },
}

const { command, ...request } = JSON.parse(readFileSync(0, 'utf8'))
process.stdout.write(JSON.stringify(await commands[command](request)))
