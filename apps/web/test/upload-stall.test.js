import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { putRaw, request } from '../lib/api.js'
import { createUploadTask } from '../lib/upload.js'

const MiB = 1024 * 1024

class FakeTarget {
  constructor() { this.map = new Map() }
  addEventListener(type, fn) {
    if (!this.map.has(type)) this.map.set(type, new Set())
    this.map.get(type).add(fn)
  }
  removeEventListener(type, fn) {
    const set = this.map.get(type)
    if (set) set.delete(fn)
  }
  emit(type, event = {}) {
    const set = this.map.get(type)
    if (!set) return
    for (const fn of Array.from(set)) fn(event)
  }
}

let lastXhr = null

class FakeXMLHttpRequest extends FakeTarget {
  constructor() {
    super()
    this.upload = new FakeTarget()
    this.status = 0
    this.responseText = ''
    this.aborted = false
    this.sent = false
    this.headers = {}
    lastXhr = this
  }
  open(method, url) { this.method = method; this.url = url }
  setRequestHeader(k, v) { this.headers[k] = v }
  send(body) { this.sent = true; this.body = body }
  abort() {
    this.aborted = true
    if (this.sent) this.emit('abort')
  }
}

describe('putRaw stall watchdog and abort handling', () => {
  let origXhr
  beforeEach(() => {
    origXhr = globalThis.XMLHttpRequest
    globalThis.XMLHttpRequest = FakeXMLHttpRequest
    lastXhr = null
  })
  afterEach(() => {
    globalThis.XMLHttpRequest = origXhr
  })

  it('aborts a stalled XHR with retryable 408 UPLOAD_TIMEOUT', async () => {
    const promise = putRaw('/uploads?name=stall.bin', new Blob(['abc']), { stallTimeoutMs: 25 })
    assert.ok(lastXhr && lastXhr.sent)
    await assert.rejects(promise, (err) => err && err.status === 408 && err.code === 'UPLOAD_TIMEOUT')
    assert.equal(lastXhr.aborted, true)
  })

  it('resets the stall watchdog on advancing upload progress and switches to responseTimeoutMs on upload load', async () => {
    const seen = []
    const promise = putRaw('/uploads?name=slow.bin', new Blob(['0123456789']), {
      stallTimeoutMs: 40,
      responseTimeoutMs: 30,
      onProgress: (loaded, total) => seen.push([loaded, total]),
    })
    const xhr = lastXhr
    // Emit advancing progress ticks every 15ms (shorter than 40ms stall timeout).
    await new Promise((r) => setTimeout(r, 15))
    xhr.upload.emit('progress', { lengthComputable: true, loaded: 4, total: 10 })
    await new Promise((r) => setTimeout(r, 15))
    xhr.upload.emit('progress', { lengthComputable: true, loaded: 8, total: 10 })
    await new Promise((r) => setTimeout(r, 15))
    xhr.upload.emit('progress', { lengthComputable: true, loaded: 10, total: 10 })
    xhr.upload.emit('load')
    // Now waiting for server response: if server hangs past responseTimeoutMs (30ms), it aborts with 408.
    await assert.rejects(promise, (err) => err && err.status === 408 && err.code === 'UPLOAD_TIMEOUT')
    assert.deepEqual(seen, [[4, 10], [8, 10], [10, 10]])
    assert.equal(xhr.aborted, true)
  })

  it('rejects immediately with AbortError when signal is already aborted before send', async () => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      putRaw('/uploads?name=aborted.bin', new Blob(['x']), { signal: controller.signal, stallTimeoutMs: 5000 }),
      (err) => err && err.name === 'AbortError',
    )
    assert.equal(lastXhr, null, 'must not even open an XHR when already aborted')
  })

  it('removes the abort listener from signal on normal completion', async () => {
    let added = 0
    let removed = 0
    const signal = {
      aborted: false,
      addEventListener(type, fn) { if (type === 'abort') added += 1 },
      removeEventListener(type, fn) { if (type === 'abort') removed += 1 },
    }
    const promise = putRaw('/uploads?name=clean.bin', new Blob(['ok']), { signal, stallTimeoutMs: 5000 })
    const xhr = lastXhr
    xhr.status = 201
    xhr.responseText = JSON.stringify({ node: { id: 'n1' } })
    xhr.emit('load')
    const result = await promise
    assert.deepEqual(result, { node: { id: 'n1' } })
    assert.equal(added, 1)
    assert.equal(removed, 1)
  })
})

describe('request timeoutMs', () => {
  let origFetch
  beforeEach(() => { origFetch = globalThis.fetch })
  afterEach(() => { globalThis.fetch = origFetch })

  it('aborts a hung fetch with 408 REQUEST_TIMEOUT and cleans up the caller signal listener', async () => {
    let added = 0
    let removed = 0
    const callerSignal = {
      aborted: false,
      addEventListener(type) { if (type === 'abort') added += 1 },
      removeEventListener(type) { if (type === 'abort') removed += 1 },
    }
    globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      }, { once: true })
    })
    await assert.rejects(
      request('/uploads/sessions', { method: 'POST', timeoutMs: 25, signal: callerSignal }),
      (err) => err && err.status === 408 && err.code === 'REQUEST_TIMEOUT',
    )
    assert.equal(added, 1)
    assert.equal(removed, 1)
  })
})

describe('createUploadTask stall recovery and retry budget', () => {
  const fileOf = (name, length) => new File([new Uint8Array(length)], name, { type: 'application/octet-stream' })
  const timeoutError = () => {
    const err = new Error('上传连接超时，请重试。')
    err.status = 408
    err.code = 'UPLOAD_TIMEOUT'
    return err
  }

  it('survives more than maxAttempts spaced stalls when chunks make forward progress', async () => {
    const size = 10 * MiB
    const chunkSize = 2 * MiB // 5 chunks
    const received = new Set()
    const stalledOnce = new Set([0, 1, 2, 3]) // 4 stalls > maxAttempts (3)
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
        if (path === '/uploads/sessions' && method === 'POST') {
          return { upload: { id: 'sess-p', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-p') {
          return { upload: { id: 'sess-p', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-p/complete') return { node: { id: 'node-p', size } }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async (path, blob, options) => {
        const index = Number(path.slice(path.lastIndexOf('/') + 1))
        if (stalledOnce.has(index)) {
          stalledOnce.delete(index)
          throw timeoutError()
        }
        received.add(index)
        if (options && options.onProgress) options.onProgress(blob.size, blob.size)
        return { ok: true }
      },
    }
    const task = createUploadTask({
      file: fileOf('many-stalls.bin', size),
      api: client,
      maxAttempts: 3,
      chunkParallel: 1,
      retryBackoff: [0],
    })
    await task.start()
    assert.equal(task.state, 'done')
    assert.equal(task.node.id, 'node-p')
    assert.equal(received.size, 5)
  })

  it('resets its retry budget after manual pause and resume, and unsubscribes listeners cleanly', async () => {
    const size = 10 * MiB
    const chunkSize = 5 * MiB
    const received = new Set()
    let calls = 0
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
        if (path === '/uploads/sessions' && method === 'POST') {
          return { upload: { id: 'sess-r2', chunkSize, totalChunks: 2, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-r2') {
          return { upload: { id: 'sess-r2', chunkSize, totalChunks: 2, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-r2/complete') return { node: { id: 'node-r2', size } }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async (path, blob, options) => {
        calls += 1
        const index = Number(path.slice(path.lastIndexOf('/') + 1))
        if (calls === 1) {
          // Pause mid-first attempt.
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            }, { once: true })
          })
        }
        if (calls === 2) throw timeoutError()
        received.add(index)
        if (options && options.onProgress) options.onProgress(blob.size, blob.size)
        return { ok: true }
      },
    }
    const task = createUploadTask({
      file: fileOf('resume-budget.bin', size),
      api: client,
      maxAttempts: 2,
      chunkParallel: 1,
      retryBackoff: [0],
    })
    let seenEvents = 0
    const off = task.on('state', () => { seenEvents += 1 })
    off()

    const first = task.start().catch(() => {})
    // Wait until putRaw call #1 is in flight, then pause.
    while (calls < 1) await new Promise((r) => setTimeout(r, 5))
    task.pause()
    await first
    assert.equal(task.state, 'paused')

    // After resume, a fresh retry budget allows recovering from call #2's 408 stall.
    await task.resume()
    assert.equal(task.state, 'done')
    assert.equal(seenEvents, 0, 'unsubscribed listener must not fire')
  })
})
