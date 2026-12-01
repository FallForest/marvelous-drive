import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { clearToken, fetchBlob, fetchTextPreview, saveDownloadStream, setToken } from '../lib/api.js'

/**
 * The download transport contract behind the progress panel.
 *
 * `fetchBlob` used to answer with an opaque blob: the page could show "saving"
 * and nothing else. It now counts the response body through a TransformStream
 * while the browser accumulates the same bytes, so a 2 GiB download reports real
 * received bytes without the client ever holding a chunks array.
 *
 * These cases pin the parts a panel can be wrong about:
 *   - a trustworthy length produces 0 → middle → complete;
 *   - no length, or a compressed body, produces `total: null` (not a guess);
 *   - a short body is an error, not a silently truncated file;
 *   - cancel and the old no-listener call keep their exact meaning.
 */

const encoder = new TextEncoder()

/** A byte stream delivered in `chunks` pieces, optionally gated between them. */
function bodyStream(chunks, gate) {
  let index = 0
  return new ReadableStream({
    async pull(controller) {
      if (index >= chunks.length) { controller.close(); return }
      if (gate) await gate(index)
      controller.enqueue(chunks[index])
      index += 1
    },
  })
}

const chunked = (pieces, options = {}) => {
  const chunks = pieces.map((size) => encoder.encode('x'.repeat(size)))
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const headers = { 'content-type': 'application/octet-stream', ...(options.headers || {}) }
  if (options.length !== false) headers['content-length'] = String(options.length === undefined ? total : options.length)
  return new Response(bodyStream(chunks, options.gate), { status: 200, headers })
}

let originalFetch
beforeEach(() => { originalFetch = globalThis.fetch })
afterEach(() => { globalThis.fetch = originalFetch })

describe('fetchBlob progress', () => {
  it('reports a middle value and then completion for a trusted length', async () => {
    const reports = []
    globalThis.fetch = async () => chunked([1000, 1000, 1000, 1000], {
      gate: (index) => new Promise((resolve) => setTimeout(resolve, index === 0 ? 5 : 1)),
    })
    const blob = await fetchBlob('/files/one/content?download=1', {
      onProgress: (loaded, total) => reports.push({ loaded, total }),
    })

    assert.equal(blob.size, 4000)
    assert.equal(reports[0].loaded, 0)
    assert.equal(reports[0].total, 4000)
    // At least one report arrived while the body was still moving: that is the
    // case the panel exists for, and a listener that only ever sees 0 and 4000
    // would render a frozen bar for the whole transfer.
    const middle = reports.filter((entry) => entry.loaded > 0 && entry.loaded < 4000)
    assert.ok(middle.length >= 1, 'no intermediate progress: ' + JSON.stringify(reports))
    assert.ok(middle.every((entry) => entry.total === 4000), JSON.stringify(middle))
    assert.equal(reports[reports.length - 1].loaded, 4000)
    for (let index = 1; index < reports.length; index += 1) {
      assert.ok(reports[index].loaded >= reports[index - 1].loaded, 'progress must not go backwards')
    }
  })

  it('leaves the total unknown when Content-Length is missing', async () => {
    const reports = []
    globalThis.fetch = async () => chunked([600, 600], { length: false })
    const blob = await fetchBlob('/files/two/content', { onProgress: (loaded, total) => reports.push({ loaded, total }) })

    assert.equal(blob.size, 1200)
    assert.ok(reports.length >= 2)
    assert.ok(reports.every((entry) => entry.total === null), JSON.stringify(reports))
    assert.equal(reports[reports.length - 1].loaded, 1200)
  })

  it('does not trust a length on a compressed response', async () => {
    // Content-Length then describes the compressed body, while the stream the
    // page reads is decoded — a percentage would pass 100%.
    const reports = []
    globalThis.fetch = async () => chunked([500, 500], { headers: { 'content-encoding': 'gzip' } })
    const blob = await fetchBlob('/files/three/content', { onProgress: (loaded, total) => reports.push({ loaded, total }) })

    assert.equal(blob.size, 1000)
    assert.ok(reports.every((entry) => entry.total === null), JSON.stringify(reports))
  })

  it('accepts an identity encoding as a trustworthy length', async () => {
    const reports = []
    globalThis.fetch = async () => chunked([250, 250], { headers: { 'content-encoding': 'identity' } })
    await fetchBlob('/files/four/content', { onProgress: (loaded, total) => reports.push({ loaded, total }) })
    assert.equal(reports[0].total, 500)
  })

  it('turns a body shorter than its declared length into an error', async () => {
    globalThis.fetch = async () => chunked([400, 400], { length: 2000 })
    await assert.rejects(fetchBlob('/files/five/content', { onProgress: () => {} }), { code: 'NETWORK_ERROR' })
  })

  it('keeps the same bytes and the old return type with no listener', async () => {
    globalThis.fetch = async () => chunked([10, 20, 30])
    const blob = await fetchBlob('/files/six/content')
    assert.ok(blob instanceof Blob)
    assert.equal(blob.size, 60)
  })

  it('rejects an abort as an AbortError and stops counting', async () => {
    const controller = new AbortController()
    const reports = []
    // A real fetch ties the body stream to the signal. This stand-in does the
    // same, so the case exercises fetchBlob() rather than the mock.
    let cancelled = false
    const aborted = new Promise((resolve) => {
      controller.signal.addEventListener('abort', () => { cancelled = true; resolve() })
    })
    globalThis.fetch = async () => new Response(
      bodyStream([encoder.encode('x'.repeat(1000)), encoder.encode('x'.repeat(1000))], async (index) => {
        if (index === 0) return
        await aborted
        throw new DOMException('The operation was aborted.', 'AbortError')
      }),
      { status: 200, headers: { 'content-length': '2000' } },
    )
    const pending = fetchBlob('/files/seven/content', {
      signal: controller.signal,
      onProgress: (loaded, total) => {
        reports.push({ loaded, total })
        if (loaded > 0) controller.abort()
      },
    })
    await assert.rejects(pending, (error) => error.name === 'AbortError')
    assert.ok(cancelled)
    assert.ok(reports.length >= 2, JSON.stringify(reports))
  })

  it('passes the bearer header and never the token in the URL', async () => {
    let seenUrl = ''
    let seenAuth = ''
    globalThis.fetch = async (url, init) => {
      seenUrl = String(url)
      seenAuth = init.headers.get('Authorization') || ''
      return chunked([4])
    }
    setToken('tok-123')
    try {
      await fetchBlob('/files/eight/content?download=1', { onProgress: () => {} })
      assert.ok(!seenUrl.includes('tok-123'))
      assert.equal(seenAuth, 'Bearer tok-123')
    } finally {
      clearToken()
    }
  })
})

/**
 * A cap that cannot be enforced must fail closed.
 *
 * The old fallback called `response.blob()` when the response had no readable
 * body or the runtime had no TransformStream, and only then compared the size:
 * a caller that asked for a bound could still buffer a whole multi-GB body just
 * to reject it. The cap is now refused before any speculative read; only a
 * trusted zero length still resolves without touching the body.
 */

describe('fetchBlob capped fallback', () => {
  /** A response stand-in whose body reads are observable. */
  function noBodyResponse(headers, read) {
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(headers),
      body: null,
      blob: async () => { read.blob = true; return new Blob([new Uint8Array(4096)]) },
    }
  }

  it('refuses an unenforceable cap instead of buffering the whole body', async () => {
    const read = { blob: false }
    globalThis.fetch = async () => noBodyResponse({ 'content-type': 'application/octet-stream' }, read)
    await assert.rejects(fetchBlob('/files/cap/content', { maxBytes: 1024 }), { code: 'DOWNLOAD_TOO_LARGE' })
    assert.equal(read.blob, false)
  })

  it('cancels the body and refuses when TransformStream is unavailable', async () => {
    const { stream, state } = lazyStream([filler(4096)])
    const read = { blob: false }
    globalThis.fetch = async () => {
      const response = new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      response.blob = async () => { read.blob = true; return new Blob([new Uint8Array(4096)]) }
      return response
    }
    await withoutTransformStream(async () => {
      await assert.rejects(fetchBlob('/files/no-transform/content', { maxBytes: 1024 }), { code: 'DOWNLOAD_TOO_LARGE' })
    })
    assert.equal(read.blob, false)
    assert.equal(state.pulled, 0)
    assert.equal(state.cancelled, true)
  })

  it('still resolves an empty Blob for a trusted zero length', async () => {
    const read = { blob: false }
    globalThis.fetch = async () => noBodyResponse({ 'content-length': '0' }, read)
    const blob = await fetchBlob('/files/empty-cap/content', { maxBytes: 1024 })
    assert.equal(blob.size, 0)
    assert.equal(read.blob, false)
  })

  it('keeps the whole-body fallback when no cap was requested', async () => {
    const read = { blob: false }
    globalThis.fetch = async () => noBodyResponse({}, read)
    const blob = await fetchBlob('/files/uncapped/content', { onProgress: () => {} })
    assert.equal(blob.size, 4096)
    assert.equal(read.blob, true)
  })
})

/**
 * Streaming straight to disk.
 *
 * `saveDownloadStream` may never fall back to an arrayBuffer: without a readable
 * body and a TransformStream it throws UNSUPPORTED so a private caller can save
 * natively. A trusted empty response is the only body it completes without
 * reading, and it does so by closing the writable it already opened.
 */

describe('saveDownloadStream', () => {
  /** A handle that remembers what the writable saw, so a commit is provable. */
  function memoryHandle() {
    const state = { closed: false, aborted: false, created: 0 }
    const writable = new WritableStream({
      write(chunk) { state.bytes = (state.bytes || 0) + chunk.byteLength },
      close() { state.closed = true },
      abort() { state.aborted = true },
    })
    return {
      state,
      handle: {
        async createWritable() {
          state.created += 1
          return writable
        },
      },
    }
  }

  it('throws UNSUPPORTED without a stream instead of reading the body', async () => {
    let arrayBufferCalled = false
    let created = 0
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': '10' }),
      body: null,
      arrayBuffer: async () => { arrayBufferCalled = true; return new Uint8Array(10) },
    })
    const handle = { async createWritable() { created += 1; return new WritableStream() } }
    await assert.rejects(saveDownloadStream('/files/native/content', handle), { code: 'UNSUPPORTED' })
    assert.equal(arrayBufferCalled, false)
    assert.equal(created, 0)
  })

  it('throws UNSUPPORTED and cancels the body when TransformStream is unavailable', async () => {
    const { stream, state } = lazyStream([bytesOf('abc')])
    let arrayBufferCalled = false
    globalThis.fetch = async () => {
      const response = new Response(stream, { status: 200, headers: { 'content-length': '3' } })
      response.arrayBuffer = async () => { arrayBufferCalled = true; return new Uint8Array(3) }
      return response
    }
    const { handle } = memoryHandle()
    await withoutTransformStream(async () => {
      await assert.rejects(saveDownloadStream('/files/no-transform-save/content', handle), { code: 'UNSUPPORTED' })
    })
    assert.equal(arrayBufferCalled, false)
    assert.equal(state.pulled, 0)
    assert.equal(state.cancelled, true)
  })

  it('closes an empty writable for a trusted zero length', async () => {
    let arrayBufferCalled = false
    const state = { closed: false, writer: false }
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': '0' }),
      body: null,
      arrayBuffer: async () => { arrayBufferCalled = true; return new Uint8Array(0) },
    })
    const handle = {
      async createWritable() {
        return {
          async close() { state.closed = true },
          async abort() {},
          getWriter() { state.writer = true },
        }
      },
    }
    const result = await saveDownloadStream('/files/empty-save/content', handle)
    assert.deepEqual(result, { size: 0 })
    assert.equal(state.closed, true)
    assert.equal(state.writer, false)
    assert.equal(arrayBufferCalled, false)
  })

  it('pipes a streamed body and still verifies a short one', async () => {
    const { stream, state } = countedStream([bytesOf('abc'), bytesOf('de')])
    globalThis.fetch = async () => new Response(stream, { status: 200, headers: { 'content-length': '5' } })
    const { handle, state: written } = memoryHandle()
    const result = await saveDownloadStream('/files/save/content', handle)
    assert.deepEqual(result, { size: 5 })
    assert.equal(written.bytes, 5)
    assert.equal(written.closed, true)

    const cut = countedStream([bytesOf('abc')])
    globalThis.fetch = async () => new Response(cut.stream, { status: 200, headers: { 'content-length': '10' } })
    const short = memoryHandle()
    await assert.rejects(saveDownloadStream('/files/short-save/content', short.handle), { code: 'NETWORK_ERROR' })
    assert.equal(short.state.aborted, true)
  })
})

/**
 * The bounded text preview.
 *
 * `fetchTextPreview` is what the personal preview and the public reader call for
 * text, Markdown and code. The contract it has to keep:
 *   - it asks for one 2 MiB prefix and trusts only a 206 that describes exactly
 *     that prefix of the file;
 *   - a 200 that ignored Range is still bounded: a trusted oversize length is
 *     cut at the bound and cancelled, and no length means one byte past the
 *     bound decides whether the file was exactly 2 MiB or longer;
 *   - decoding is streaming, so a cut inside a multi-byte character loses that
 *     dangling character instead of showing a replacement glyph;
 *   - abort keeps its AbortError and the reader lock is always released.
 */

const MiB = 1024 * 1024

/** A body whose cancellation is observable, so "stopped early" is provable. */
function countedStream(chunks) {
  const state = { cancelled: false, pulled: 0, closed: false }
  const stream = new ReadableStream({
    pull(controller) {
      if (state.pulled >= chunks.length) { state.closed = true; controller.close(); return }
      controller.enqueue(chunks[state.pulled])
      state.pulled += 1
    },
    cancel() { state.cancelled = true },
  })
  return { stream, state }
}

const bytesOf = (text) => encoder.encode(text)
const filler = (size, prefix = '') => {
  const head = encoder.encode(prefix)
  const body = new Uint8Array(size)
  body.fill(0x61)
  head.forEach((byte, index) => { body[index] = byte })
  return body
}

/** A stream that does nothing until a reader appears; a `cancel` is observable
 *  and no chunk is ever pulled from a stream the code under test only cancels. */
function lazyStream(chunks) {
  const state = { cancelled: false, pulled: 0, closed: false }
  const stream = new ReadableStream({
    pull(controller) {
      state.pulled += 1
      if (state.pulled > chunks.length) { state.closed = true; controller.close(); return }
      controller.enqueue(chunks[state.pulled - 1])
    },
    cancel() { state.cancelled = true },
  }, { highWaterMark: 0 })
  return { stream, state }
}

/** Runs `run` with no global TransformStream, restoring the original after. */
function withoutTransformStream(run) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'TransformStream')
  const saved = globalThis.TransformStream
  delete globalThis.TransformStream
  return Promise.resolve().then(run).finally(() => { if (had) globalThis.TransformStream = saved })
}

describe('fetchTextPreview', () => {
  it('reads an exact 206 prefix and reports a truncated file', async () => {
    const seen = {}
    const total = 3 * MiB
    const prefix = filler(2 * MiB, 'hello text')
    globalThis.fetch = async (url, init) => {
      seen.url = String(url)
      seen.range = init.headers.get('Range')
      seen.auth = init.headers.get('Authorization') || ''
      return new Response(prefix, {
        status: 206,
        headers: {
          'content-range': 'bytes 0-' + (2 * MiB - 1) + '/' + total,
          'content-length': String(2 * MiB),
          'content-type': 'text/plain',
        },
      })
    }
    setToken('range-token')
    try {
      const result = await fetchTextPreview('/files/range/content')
      assert.equal(result.text.slice(0, 10), 'hello text')
      assert.equal(result.text.length, 2 * MiB)
      assert.equal(result.truncated, true)
      assert.equal(seen.range, 'bytes=0-' + (2 * MiB - 1))
      assert.equal(seen.auth, 'Bearer range-token')
      assert.ok(!seen.url.includes('range-token'))
    } finally {
      clearToken()
    }
  })

  it('treats a complete 206 as not truncated and decodes the BOM away', async () => {
    globalThis.fetch = async () => new Response(bytesOf('\uFEFFhello'), {
      status: 206,
      headers: { 'content-range': 'bytes 0-7/8' },
    })
    const result = await fetchTextPreview('/files/small/content', { auth: false })
    assert.equal(result.text, 'hello')
    assert.equal(result.truncated, false)
  })

  it('rejects a 206 whose Content-Range does not describe this prefix', async () => {
    globalThis.fetch = async () => new Response(bytesOf('nope'), {
      status: 206,
      headers: { 'content-range': 'bytes 10-13/100' },
    })
    await assert.rejects(fetchTextPreview('/files/bad-range/content'), { code: 'INVALID_RESPONSE' })
  })

  it('rejects a 206 that is shorter than the range it promised', async () => {
    globalThis.fetch = async () => new Response(bytesOf('short'), {
      status: 206,
      headers: { 'content-range': 'bytes 0-999/1000' },
    })
    await assert.rejects(fetchTextPreview('/files/cut-range/content'), { code: 'NETWORK_ERROR' })
  })

  it('falls back to a 200 with a trusted oversize length, then cancels', async () => {
    const { stream, state } = countedStream([filler(2 * MiB), filler(64)])
    globalThis.fetch = async (url, init) => {
      assert.equal(init.headers.get('Range'), 'bytes=0-' + (2 * MiB - 1))
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(2 * MiB + 64), 'content-type': 'text/plain' },
      })
    }
    const result = await fetchTextPreview('/files/ignored-range/content')
    assert.equal(result.truncated, true)
    assert.equal(result.text.length, 2 * MiB)
    // The body was stopped as soon as the prefix was complete, instead of
    // downloading the rest only to throw it away.
    assert.equal(state.cancelled, true)
  })

  it('reads a 200 with no length until the body ends past the bound', async () => {
    // A third chunk keeps the source open, so the cancellation is the reader's
    // own early stop and not just the stream having ended.
    const { stream, state } = countedStream([filler(2 * MiB), bytesOf('x'), bytesOf('y')])
    globalThis.fetch = async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    const result = await fetchTextPreview('/files/no-length/content')
    assert.equal(result.truncated, true)
    assert.equal(result.text.length, 2 * MiB)
    assert.equal(state.cancelled, true)
  })

  it('keeps an exactly-2-MiB 200 with no length as complete', async () => {
    const { stream } = countedStream([filler(2 * MiB)])
    globalThis.fetch = async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    const result = await fetchTextPreview('/files/exact/content')
    assert.equal(result.truncated, false)
    assert.equal(result.text.length, 2 * MiB)
  })

  it('drops a dangling UTF-8 sequence when the prefix cuts inside a character', async () => {
    const head = 'a'.repeat(2 * MiB - 1)
    const chunk = new Uint8Array([...bytesOf(head), 0xe4, 0xb8]) // first bytes of 中
    globalThis.fetch = async () => new Response(chunk, {
      status: 200,
      headers: { 'content-length': String(chunk.byteLength) },
    })
    // The trusted length says 2 MiB + 2 bytes: the cut lands mid-character and
    // the two dangling bytes must not become a replacement glyph.
    const result = await fetchTextPreview('/files/utf8/content')
    assert.equal(result.truncated, true)
    assert.equal(result.text.length, 2 * MiB - 1)
    assert.ok(!result.text.includes('\uFFFD'))
  })

  it('turns a 200 body shorter than its trusted length into an error', async () => {
    globalThis.fetch = async () => new Response(bytesOf('short'), {
      status: 200,
      headers: { 'content-length': '100' },
    })
    await assert.rejects(fetchTextPreview('/files/dropped/content'), { code: 'NETWORK_ERROR' })
  })

  it('reads an empty file answered with a plain 200 as complete', async () => {
    globalThis.fetch = async () => new Response(new Uint8Array(0), {
      status: 200,
      headers: { 'content-length': '0' },
    })
    const result = await fetchTextPreview('/files/empty/content')
    assert.deepEqual(result, { text: '', truncated: false })
  })

  it('keeps the caller AbortError and releases the reader', async () => {
    const controller = new AbortController()
    const { stream } = countedStream([bytesOf('first'), bytesOf('second')])
    globalThis.fetch = async () => {
      controller.abort()
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    await assert.rejects(
      fetchTextPreview('/files/abort/content', { signal: controller.signal }),
      (error) => error.name === 'AbortError',
    )
  })
})
