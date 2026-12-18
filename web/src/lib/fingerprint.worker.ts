import { decodeDetector } from '@lmfpd/shared/detector-codec'
import { analyzeSharedOutputs, supportsSharedDetector, type SharedDetector } from '@lmfpd/shared/shared-detector'
import type { Bank, Output } from '@lmfpd/shared/types'
import { decompress } from 'fzstd'
import { warmReferences } from './reference-cache'

type Request = { id: number; bank: Bank; compressed: Uint8Array } | { id: number; outputs: Output[] }
let bank: Bank
let detector: SharedDetector

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const { id } = data
  try {
    if ('compressed' in data) {
      bank = data.bank
      detector = decodeDetector(decompress(data.compressed))
      if (!supportsSharedDetector(bank, detector)) throw new Error('Reference bank and detector do not match.')
      self.postMessage({ id })
      // Initialization is sufficient to score. Do not delay a request for other models.
      void warmReferences(detector).catch(() => { /* A cache miss is handled by the normal scoring path. */ })
      return
    }
    const result = analyzeSharedOutputs(data.outputs, bank, detector, { allowPartial: true })
    self.postMessage({ id, result })
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : '计算失败' })
  }
}
