import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { putRaw, request } from '../lib/api.js'
import { readBlobBuffer } from '../lib/sha256.js'
import { createUploadTask, isRetryable } from '../lib/upload.js'
import { createUploader } from '../lib/upload-queue.js'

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

  it('aborts a stale XHR on window online reconnect', async () => {
    const origWindow = globalThis.window
    const onlineListeners = new Set()
    globalThis.window = {
      addEventListener(type, fn) { if (type === 'online') onlineListeners.add(fn) },
      removeEventListener(type, fn) { if (type === 'online') onlineListeners.delete(fn) },
    }
    try {
      const promise = putRaw('/uploads?name=reconnect.bin', new Blob([new Uint8Array(1024)]), { stallTimeoutMs: 10000 })
      const xhr = lastXhr
      assert.ok(xhr && xhr.sent)
      // Wait just over 2s? No, fake Date.now() by 2500ms so test runs in 1ms!
      const origNow = Date.now
      const baseNow = origNow()
      Date.now = () => baseNow + 2500
      try {
        for (const fn of Array.from(onlineListeners)) fn()
      } finally {
        Date.now = origNow
      }
      await assert.rejects(promise, (err) => err && err.status === 408 && err.code === 'UPLOAD_TIMEOUT')
      assert.equal(xhr.aborted, true)
    } finally {
      if (origWindow === undefined) delete globalThis.window
      else globalThis.window = origWindow
    }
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

  it('waits for online event when navigator.onLine is false instead of burning retries', async () => {
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const origWindow = globalThis.window
    const onlineListeners = new Set()
    let online = false

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { get onLine() { return online } },
    })
    globalThis.window = {
      addEventListener(type, fn) { if (type === 'online') onlineListeners.add(fn) },
      removeEventListener(type, fn) { if (type === 'online') onlineListeners.delete(fn) },
    }

    try {
      let puts = 0
      const client = {
        request: async () => { const e = new Error('404'); e.status = 404; throw e },
        putRaw: async () => {
          puts += 1
          if (puts === 1) throw timeoutError()
          return { node: { id: 'online-node', size: 3 } }
        },
      }
      const task = createUploadTask({
        file: new File([new Uint8Array(3)], 'offline.bin', { type: 'application/octet-stream' }),
        api: client,
        maxAttempts: 2,
        retryBackoff: [5],
      })
      const run = task.start()
      // Wait past backoff while still offline: must still be waiting, not failed.
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(puts, 1)
      assert.equal(onlineListeners.size, 1)

      online = true
      for (const fn of Array.from(onlineListeners)) {
        onlineListeners.delete(fn)
        fn()
      }
      await run
      assert.equal(task.state, 'done')
      assert.equal(puts, 2)
    } finally {
      if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc)
      else delete globalThis.navigator
      if (origWindow === undefined) delete globalThis.window
      else globalThis.window = origWindow
    }
  })
})

describe('uploader hasActive', () => {
  it('tracks active/pending uploads and clears on completion or retire', async () => {
    let releasePut = null
    const client = {
      request: async () => { const e = new Error('404'); e.status = 404; throw e },
      putRaw: () => new Promise((resolve) => { releasePut = resolve }),
    }
    const uploader = createUploader({ api: client, userId: 'u1' })
    assert.equal(uploader.hasActive, false)

    const task = uploader.enqueue(new File([new Uint8Array(5)], 'active.bin'), null)
    assert.equal(uploader.hasActive, true)

    while (!releasePut) await new Promise((r) => setTimeout(r, 5))
    releasePut({ node: { id: 'n-act', size: 5 } })
    await uploader.whenIdle()
    assert.equal(task.state, 'done')
    assert.equal(uploader.hasActive, false)

    uploader.retire()
    assert.equal(uploader.hasActive, false)
  })
})

describe('adaptive single-lane step-down, sibling stall abort, and lost-complete recovery', () => {
  const fileOf = (name, length) => new File([new Uint8Array(length)], name, { type: 'application/octet-stream' })
  const timeoutError = () => {
    const err = new Error('上传连接超时，请重试。')
    err.status = 408
    err.code = 'UPLOAD_TIMEOUT'
    return err
  }

  it('steps down from 2 lanes to 1 lane after a retryable error and recovers', async () => {
    const size = 9 * MiB
    const chunkSize = 2 * MiB
    const received = new Set()
    let inFlight = 0
    let maxParallelFirstRun = 0
    let maxParallelSecondRun = 0
    let firstRun = true
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
        if (path === '/uploads/sessions' && method === 'POST') {
          return { upload: { id: 'sess-step', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-step') {
          return { upload: { id: 'sess-step', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-step/complete') {
          assert.ok(options && options.timeoutMs > 0, 'complete must carry timeoutMs')
          return { node: { id: 'node-step', size } }
        }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async (path, blob, options) => {
        inFlight += 1
        if (firstRun) maxParallelFirstRun = Math.max(maxParallelFirstRun, inFlight)
        else maxParallelSecondRun = Math.max(maxParallelSecondRun, inFlight)
        await new Promise((r) => setTimeout(r, 10))
        const index = Number(path.slice(path.lastIndexOf('/') + 1))
        if (firstRun && index === 1) {
          firstRun = false
          inFlight -= 1
          throw timeoutError()
        }
        received.add(index)
        inFlight -= 1
        if (options && options.onProgress) options.onProgress(blob.size, blob.size)
        return { ok: true }
      },
    }
    const task = createUploadTask({
      file: fileOf('step-down.bin', size),
      api: client,
      maxAttempts: 3,
      retryBackoff: [0],
    })
    await task.start()
    assert.equal(task.state, 'done')
    assert.equal(maxParallelFirstRun, 2)
    assert.equal(maxParallelSecondRun, 1)
  })

  it('aborts a wedged sibling lane on UPLOAD_TIMEOUT when no lane made recent progress', async () => {
    const size = 10 * MiB
    const chunkSize = 5 * MiB
    let siblingAborted = false
    let failedOnce = false
    const received = new Set()
    const origNow = Date.now
    let fakeNow = origNow()
    Date.now = () => fakeNow
    try {
      const client = {
        request: async (path, options) => {
          const method = (options && options.method) || 'GET'
          if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
          if (path === '/uploads/sessions' && method === 'POST') {
            return { upload: { id: 'sess-sib', chunkSize, totalChunks: 2, receivedChunks: [...received] } }
          }
          if (path === '/uploads/sessions/sess-sib') {
            return { upload: { id: 'sess-sib', chunkSize, totalChunks: 2, receivedChunks: [...received] } }
          }
          if (path === '/uploads/sessions/sess-sib/complete') return { node: { id: 'node-sib', size } }
          throw new Error('unexpected ' + method + ' ' + path)
        },
        putRaw: (path, blob, options) => {
          const index = Number(path.slice(path.lastIndexOf('/') + 1))
          if (!failedOnce && index === 0) {
            return new Promise((_resolve, reject) => {
              setTimeout(() => {
                fakeNow += 4000
                failedOnce = true
                reject(timeoutError())
              }, 10)
            })
          }
          if (!failedOnce && index === 1) {
            return new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => {
                siblingAborted = true
                const err = new Error('aborted')
                err.name = 'AbortError'
                reject(err)
              }, { once: true })
            })
          }
          received.add(index)
          if (options && options.onProgress) options.onProgress(blob.size, blob.size)
          return Promise.resolve({ ok: true })
        },
      }
      const task = createUploadTask({
        file: fileOf('wedged-sibling.bin', size),
        api: client,
        maxAttempts: 3,
        retryBackoff: [0],
      })
      await task.start()
      assert.equal(task.state, 'done')
      assert.equal(siblingAborted, true)
    } finally {
      Date.now = origNow
    }
  })

  it('recovers via instant upload when /complete succeeded before response dropped (404 on resume)', async () => {
    const size = 9 * MiB
    const chunkSize = 5 * MiB
    let completeCalled = false
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) {
          if (!completeCalled) { const e = new Error('404'); e.status = 404; throw e }
          return { exists: true, size }
        }
        if (path === '/uploads/sessions' && method === 'POST') {
          return { upload: { id: 'sess-lost', chunkSize, totalChunks: 2, receivedChunks: [0, 1] } }
        }
        if (path === '/uploads/sessions/sess-lost/complete') {
          completeCalled = true
          throw timeoutError()
        }
        if (path === '/uploads/sessions/sess-lost') {
          const e = new Error('not found'); e.status = 404; throw e
        }
        if (path === '/uploads/instant' && method === 'POST') {
          return { node: { id: 'node-recovered', size } }
        }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async () => ({ ok: true }),
    }
    const task = createUploadTask({
      file: fileOf('lost-complete.bin', size),
      api: client,
      hash: 'a'.repeat(64),
      maxAttempts: 3,
      retryBackoff: [0],
    })
    await task.start()
    assert.equal(task.state, 'done')
    assert.equal(task.node.id, 'node-recovered')
  })
})

describe('iPadOS Safari upload hardening', () => {
  const withIPadNavigator = async (fn) => {
    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
        onLine: true,
      },
    })
    try {
      return await fn()
    } finally {
      if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc)
      else delete globalThis.navigator
    }
  }

  it('readBlobBuffer rejects immediately on AbortSignal abort even if arrayBuffer() hangs', async () => {
    const controller = new AbortController()
    const hungBlob = new Blob([new Uint8Array(16)])
    hungBlob.arrayBuffer = () => new Promise(() => {})
    const promise = readBlobBuffer(hungBlob, { signal: controller.signal, timeoutMs: 5000 })
    controller.abort()
    await assert.rejects(promise, (err) => err && err.name === 'AbortError')
  })

  it('uses fetch with ArrayBuffer and ?fresh=1 on iPadOS putRaw and aborts on visibility resume', async () => {
    const origFetch = globalThis.fetch
    const origDoc = globalThis.document
    const docListeners = new Map()
    let visibilityState = 'visible'
    globalThis.document = {
      get visibilityState() { return visibilityState },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    }
    const fetchCalls = []
    let hangSignal = null
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url, init })
      if (url.includes('ipad-vis.bin')) {
        hangSignal = init.signal
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }, { once: true })
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ node: { id: 'ipad-1' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }))
    }

    const origNow = Date.now
    let fakeNow = origNow()
    Date.now = () => fakeNow
    try {
      await withIPadNavigator(async () => {
        const res = await putRaw('/uploads?name=ipad.bin', new Blob([new Uint8Array(128)]), {
          freshConnection: true,
          responseTimeoutMs: 10000,
        })
        assert.deepEqual(res, { node: { id: 'ipad-1' } })
        assert.equal(fetchCalls[0].init.cache, 'no-store')
        assert.ok(fetchCalls[0].url.includes('fresh=1'))
        assert.ok(fetchCalls[0].init.body instanceof ArrayBuffer, 'iPadOS chunk must be materialized to ArrayBuffer')

        hangSignal = null
        const p2 = putRaw('/uploads?name=ipad-vis.bin', new Blob([new Uint8Array(128)]), {
          freshConnection: true,
          responseTimeoutMs: 10000,
        })
        while (!hangSignal) await new Promise((r) => setTimeout(r, 5))
        visibilityState = 'hidden'
        for (const fn of docListeners.get('visibilitychange') || []) fn()
        fakeNow += 3500
        visibilityState = 'visible'
        for (const fn of docListeners.get('visibilitychange') || []) fn()
        await assert.rejects(p2, (err) => err && err.status === 408 && err.code === 'UPLOAD_TIMEOUT')
      })
    } finally {
      Date.now = origNow
      globalThis.fetch = origFetch
      if (origDoc === undefined) delete globalThis.document
      else globalThis.document = origDoc
    }
  })

  it('uses 2 MiB chunks, 2 parallel fetch lanes, sha256 checksum, and degrades to 1 lane + freshConnection on error on iPadOS', async () => {
    await withIPadNavigator(async () => {
      let createdBody = null
      let maxInFlightFirstRun = 0
      let maxInFlightSecondRun = 0
      let inFlight = 0
      let firstRun = true
      const received = new Set()
      const seenOpts = []
      const client = {
        request: async (path, options) => {
          const method = (options && options.method) || 'GET'
          if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
          if (path === '/uploads/sessions' && method === 'POST') {
            createdBody = options.body
            const totalChunks = Math.ceil(options.body.size / options.body.chunkSize)
            return { upload: { id: 'sess-ipad', chunkSize: options.body.chunkSize, totalChunks, receivedChunks: [...received] } }
          }
          if (path === '/uploads/sessions/sess-ipad') {
            return { upload: { id: 'sess-ipad', chunkSize: createdBody.chunkSize, totalChunks: 5, receivedChunks: [...received] } }
          }
          if (path === '/uploads/sessions/sess-ipad/complete') {
            return { node: { id: 'node-ipad', size: createdBody.size } }
          }
          throw new Error('unexpected ' + method + ' ' + path)
        },
        putRaw: async (path, blob, options) => {
          seenOpts.push({ freshConnection: options?.freshConnection, transport: options?.transport })
          inFlight += 1
          if (firstRun) maxInFlightFirstRun = Math.max(maxInFlightFirstRun, inFlight)
          else maxInFlightSecondRun = Math.max(maxInFlightSecondRun, inFlight)
          await new Promise((r) => setTimeout(r, 10))
          const index = Number(path.slice(path.lastIndexOf('/') + 1))
          if (firstRun && index === 1) {
            firstRun = false
            inFlight -= 1
            const err = new Error('timeout'); err.status = 408; err.code = 'UPLOAD_TIMEOUT'; throw err
          }
          received.add(index)
          inFlight -= 1
          options?.onProgress?.(blob.size, blob.size)
          return { ok: true }
        },
      }

      const file = new File([new Uint8Array(9 * MiB)], 'ipad-photo.heic', { type: 'image/heic' })
      const task = createUploadTask({ file, api: client, maxAttempts: 3, retryBackoff: [0] })
      await task.start()
      assert.equal(task.state, 'done')
      assert.equal(createdBody.chunkSize, 2 * MiB)
      assert.match(createdBody.sha256 || '', /^[a-f0-9]{64}$/)
      assert.equal(maxInFlightFirstRun, 2)
      assert.equal(maxInFlightSecondRun, 1)
      assert.equal(received.size, 5)
      assert.equal(seenOpts[0].transport, 'fetch')
      assert.equal(seenOpts[0].freshConnection, false)
      assert.ok(seenOpts.some((o) => o.transport === 'fetch' && o.freshConnection === true))
    })
  })

  it('automatically switches from XHR to fetch+freshConnection after a stall on desktop', async () => {
    const size = 9 * MiB
    const chunkSize = 2 * MiB
    const received = new Set()
    const seenTransports = []
    let failedOnce = false
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
        if (path === '/uploads/sessions' && method === 'POST') {
          return { upload: { id: 'sess-fb', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-fb') {
          return { upload: { id: 'sess-fb', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-fb/complete') {
          return { node: { id: 'node-fb', size } }
        }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async (path, blob, options) => {
        seenTransports.push({ transport: options?.transport, fresh: options?.freshConnection })
        const index = Number(path.slice(path.lastIndexOf('/') + 1))
        if (!failedOnce && index === 1) {
          failedOnce = true
          const err = new Error('timeout'); err.status = 408; err.code = 'UPLOAD_TIMEOUT'; throw err
        }
        received.add(index)
        options?.onProgress?.(blob.size, blob.size)
        return { ok: true }
      },
    }
    const task = createUploadTask({
      file: new File([new Uint8Array(size)], 'fallback.bin', { type: 'application/octet-stream' }),
      api: client,
      maxAttempts: 3,
      retryBackoff: [0],
    })
    await task.start()
    assert.equal(task.state, 'done')
    assert.equal(seenTransports[0].transport, undefined)
    assert.ok(seenTransports.some((t) => t.transport === 'fetch' && t.fresh === true))
  })

  it('preserves existing session and uploaded chunks when GET /uploads/sessions/:id fails transiently', async () => {
    const size = 9 * MiB
    const chunkSize = 2 * MiB
    let sessionCreateCalls = 0
    let sessionGetCalls = 0
    let putCalls = 0
    const received = new Set()
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
        if (path === '/uploads/sessions' && method === 'POST') {
          sessionCreateCalls += 1
          return { upload: { id: 'sess-keep', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-keep') {
          sessionGetCalls += 1
          if (sessionGetCalls === 1) {
            const err = new Error('Bad Gateway'); err.status = 502; throw err
          }
          return { upload: { id: 'sess-keep', chunkSize, totalChunks: 5, receivedChunks: [...received] } }
        }
        if (path === '/uploads/sessions/sess-keep/complete') {
          return { node: { id: 'node-keep', size } }
        }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async (path, blob, options) => {
        putCalls += 1
        const index = Number(path.slice(path.lastIndexOf('/') + 1))
        if (putCalls === 2) {
          const err = new Error('timeout'); err.status = 408; err.code = 'UPLOAD_TIMEOUT'; throw err
        }
        received.add(index)
        options?.onProgress?.(blob.size, blob.size)
        return { ok: true }
      },
    }
    const task = createUploadTask({
      file: new File([new Uint8Array(size)], 'keep-session.bin', { type: 'application/octet-stream' }),
      api: client,
      chunkParallel: 1,
      maxAttempts: 4,
      retryBackoff: [0],
    })
    await task.start()
    assert.equal(task.state, 'done')
    assert.equal(sessionCreateCalls, 1, 'must NOT open a second session after transient 502 on resume')
    assert.equal(sessionGetCalls, 2)
  })

  it('treats 409 UPLOAD_FINALIZING as retryable and completes cleanly', async () => {
    const finErr = new Error('This upload session is already being finalized.')
    finErr.status = 409
    finErr.code = 'UPLOAD_FINALIZING'
    assert.equal(isRetryable(finErr), true)

    const size = 9 * MiB
    const chunkSize = 5 * MiB
    let completeCalls = 0
    const client = {
      request: async (path, options) => {
        const method = (options && options.method) || 'GET'
        if (path.startsWith('/blobs/')) { const e = new Error('404'); e.status = 404; throw e }
        if (path === '/uploads/sessions' && method === 'POST') {
          return { upload: { id: 'sess-fin', chunkSize, totalChunks: 2, receivedChunks: [0, 1] } }
        }
        if (path === '/uploads/sessions/sess-fin') {
          return { upload: { id: 'sess-fin', chunkSize, totalChunks: 2, receivedChunks: [0, 1] } }
        }
        if (path === '/uploads/sessions/sess-fin/complete') {
          completeCalls += 1
          if (completeCalls === 1) throw finErr
          return { node: { id: 'node-fin', size } }
        }
        throw new Error('unexpected ' + method + ' ' + path)
      },
      putRaw: async () => ({ ok: true }),
    }
    const task = createUploadTask({
      file: new File([new Uint8Array(size)], 'finalizing.bin', { type: 'application/octet-stream' }),
      api: client,
      maxAttempts: 3,
      retryBackoff: [0],
    })
    await task.start()
    assert.equal(task.state, 'done')
    assert.equal(completeCalls, 2)
  })

  it('scales fetch responseTimeoutMs for 8 MiB chunks and does not inflate resumed speed', async () => {
    await withIPadNavigator(async () => {
      const size = 28 * MiB
      const chunkSize = 8 * MiB
      const seenTimeouts = []
      const seenSpeeds = []
      const client = {
        request: async (path, options) => {
          const method = (options && options.method) || 'GET'
          if (path === '/uploads/sessions/sess-speed') {
            return { upload: { id: 'sess-speed', chunkSize, totalChunks: 4, receivedChunks: [0, 1, 2] } }
          }
          if (path === '/uploads/sessions/sess-speed/complete') {
            return { node: { id: 'node-speed', size } }
          }
          throw new Error('unexpected ' + method + ' ' + path)
        },
        putRaw: async (_path, blob, options) => {
          seenTimeouts.push(options?.responseTimeoutMs)
          await new Promise((r) => setTimeout(r, 40))
          options?.onProgress?.(blob.size, blob.size)
          return { ok: true }
        },
      }
      const fakeFile = {
        name: 'resumed-big.bin',
        size,
        type: 'application/octet-stream',
        slice: (s, e) => new Blob([new Uint8Array(e - s)]),
      }
      const task = createUploadTask({
        file: fakeFile,
        api: client,
        sessionId: 'sess-speed',
        hash: 'b'.repeat(64),
      })
      task.on('progress', (ev) => seenSpeeds.push(ev.speed))
      await task.start()
      assert.equal(task.state, 'done')
      assert.ok(seenTimeouts[0] >= 60_000, '4 MiB+ chunk should scale fetch responseTimeoutMs above 25s')
      // Initial resume report must have speed 0 (not 24 MiB / elapsed)
      assert.equal(seenSpeeds[0], 0)
    })
  })
})
