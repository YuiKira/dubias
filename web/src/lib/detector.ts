import { useSyncExternalStore } from 'react'
import type { Analysis, Bank, Output } from '@lmfpd/shared/types'
import { loadBank, readCompressed } from './static-data'

/** Progress counts compressed bytes. The total is unknown until the manifest arrives. */
export type DetectorDownload =
  | { status: 'idle' }
  | { status: 'loading'; loaded: number; total: number }
  | { status: 'ready' }
  | { status: 'failed' }

type Score = (outputs: Output[]) => Promise<Analysis>
let download: DetectorDownload = { status: 'idle' }
let loading: Promise<Score> | undefined
const listeners = new Set<() => void>()

function publish(next: DetectorDownload) {
  download = next
  for (const listener of listeners) listener()
}

/** One request per score. The worker owns the decoded detector for the page lifetime. */
async function inWorker(bank: Bank, compressed: Uint8Array): Promise<Score> {
  const worker = new Worker(new URL('./fingerprint.worker.ts', import.meta.url), { type: 'module' })
  const unavailable = () => new Error('检测计算无法启动，请刷新页面后重试。')
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onerror = worker.onmessageerror = () => reject(unavailable())
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve()
      worker.postMessage({ id: 0, bank, compressed })
    })
  } catch (error) {
    worker.terminate()
    throw error
  }

  let sequence = 0
  const pending = new Map<number, { resolve: (result: Analysis) => void; reject: (error: Error) => void }>()
  worker.onmessage = ({ data }) => {
    const request = pending.get(data.id)
    if (!request) return
    pending.delete(data.id)
    if (data.error) request.reject(new Error(data.error))
    else request.resolve(data.result)
  }
  worker.onerror = worker.onmessageerror = () => {
    worker.terminate()
    loading = undefined
    for (const request of pending.values()) request.reject(unavailable())
    pending.clear()
    publish({ status: 'failed' })
  }
  return outputs => new Promise((resolve, reject) => {
    const id = ++sequence
    worker.postMessage({ id, outputs })
    pending.set(id, { resolve, reject })
  })
}

// Browsers that block workers can still score locally. Avoid loading a second Wasm
// kernel on the main thread in browsers that support the worker.
async function fallback(bank: Bank, compressed: Uint8Array): Promise<Score> {
  const [{ analyzeSharedOutputs }, { decodeDetector }, { decompress }] = await Promise.all([
    import('@lmfpd/shared/shared-detector'), import('@lmfpd/shared/detector-codec'), import('fzstd'),
  ])
  const detector = decodeDetector(decompress(compressed))
  return async outputs => analyzeSharedOutputs(outputs, bank, detector, { allowPartial: true })
}

async function start(): Promise<Score> {
  let percent = -1
  const [bank, compressed] = await Promise.all([loadBank(), readCompressed('shared_detector.bin', (loaded, total) => {
    const next = Math.floor(loaded * 100 / total)
    if (next === percent) return
    percent = next
    publish({ status: 'loading', loaded, total })
  })])
  try { return await inWorker(bank, compressed) }
  catch { return fallback(bank, compressed) }
}

export function loadDetector(): Promise<Score> {
  if (loading) return loading
  publish({ status: 'loading', loaded: 0, total: 0 })
  loading = start().then(score => {
    publish({ status: 'ready' })
    return score
  }).catch(error => {
    loading = undefined
    publish({ status: 'failed' })
    throw error
  })
  return loading
}

export async function analyze(outputs: Output[]): Promise<Analysis> {
  const score = await loadDetector()
  return score(outputs)
}

export function useDetectorDownload(): DetectorDownload {
  return useSyncExternalStore(listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, () => download)
}
