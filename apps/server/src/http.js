import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { readFile, stat, unlink } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { basename, extname, join, normalize, sep } from 'node:path'
import { config } from './config.js'

/**
 * HTTP plumbing: the error envelope, JSON bodies, raw upload streaming,
 * Range-aware file responses, and static hosting.
 *
 * Nothing here knows about documents or users; routes compose these helpers.
 */

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const fail = (status, code, message) => new HttpError(status, code, message)

export function sendJson(res, status, value, headers = {}) {
  const payload = Buffer.from(JSON.stringify(value))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

/** Sends an already-encoded body (an image, a zip) with caller-chosen headers. */
export function sendRaw(res, status, payload, headers = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  res.writeHead(status, {
    'content-length': body.length,
    ...headers,
  })
  res.end(body)
}

/** Reads and parses a JSON body, rejecting anything above `limit` bytes. */
export async function readJson(req, limit = 1024 * 1024) {
  const declared = Number(req.headers['content-length'] || 0)
  if (declared > limit) throw fail(413, 'FILE_TOO_LARGE', 'Request body is too large.')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw fail(413, 'FILE_TOO_LARGE', 'Request body is too large.')
    chunks.push(chunk)
  }
  if (!size) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw fail(400, 'INVALID_INPUT', 'Request body must be a JSON object.')
    }
    return value
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw fail(400, 'INVALID_INPUT', 'Request body is not valid JSON.')
  }
}

/**
 * Streams a raw request body to a temporary file while hashing it.
 *
 * Returns the temp path, byte count, and sha256 so callers can either promote
 * the file to a blob or discard it. Oversized bodies are cut off at `limit`.
 */
export async function spoolBody(req, { limit = config.maxUploadBytes, tmpDir = config.tmpDir, prefix = 'upload', idleTimeoutMs = 30_000 } = {}) {
  const target = join(tmpDir, `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.part`)
  const hash = createHash('sha256')
  let size = 0
  const out = createWriteStream(target)
  const finished = new Promise((resolve, reject) => {
    out.on('error', reject)
    out.on('finish', resolve)
  })
  finished.catch(() => {})
  let idleTimer = null
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (!(idleTimeoutMs > 0)) return
    idleTimer = setTimeout(() => {
      req.destroy(fail(408, 'REQUEST_TIMEOUT', 'Upload timed out.'))
    }, idleTimeoutMs)
    idleTimer.unref?.()
  }
  try {
    armIdleTimer()
    for await (const chunk of req) {
      armIdleTimer()
      size += chunk.length
      if (size > limit) throw fail(413, 'FILE_TOO_LARGE', `Files are limited to ${limit} bytes.`)
      hash.update(chunk)
      if (!out.write(chunk)) await once(out, 'drain')
    }
    out.end()
    await finished
    return { path: target, size, sha256: hash.digest('hex') }
  } catch (error) {
    out.destroy()
    await unlink(target).catch(() => {})
    throw error
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
  }
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
}

const contentTypeFor = (path, fallback = 'application/octet-stream') =>
  CONTENT_TYPES[extname(path).toLowerCase()] || fallback

/** Parses a single `Range: bytes=a-b` header; returns null when unusable. */
function parseRange(header, size) {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null
  let start
  let end
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Number(rawEnd)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null
  return { start, end: Math.min(end, size - 1) }
}

/**
 * Sends a stored blob with Range support, streaming from the backend.
 *
 * `sendFile` works on a path, which is fine for the local backend and impossible
 * for a remote one. Every user-facing download goes through here instead, so
 * swapping the backend later does not mean rewriting the routes.
 */
export async function sendBlob(req, res, backend, key, { mime, download = false, inline = false, filename, headers: extraHeaders, acceptRanges = true, onStart } = {}) {
  const info = await backend.stat(key)
  if (!info) throw fail(404, 'NOT_FOUND', 'File was not found.')
  // The client can vanish while the backend answers; do not start a body (or
  // spend a share's download budget) for a socket that is already gone.
  if (res.destroyed) return
  const size = info.size
  const headers = {
    'content-type': mime || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=0, must-revalidate',
    ...extraHeaders,
  }
  if (download || inline) {
    const name = basename(filename || key).toWellFormed()
    // HTTP field values cannot contain Chinese or emoji. Keep an ASCII
    // fallback for older clients and carry the real name in RFC 5987 UTF-8.
    const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
    const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase())
    // `inline` is the same filename contract for a document a browser should
    // paint itself (the PDF reader) rather than hand to the download manager.
    const disposition = download ? 'attachment' : 'inline'
    headers['content-disposition'] = `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`
  }
  // A caller that answers one immutable representation (a thumbnail) must not
  // honour Range: a 206 would fragment a response the client caches per URL.
  const range = acceptRanges ? parseRange(req.headers.range, size) : null
  const start = range ? range.start : 0
  const end = range ? range.end : size - 1
  // A public share reserves its download budget only once the blob and its
  // headers are ready. HEAD probes must never spend that budget.
  if (req.method !== 'HEAD') onStart?.()
  if (range) {
    headers['content-range'] = `bytes ${start}-${end}/${size}`
    headers['content-length'] = end - start + 1
    res.writeHead(206, headers)
  } else {
    headers['content-length'] = size
    res.writeHead(200, headers)
  }
  if (req.method === 'HEAD' || size === 0) { res.end(); return }
  // Headers are written, but the socket may have died in between; opening a
  // backend reader for it would leak that reader until the next GC.
  if (res.destroyed) return

  // Stream and drop the bytes before `start`: a range request must not buffer the
  // prefix it does not want.
  const source = backend.get(key)
  // A disconnected client never emits `drain`, so waiting for it would hang the
  // request forever and keep `source` (and a temp ZIP's reader) open. One
  // controller per response lets `close` settle both the wait and the reader.
  const controller = new AbortController()
  const onClose = () => {
    controller.abort()
    source.destroy()
  }
  res.once('close', onClose)
  let position = 0
  try {
    for await (const chunk of source) {
      if (controller.signal.aborted || res.destroyed) break
      const chunkStart = position
      const chunkEnd = position + chunk.length - 1
      position += chunk.length
      if (chunkEnd < start) continue
      const slice = chunk.subarray(Math.max(0, start - chunkStart), Math.min(chunk.length, end - chunkStart + 1))
      if (!res.write(slice)) {
        await once(res, 'drain', { signal: controller.signal })
        if (controller.signal.aborted || res.destroyed) break
      }
      if (position > end) break
    }
  } catch (error) {
    // Headers are already out; the only honest thing left is to cut the socket.
    if (!res.destroyed) res.destroy(error)
    return
  } finally {
    res.removeListener('close', onClose)
    source.destroy()
  }
  if (!res.destroyed && !controller.signal.aborted) res.end()
}

/** Below this, the gzip header costs more than the compression saves. */
const COMPRESS_MIN_BYTES = 1024

/**
 * Serves a file from the web bundle, guarding against path traversal and
 * falling back to index.html for client-side routes.
 */
export async function serveStatic(req, res, rootDir, urlPath) {
  let decoded
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0])
  } catch {
    throw fail(400, 'INVALID_INPUT', 'Malformed URL encoding.')
  }
  const relative = normalize(decoded).replace(/^([/\\])+/, '')
  if (relative.split(sep).includes('..')) throw fail(404, 'NOT_FOUND', 'File was not found.')
  const target = join(rootDir, relative)
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep
  if (target !== rootDir && !target.startsWith(rootPrefix)) throw fail(404, 'NOT_FOUND', 'File was not found.')
  const info = await stat(target).catch(() => null)
  if (info?.isFile()) {
    const isHtml = extname(target).toLowerCase() === '.html'
    // Filenames carry no content hash, so a long max-age would serve stale code
    // for an hour after a deploy (and after every edit in development). Revalidate
    // instead: the ETag makes the revalidation a 304, which costs one round trip
    // and no body.
    const etag = 'W/"' + info.size.toString(16) + '-' + Math.round(info.mtimeMs).toString(16) + '"'
    const headers = {
      'content-type': contentTypeFor(target),
      etag,
      'cache-control': isHtml ? 'no-store' : 'no-cache',
      'x-content-type-options': 'nosniff',
    }
    if (!isHtml && req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    // Compression for the files where it pays: a WebAssembly module is the one
    // asset in this bundle that is both large and highly compressible (a 1.4 MB
    // libheif.wasm is ~480 KB gzipped). Text assets compress too, but they are
    // small enough that the CPU per request is not worth it.
    const ext = extname(target).toLowerCase()
    const compressible = ext === '.wasm' || ext === '.js' || ext === '.mjs'
      || ext === '.css' || ext === '.json' || ext === '.svg' || ext === '.md'
    const accepted = String(req.headers['accept-encoding'] || '')
    if (compressible && /\bgzip\b/.test(accepted) && info.size > COMPRESS_MIN_BYTES) {
      let body
      try {
        body = gzipSync(await readFile(target), { level: 6 })
      } catch {
        body = null
      }
      if (body) {
        res.writeHead(200, {
          ...headers,
          'content-encoding': 'gzip',
          'content-length': body.length,
          // A single representation, keyed by the encoding that produced it.
          vary: 'Accept-Encoding',
        })
        if (req.method === 'HEAD') { res.end(); return }
        res.end(body)
        return
      }
    }
    res.writeHead(200, { ...headers, 'content-length': info.size })
    if (req.method === 'HEAD') { res.end(); return }
    const fileStream = createReadStream(target)
    fileStream.on('error', () => { if (!res.destroyed) res.destroy() })
    res.once('close', () => fileStream.destroy())
    fileStream.pipe(res)
    return
  }
  const index = join(rootDir, 'index.html')
  const indexInfo = await stat(index).catch(() => null)
  if (!indexInfo) throw fail(404, 'NOT_FOUND', 'Web client is not built.')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': indexInfo.size,
    'cache-control': 'no-store',
  })
  if (req.method === 'HEAD') { res.end(); return }
  const indexStream = createReadStream(index)
  indexStream.on('error', () => { if (!res.destroyed) res.destroy() })
  res.once('close', () => indexStream.destroy())
  indexStream.pipe(res)
}
