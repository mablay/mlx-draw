// composables/useVoiceRecorder.ts
//
// Mic capture + transcription pipeline for the voice-prompt feature: records
// from the microphone, encodes the take as a 16 kHz mono 16-bit PCM WAV, and
// POSTs it to the backend's `POST /transcribe` (via backend/asr.ts) which
// answers with the transcript. MediaRecorder is not used — raw PCM is needed
// for the transport contract.
//
// State machine: idle | requesting (mic permission + device setup in
// flight) | recording | transcribing (encode + backend request in flight).
// `start()` begins capture from a user gesture (it also resumes the
// AudioContext, which browsers suspend under autoplay policy);
// `stop()` stops capture immediately (the mic is released in every path)
// and resolves with the transcript. It returns null when nothing usable was
// captured or the transcript is empty after sanitation (control/format
// characters stripped, whitespace collapsed) — the caller maps null to a
// "no speech detected" message — and throws BackendError on any real
// failure (permission denial, malformed audio, backend errors).
//
// A 60 s hard cap auto-stops the recording without a user click and runs
// the same transcribe path; because no one awaits a click promise then, the
// result arrives through the `onAutoStop` option (only fired for the
// auto-stop, never for manual stops). Esc-style cancellation is `cancel()`;
// `release()` drops everything and is safe to call on component unmount.

import { ref } from 'vue'
import type { Ref } from 'vue'

import { transcribeAudio } from '@/backend/asr'

/** 60 s hard cap, shared with the backend's transport contract. */
const MAX_SECONDS = 60
/** Target transport rate of the WAV contract. */
const TARGET_RATE = 16_000

// Inline worklet source: forwards each input block to the main thread.
// postMessage transfers the buffer to avoid a per-block copy.
const WORKLET_SRC = `
class CaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (channel) this.port.postMessage(channel, [channel.buffer])
    return true
  }
}
registerProcessor('capture-processor', CaptureProcessor)
`

type VoiceRecorderState = 'idle' | 'requesting' | 'recording' | 'transcribing'

export interface VoiceRecorderOptions {
  /** Fires when the 60 s cap ends a recording without a user click. */
  onAutoStop?: (result: { text: string | null; error?: unknown }) => void
}

export interface VoiceRecorder {
  state: Ref<VoiceRecorderState>
  start(): Promise<void>
  stop(): Promise<string | null>
  cancel(): void
  release(): void
}

export function useVoiceRecorder(options: VoiceRecorderOptions = {}): VoiceRecorder {
  const state = ref<VoiceRecorderState>('idle')

  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  let captureRate: number | null = null
  let chunks: Float32Array[] = []
  let sampleCount = 0
  let autoStopTimer: ReturnType<typeof setTimeout> | null = null

  function releaseTracks(): void {
    if (autoStopTimer !== null) {
      clearTimeout(autoStopTimer)
      autoStopTimer = null
    }
    if (ctx !== null) {
      void ctx.close().catch(() => {})
      ctx = null
    }
    if (stream !== null) {
      for (const track of stream.getTracks()) track.stop()
      stream = null
    }
  }

  function onChunk(data: Float32Array): void {
    if (state.value !== 'recording' || ctx === null) return
    if (sampleCount >= MAX_SECONDS * ctx.sampleRate) return
    chunks.push(data)
    sampleCount += data.length
  }

  /** Transcribes the captured take; empty/silent takes resolve null. */
  async function transcribeCaptured(take: Float32Array[], rate: number): Promise<string | null> {
    const total = take.reduce((n, c) => n + c.length, 0)
    if (total === 0) return null
    const mono = mergeChunks(take, total)
    const pcm = rate === TARGET_RATE ? mono : await resample(mono, rate)
    const text = sanitizeTranscript(await transcribeAudio(toDataUrl(encodeWav(pcm, TARGET_RATE))))
    return text === '' ? null : text
  }

  /** Common stop path for both the manual click and the 60 s cap. */
  async function finish(autoStop: boolean): Promise<string | null> {
    releaseTracks()
    const take = chunks
    const rate = captureRate ?? TARGET_RATE
    chunks = []
    state.value = 'transcribing'
    try {
      const text = await transcribeCaptured(take, rate)
      state.value = 'idle'
      if (autoStop) options.onAutoStop?.({ text })
      return text
    } catch (err) {
      state.value = 'idle'
      if (autoStop) options.onAutoStop?.({ text: null, error: err })
      throw err
    }
  }

  async function start(): Promise<void> {
    if (state.value !== 'idle') return
    state.value = 'requesting'
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      })
      ctx = new AudioContext()
      // The context starts suspended until a user gesture; start() is one.
      await ctx.resume()
      captureRate = ctx.sampleRate
      const source = ctx.createMediaStreamSource(stream)
      // Zero-gain sink: keeps the capture node pulled by the render graph
      // without monitoring the mic through the speakers.
      const sink = ctx.createGain()
      sink.gain.value = 0
      sink.connect(ctx.destination)
      await connectCapture(ctx, source, sink, onChunk)
      chunks = []
      sampleCount = 0
      state.value = 'recording'
      autoStopTimer = setTimeout(() => {
        void finish(true).catch(() => {})
      }, MAX_SECONDS * 1000)
    } catch (err) {
      releaseTracks()
      state.value = 'idle'
      throw err
    }
  }

  async function stop(): Promise<string | null> {
    if (state.value !== 'recording') return null
    return finish(false)
  }

  function cancel(): void {
    if (state.value !== 'recording' && state.value !== 'requesting') return
    releaseTracks()
    chunks = []
    captureRate = null
    state.value = 'idle'
  }

  function release(): void {
    releaseTracks()
    chunks = []
    captureRate = null
    state.value = 'idle'
  }

  return { state, start, stop, cancel, release }
}

// -- capture node ------------------------------------------------------------

type CaptureNode = AudioWorkletNode | ScriptProcessorNode

async function connectCapture(
  ctx: AudioContext,
  source: MediaStreamAudioSourceNode,
  sink: GainNode,
  onChunk: (data: Float32Array) => void,
): Promise<CaptureNode> {
  try {
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'text/javascript' }))
    try {
      await ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
    const worklet = new AudioWorkletNode(ctx, 'capture-processor')
    worklet.port.onmessage = (event) => onChunk(event.data as Float32Array)
    source.connect(worklet)
    worklet.connect(sink)
    return worklet
  } catch {
    // Fallback: the deprecated ScriptProcessorNode still works everywhere.
    const processor = ctx.createScriptProcessor(4096, 1, 1)
    processor.onaudioprocess = (event) =>
      onChunk(new Float32Array(event.inputBuffer.getChannelData(0)))
    source.connect(processor)
    processor.connect(sink)
    return processor
  }
}

// -- encoding ------------------------------------------------------------------

/**
 * ASR output can carry characters the prompt field and the text encoder
 * have no use for: line breaks, control/format code points (\p{C} — which
 * also covers bidi marks, zero-width spaces, and BOM), line/paragraph
 * separators, and the Unicode replacement glyph. Replace them with spaces,
 * collapse runs of whitespace, and trim — a single-line prompt string.
 * Empty after cleaning means "no speech".
 */
function sanitizeTranscript(text: string): string {
  return text
    .replace(/[\p{C}\p{Zl}\p{Zp}\uFFFD]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function mergeChunks(take: Float32Array[], total: number): Float32Array {
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of take) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

/** OfflineAudioContext resample of one mono buffer to 16 kHz. */
async function resample(samples: Float32Array, fromRate: number): Promise<Float32Array> {
  const length = Math.max(1, Math.ceil((samples.length * TARGET_RATE) / fromRate))
  const offline = new OfflineAudioContext(1, length, TARGET_RATE)
  const buffer = offline.createBuffer(1, samples.length, fromRate)
  buffer.copyToChannel(new Float32Array(samples), 0)
  const source = offline.createBufferSource()
  source.buffer = buffer
  source.connect(offline.destination)
  source.start(0)
  const rendered = await offline.startRendering()
  return rendered.getChannelData(0)
}

/** 16-bit PCM WAV container (mono), matching the backend's `wave` decoder. */
function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeString = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  writeString(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeString(8, 'WAVE')
  writeString(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  writeString(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  let offset = 44
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return buffer
}

/** ArrayBuffer → `data:audio/wav;base64,…` for the JSON transport. */
function toDataUrl(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < view.length; i += chunkSize) {
    binary += String.fromCharCode(...view.subarray(i, i + chunkSize))
  }
  return `data:audio/wav;base64,${btoa(binary)}`
}
