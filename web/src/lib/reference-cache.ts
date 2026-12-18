import { referenceCodec } from '@lmfpd/shared/rerank'
import wasm from '@lmfpd/shared/rerank-wasm'
import { rankSharedNumbers, type SharedDetector } from '@lmfpd/shared/shared-detector'

async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('')
}

async function read(cache: Cache, url: string, version: string, length: number) {
  const response = await cache.match(url)
  if (!response || response.headers.get('x-version') !== version) return
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength !== length * 8 || response.headers.get('x-digest') !== await digest(bytes)) return
  return new Float64Array(bytes)
}

/** A reference model is packed as a group count followed by length-prefixed triples. */
function* triples(words: Uint32Array) {
  let pos = 1
  for (let i = 0; i < words[0]; i++) {
    const start = pos
    for (let j = 0; j < 3; j++) pos += 1 + words[pos]
    if (!Number.isInteger(pos) || pos > words.length) throw new Error('Invalid reference group.')
    yield words.subarray(start, pos)
  }
}

/** Warm only reference data, in short slices. A live score can use a partially warm kernel. */
export async function warmReferences(detector: SharedDetector) {
  const references = detector.rerank
  if (!references?.length) return
  let cache: Cache | undefined
  let kernel = ''
  try {
    kernel = await digest(new TextEncoder().encode(wasm).buffer)
    cache = await caches.open('dubias-reference-features')
  } catch { /* Private browsing or disabled storage. Keep warming in memory. */ }

  // The first triple defines the layout used to unpack cached rows.
  const first = triples(Uint32Array.from(references[0])).next().value
  if (!first) return
  const codec = referenceCodec(first)
  let slice = performance.now()
  for (const [i, packed] of references.entries()) {
    const words = Uint32Array.from(packed)
    const url = new URL('/.dubias/references/' + encodeURIComponent(detector.model_ids[i]), self.location.origin).href
    const length = words[0] * codec.width
    // Hash the actual grouped numbers, including length prefixes. Counts alone
    // miss replacements. A new kernel also invalidates the saved row layout.
    const version = cache ? [kernel, detector.response_counts[i], await digest(words.buffer)].join('-') : ''
    const hit = cache && await read(cache, url, version, length).catch(() => undefined)
    const features = hit ?? (cache ? new Float64Array(length) : undefined)
    let offset = 0
    for (const triple of triples(words)) {
      if (hit) codec.restore(triple, hit.subarray(offset, offset + codec.width))
      else codec.prepare(triple, features?.subarray(offset, offset + codec.width))
      offset += codec.width
      if (performance.now() - slice >= 8) {
        await new Promise(resolve => setTimeout(resolve, 0))
        slice = performance.now()
      }
    }
    if (cache && features && !hit) {
      const headers = { 'x-version': version, 'x-digest': await digest(features.buffer) }
      try {
        await cache.put(url, new Response(features.buffer, { headers }))
      } catch { cache = undefined } // Storage quota must never block scoring.
    }
  }

  // Exercise the first-pass projections and the Wasm solver once in the worker.
  // This is a public reference triple. Its score is discarded locally.
  let pos = 0
  const examples = Array.from({ length: 3 }, () => {
    const length = first[pos++]
    const answer = first.subarray(pos, pos + length)
    pos += length
    return Array.from(answer)
  })
  rankSharedNumbers(examples, detector)
}
