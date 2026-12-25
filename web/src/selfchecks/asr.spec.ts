// src/selfchecks/asr.spec.ts
//
// Self-check fixtures for the voice-prompt transport (backend/asr.ts) and
// the useVoiceRecorder state guards.
//
// Executed by the self-check runner (@doc web/src/selfchecks/README.md).
//
// `runAsrSelfCheck` stubs `globalThis.fetch` — no backend needs to be
// running. The recorder checks only exercise the no-mic state guards
// (idle stop/cancel); real capture needs a live browser session.

import { BackendError } from '@/backend/base'
import { transcribeAudio } from '@/backend/asr'
import { useVoiceRecorder } from '@/composables/useVoiceRecorder'
import type { CheckResult } from './sizes.spec'
import { jsonResponse, stubFetch } from './backend.spec'

async function asrFixtures(): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  function check(name: string, pass: boolean, actual: string, expected: string): void {
    results.push({ name, pass, actual, expected })
  }
  const restore = stubFetch((url, init) => {
    if (url.endsWith('/transcribe')) {
      const body = JSON.parse(init?.body as string) as { audio?: string }
      if (body.audio === 'data:audio/wav;base64,QUJD') {
        return jsonResponse(200, { text: 'hello world' })
      }
      if (body.audio === 'bad') {
        return jsonResponse(422, {
          error: {
            code: 'invalid_params',
            message: 'audio is not a decodable WAV: nope',
            details: {},
          },
        })
      }
      if (body.audio === 'down') {
        return jsonResponse(503, {
          error: { code: 'asr_unavailable', message: 'ASR model failed to load', details: {} },
        })
      }
      return jsonResponse(200, { text: '' })
    }
    throw new TypeError('network down')
  })
  try {
    const text = await transcribeAudio('data:audio/wav;base64,QUJD')
    check(
      'transcribeAudio posts the audio and returns the transcript',
      text === 'hello world',
      text,
      'hello world',
    )

    try {
      await transcribeAudio('bad')
      check('422 envelope → typed BackendError', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        '422 invalid_params → typed BackendError',
        err instanceof BackendError &&
          err.code === 'invalid_params' &&
          err.message.includes('decodable WAV'),
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=invalid_params',
      )
    }

    try {
      await transcribeAudio('down')
      check('503 asr_unavailable → typed BackendError', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        '503 asr_unavailable → typed BackendError',
        err instanceof BackendError && err.code === 'asr_unavailable',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=asr_unavailable',
      )
    }

    try {
      // Any audio the stub answers with `{"text": ""}` — the transport must
      // reject an empty transcript as a schema error.
      await transcribeAudio('data:audio/wav;base64,EMPTY')
      check('empty text fails validation', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        'empty text → schema BackendError',
        err instanceof BackendError && err.code === 'schema',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=schema',
      )
    }
  } finally {
    restore()
  }

  // Network failure: fetch rejects (the transport stub throws) → typed
  // BackendError with the network code.
  {
    const restoreNetwork = stubFetch(() => {
      throw new TypeError('network down')
    })
    try {
      await transcribeAudio('data:audio/wav;base64,QUJD')
      check('network failure → typed BackendError', false, 'no throw', 'throw')
    } catch (error) {
      const err = error as BackendError
      check(
        'network failure → typed BackendError',
        err instanceof BackendError && err.code === 'network',
        `code=${err instanceof BackendError ? err.code : 'not BackendError'}`,
        'code=network',
      )
    } finally {
      restoreNetwork()
    }
  }

  // Recorder state guards without touching browser capture APIs: idle stop
  // resolves null, idle cancel is a no-op.
  const recorder = useVoiceRecorder()
  check('recorder starts idle', recorder.state.value === 'idle', recorder.state.value, 'idle')
  const stopped = await recorder.stop()
  check('stop() in idle resolves null', stopped === null, String(stopped), 'null')
  recorder.cancel()
  check(
    'cancel() in idle stays idle',
    recorder.state.value === 'idle',
    recorder.state.value,
    'idle',
  )

  return results
}

export async function runAsrSelfCheck(): Promise<CheckResult[]> {
  const results = await asrFixtures()
  for (const result of results) {
    const message = `[asr] ${result.pass ? 'PASS' : 'FAIL'} ${result.name} — actual ${result.actual}, expected ${result.expected}`
    if (result.pass) console.log(message)
    else console.error(message)
  }
  const failed = results.filter((r) => !r.pass).length
  const summary = `[asr] ${results.length - failed}/${results.length} fixtures pass`
  if (failed === 0) console.log(summary)
  else console.error(summary)
  return results
}
