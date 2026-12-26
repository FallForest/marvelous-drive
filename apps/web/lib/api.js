/*
 * api.js — same-origin JSON client for /api/v1.
 *
 * Responsibilities:
 *  - bearer token persistence in localStorage["mdrive-token"];
 *  - one error type (ApiError) carrying HTTP status + contract error code;
 *  - a single 401 hook so the shell can bounce back to the login screen;
 *  - XHR based raw uploads where fetch cannot report progress;
 *  - one archive POST that can follow a text/event-stream progress body.
 */

import { readBlobBuffer } from './sha256.js';

const TOKEN_KEY = 'mdrive-token';
const API_BASE = '/api/v1';

/* localStorage throws in private/opaque origins; keep a memory fallback so the
   app still works for the duration of the page. */
const memory = new Map();
function storageGet(key) {
  try { return window.localStorage.getItem(key); } catch { return memory.has(key) ? memory.get(key) : null; }
}
function storageSet(key, value) {
  try { window.localStorage.setItem(key, value); } catch { memory.set(key, value); }
}
function storageRemove(key) {
  try { window.localStorage.removeItem(key); } catch { memory.delete(key); }
}

let token = storageGet(TOKEN_KEY) || '';
const unauthorizedHandlers = new Set();

export function getToken() { return token; }
export function setToken(value) {
  token = value ? String(value) : '';
  if (token) storageSet(TOKEN_KEY, token);
  else storageRemove(TOKEN_KEY);
}
export function clearToken() { setToken(''); }

/** Register a callback fired when an authenticated request returns 401. */
export function onUnauthorized(handler) {
  unauthorizedHandlers.add(handler);
  return () => unauthorizedHandlers.delete(handler);
}
function fireUnauthorized() {
  for (const handler of unauthorizedHandlers) {
    try { handler(); } catch { /* a broken listener must not mask the 401 */ }
  }
}

class ApiError extends Error {
  constructor(message, options) {
    super(message || 'Request failed');
    this.name = 'ApiError';
    const opts = options || {};
    this.status = opts.status || 0;
    this.code = opts.code || 'NETWORK_ERROR';
    this.payload = opts.payload || null;
  }
  get isUnauthorized() { return this.status === 401; }
  get isNotFound() { return this.status === 404; }
  get isConflict() { return this.status === 409; }
}

const FALLBACK_MESSAGE = {
  400: '请求参数有误。',
  401: '登录已失效，请重新登录。',
  403: '没有执行该操作的权限。',
  404: '未找到对应的内容。',
  409: '操作与现有数据冲突。',
  413: '文件超出大小限制。',
  429: '请求过于频繁，请稍后再试。',
  500: '服务器内部错误。',
  502: '下游服务不可用。',
  503: '服务暂时不可用。',
};

function apiUrl(path) {
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith(API_BASE)) return path;
  return API_BASE + (path.startsWith('/') ? path : '/' + path);
}

function parseBody(text, contentType) {
  if (!text) return null;
  if (contentType && contentType.includes('application/json')) {
    try { return JSON.parse(text); } catch { return null; }
  }
  return text;
}

/** The shared 401 rule: once, for an authenticated call that actually had a
 *  token, clear it and let the shell bounce to login. */
function expireSession(auth) {
  if (!auth || !token) return;
  clearToken();
  fireUnauthorized();
}

/* A malformed server that never emits the blank line between frames must not
   grow the carry string forever; past this the stream is not the contract. */
const MAX_EVENT_CARRY = 1024 * 1024;

/**
 * Splits complete `data: JSON\n\n` frames out of the carry and hands each
 * decoded JSON to `onEvent`. The server's own framing is two newlines; `\r\n`
 * is tolerated so a proxy rewrite cannot wedge the parser. A blank or unknown
 * event is ignored. Returns the unterminated remainder.
 */
function drainFrames(carry, onEvent) {
  let rest = carry;
  for (;;) {
    const match = /\r?\n\r?\n/.exec(rest);
    if (!match) break;
    const raw = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    if (raw.length > MAX_EVENT_CARRY) throw new ApiError('进度流响应无效。', { code: 'INVALID_RESPONSE' });
    const data = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    // Only `data:` lines become an event; keep-alives and comments are blank.
    if (!data) continue;
    onEvent(JSON.parse(data));
  }
  if (rest.length > MAX_EVENT_CARRY) {
    throw new ApiError('进度流响应无效。', { code: 'INVALID_RESPONSE' });
  }
  return rest;
}

/** The four counters the archive stream reports, coalesced to numbers. */
function archiveProgress(frame) {
  return {
    entriesCompleted: Number(frame.entriesCompleted) || 0,
    entriesTotal: Number(frame.entriesTotal) || 0,
    bytesCompleted: Number(frame.bytesCompleted) || 0,
    bytesTotal: Number(frame.bytesTotal) || 0,
  };
}

/**
 * POSTs an archive build and follows its progress.
 *
 * One request only: `?progress=1&temporary=1` plus `Accept: text/event-stream`
 * asks the current server for SSE over an ephemeral ZIP; an older backend
 * ignores `temporary` and answers the same POST with `application/json` —
 * request() handles `{ node }` from that legacy body without a retry, so a
 * build can never run twice.
 *
 * `onProgress({entriesCompleted, entriesTotal, bytesCompleted, bytesTotal})` is
 * optional. Resolves `{ node }` on the frame-complete event; a frame-error
 * throws the ApiError it carried. A stream that closes before either event is
 * an error, never a silent success. The caller's AbortError is preserved.
 */
export async function requestArchive(path, { body, signal, onProgress } = {}) {
  const report = typeof onProgress === 'function' ? onProgress : null;
  let terminal = null;
  let failure = null;

  const payload = await request(path + (path.includes('?') ? '&' : '?') + 'progress=1&temporary=1', {
    method: 'POST',
    body,
    signal,
    headers: { Accept: 'text/event-stream' },
    onEvent(frame) {
      if (!frame || typeof frame !== 'object') return;
      if (frame.type === 'progress') {
        if (report) {
          try { report(archiveProgress(frame)); } catch { /* a broken listener must not stop the stream */ }
        }
        return;
      }
      if (frame.type === 'complete') { terminal = { node: frame.node }; return; }
      if (frame.type === 'error') {
        const envelope = frame.error && typeof frame.error === 'object' ? frame.error : {};
        failure = new ApiError(envelope.message || '打包失败。', {
          status: Number(envelope.status) || 0,
          code: envelope.code || 'INTERNAL_ERROR',
          payload: frame,
        });
      }
      // Unknown frame types are ignored, the same as an unknown SSE event.
    },
  });

  // A legacy JSON answer is already the complete result; no stream, no retry.
  if (payload !== null && typeof payload === 'object') return payload;
  if (failure) throw failure;
  if (!terminal) throw new ApiError('打包进度流意外中断。', { code: 'NETWORK_ERROR' });
  return terminal;
}

/**
 * request('/nodes', { method: 'POST', body: {...} })
 * - body objects are JSON encoded; FormData/Blob pass through untouched;
 * - auth defaults on, so public share calls pass { auth: false };
 * - `opts.onEvent(message)` is internal: only a successful text/event-stream
 *   response hands the raw body over, every ordinary caller reads JSON exactly
 *   as before.
 */
export async function request(path, options) {
  const opts = options || {};
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers(opts.headers || {});
  const auth = opts.auth !== false;
  if (auth && token) headers.set('Authorization', 'Bearer ' + token);
  let body = opts.body;
  if (body !== undefined && body !== null && !(body instanceof FormData) && !(body instanceof Blob) && typeof body !== 'string') {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(body);
  } else if (typeof body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  let controller = null;
  let timer = null;
  let timedOut = false;
  let detachAbort = null;
  let fetchSignal = opts.signal;
  if (timeoutMs > 0) {
    controller = new AbortController();
    fetchSignal = controller.signal;
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort();
      } else if (typeof opts.signal.addEventListener === 'function') {
        const onAbort = () => controller.abort();
        opts.signal.addEventListener('abort', onAbort, { once: true });
        detachAbort = () => opts.signal.removeEventListener('abort', onAbort);
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  const clearTimeoutGuard = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (detachAbort) { detachAbort(); detachAbort = null; }
  };

  let response;
  try {
    response = await fetch(apiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : body,
      signal: fetchSignal,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (error) {
    clearTimeoutGuard();
    if (timedOut) throw new ApiError('请求超时，请重试。', { status: 408, code: 'REQUEST_TIMEOUT' });
    if (error && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接服务器，请检查网络后重试。', { code: 'NETWORK_ERROR' });
  }

  if (!response.ok) {
    let text = '';
    try {
      text = method === 'HEAD' ? '' : await response.text();
    } catch (error) {
      clearTimeoutGuard();
      if (timedOut) throw new ApiError('请求超时，请重试。', { status: 408, code: 'REQUEST_TIMEOUT' });
      if (error && error.name === 'AbortError') throw error;
      throw new ApiError('无法连接服务器，请检查网络后重试。', { code: 'NETWORK_ERROR' });
    }
    clearTimeoutGuard();
    const payload = parseBody(text, response.headers.get('content-type') || '');
    const envelope = payload && typeof payload === 'object' ? payload.error : null;
    const code = (envelope && envelope.code) || 'HTTP_' + response.status;
    const message = (envelope && envelope.message) || FALLBACK_MESSAGE[response.status] || ('请求失败（' + response.status + '）');
    const error = new ApiError(message, { status: response.status, code, payload });
    if (response.status === 401 && opts.expireOn401 !== false && code !== 'INVALID_CREDENTIALS') {
      expireSession(auth);
    }
    throw error;
  }

  // Only an opt-in caller and a real event stream take the streaming path; a
  // legacy JSON answer to the same POST is read below, in this same request.
  const contentType = response.headers.get('content-type') || '';
  if (typeof opts.onEvent === 'function' && contentType.toLowerCase().includes('text/event-stream')) {
    clearTimeoutGuard();
    if (!response.body) throw new ApiError('服务器未返回进度流。', { code: 'INVALID_RESPONSE' });
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let carry = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        carry = drainFrames(carry, opts.onEvent);
      }
      carry += decoder.decode();
      // An unterminated remainder is not a frame; whether its absence is fatal
      // belongs to the caller (requestArchive), which knows the terminal event.
      return null;
    } catch (error) {
      // Abort first: the caller's AbortError is the contract, not a wrapping.
      if (error && error.name === 'AbortError') throw error;
      if (error instanceof ApiError) throw error;
      if (error instanceof SyntaxError) throw new ApiError('进度流响应无效。', { code: 'INVALID_RESPONSE' });
      throw new ApiError('无法连接服务器，请检查网络后重试。', { code: 'NETWORK_ERROR' });
    } finally {
      // On every exit, not just failure: a completed stream is already closed,
      // and an aborted or malformed one must release the lock and cancel bytes.
      try { await reader.cancel(); } catch { /* the stream may already be gone */ }
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }

  let text = '';
  try {
    text = method === 'HEAD' ? '' : await response.text();
  } catch (error) {
    if (timedOut) throw new ApiError('请求超时，请重试。', { status: 408, code: 'REQUEST_TIMEOUT' });
    if (error && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接服务器，请检查网络后重试。', { code: 'NETWORK_ERROR' });
  } finally {
    clearTimeoutGuard();
  }
  return parseBody(text, contentType);
}

export const api = {
  request,
  get: (path, options) => request(path, { ...(options || {}), method: 'GET' }),
  post: (path, body, options) => request(path, { ...(options || {}), method: 'POST', body }),
  put: (path, body, options) => request(path, { ...(options || {}), method: 'PUT', body }),
  patch: (path, body, options) => request(path, { ...(options || {}), method: 'PATCH', body }),
  del: (path, options) => request(path, { ...(options || {}), method: 'DELETE' }),
};

/* ── content URLs ─────────────────────────────────────────────── */
export function contentUrl(id, options) {
  const opts = options || {};
  return API_BASE + '/files/' + encodeURIComponent(id) + '/content' + (opts.download ? '?download=1' : '');
}
export function sharedInfoUrl(token) { return API_BASE + '/shared/' + encodeURIComponent(token); }
export function archiveDownloadUrl(id) { return API_BASE + '/archive-downloads/' + encodeURIComponent(id); }

/** A cancellation the download panel can show exactly as it happened. */
function downloadAborted() {
  const error = new Error('已取消下载。');
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

/**
 * The response length we are allowed to promise the user, or null.
 *
 * `Content-Length` is only the size of the blob when it describes the bytes the
 * stream hands us. A `Content-Encoding` response advertises the COMPRESSED
 * length while the stream is decoded, and a chunked response has no length at
 * all; in both cases a percentage would eventually pass 100%. Reporting "unknown"
 * makes the panel show received bytes on an indeterminate bar instead.
 */
function trustedByteTotal(response) {
  const encoding = (response.headers.get('content-encoding') || '').trim().toLowerCase();
  if (encoding && encoding !== 'identity') return null;
  const header = response.headers.get('content-length');
  if (header === null || header === '') return null;
  const total = Number(header);
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * One binary GET: auth header, network mapping and the error envelope rules
 * shared by fetchBlob() and saveDownloadStream().
 *
 * `auth: false` is the public-share path and never sends a bearer token, even
 * when the page still holds a drive session.
 */
async function openBinary(path, options) {
  const opts = options || {};
  const auth = opts.auth !== false;
  const headers = new Headers();
  if (auth && token) headers.set('Authorization', 'Bearer ' + token);
  // Internal only: the bounded text reader is the one caller that asks for a
  // prefix, and it builds the value itself. Still, every other openBinary rule
  // (bearer, auth:false, signal, ApiError mapping) applies to it unchanged.
  if (opts.range) headers.set('Range', String(opts.range));
  let response;
  try {
    response = await fetch(apiUrl(path), { headers, signal: opts.signal, credentials: 'same-origin' });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new ApiError('无法获取文件内容。', { code: 'NETWORK_ERROR' });
  }
  if (!response.ok) {
    let code = 'HTTP_' + response.status;
    let message = FALLBACK_MESSAGE[response.status] || '无法获取文件内容。';
    try {
      const payload = await response.json();
      if (payload && payload.error) { code = payload.error.code || code; message = payload.error.message || message; }
    } catch { /* non JSON body */ }
    if (response.status === 401 && auth && token) { clearToken(); fireUnauthorized(); }
    throw new ApiError(message, { status: response.status, code });
  }
  return response;
}

/** The most text a preview will decode: 2 MiB, asked for as one Range prefix. */
const TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

/** A malformed 206 envelope is a broken answer, not an ordinary network error. */
function invalidTextResponse(message) {
  return new ApiError(message || '文件内容响应无效，请重试。', { code: 'INVALID_RESPONSE' });
}

/** A body that stopped before its own declared length. */
function textPreviewBroken() {
  return new ApiError('文本读取中断，请重试。', { code: 'NETWORK_ERROR' });
}

/**
 * Parses one `Content-Range: bytes start-end/total` header.
 *
 * Returns null for anything that is not a single, complete byte range: a `*`
 * total, a suffix form, or numbers that do not describe a range inside a
 * non-empty file. A 206 that cannot be checked is not trusted.
 */
function parseContentRange(header) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every((value) => Number.isSafeInteger(value))) return null;
  if (start > end || end >= total) return null;
  return { start, end, total };
}

/**
 * Reads the first 2 MiB of a text file as UTF-8, with the bearer/`auth:false`
 * rules every other request uses.
 *
 * The request asks for `Range: bytes=0-2097151`, which the current server
 * answers with `206` and a `Content-Range`. That 206 is checked against this
 * exact prefix: it has to start at 0, end at `min(total, 2 MiB) - 1`, and the
 * body has to be exactly that long. Anything else — a garbage header, an extra
 * byte, a body that closed early — fails instead of showing half a file as if it
 * were whole. An empty file has no range to serve and answers `200` with no
 * bytes.
 *
 * A server that ignores Range answers `200`. A trusted `Content-Length` over the
 * bound is truncated after exactly 2 MiB and the stream is cancelled at once; a
 * smaller or equal trusted length is read in full and verified, so a dropped
 * socket fails. Without any trustworthy length the body is read only until it
 * ends or one more byte appears past 2 MiB — that one byte is what tells an
 * exactly-2-MiB file apart from a truncated one — and the body is never turned
 * into a Blob or arrayBuffer first.
 *
 * Decoding is streaming: a truncation may land inside a multi-byte character,
 * and that dangling sequence is dropped rather than replaced with `�`; a complete
 * body flushes the decoder. A leading UTF-8 BOM is removed by TextDecoder.
 *
 * Resolves `{ text, truncated }`; the caller's AbortError is rethrown as-is and
 * the reader lock is released on every exit.
 */
export async function fetchTextPreview(path, options) {
  const opts = options || {};
  const response = await openBinary(path, {
    auth: opts.auth,
    signal: opts.signal,
    // Internal Range option: the reader below is the only caller.
    range: 'bytes=0-' + (TEXT_PREVIEW_BYTES - 1),
  });
  if (!response.body) throw textPreviewBroken();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const pieces = [];
  let received = 0;
  let truncated = false;

  /** Stops the body early; a stream that already ended ignores this. */
  const stop = async () => {
    try { await reader.cancel(); } catch { /* already closed or aborted */ }
  };
  /** The one cancellation shape the caller expects, even on a mock transport. */
  const aborted = () => {
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    return error;
  };

  try {
    if (opts.signal && opts.signal.aborted) { await stop(); throw aborted(); }
    if (response.status === 206) {
      const range = parseContentRange(response.headers.get('content-range'));
      // The only valid answer to bytes=0-2097151: the prefix of this file.
      if (!range || range.start !== 0 || range.end !== Math.min(range.total, TEXT_PREVIEW_BYTES) - 1) {
        throw invalidTextResponse();
      }
      const expected = range.end + 1;
      while (received < expected) {
        const { done, value } = await reader.read();
        if (done) break;
        if (received + value.byteLength > expected) throw invalidTextResponse();
        received += value.byteLength;
        pieces.push(decoder.decode(value, { stream: true }));
      }
      // A short body is a dropped socket; the range promised these bytes.
      if (received !== expected) throw textPreviewBroken();
      const extra = await reader.read();
      if (!extra.done && extra.value && extra.value.byteLength) throw invalidTextResponse();
      truncated = range.total > TEXT_PREVIEW_BYTES;
      if (!truncated) pieces.push(decoder.decode());
    } else {
      const total = trustedByteTotal(response);
      // A trusted length is the authority on whether a full prefix is all there
      // is: exactly 2 MiB is complete, anything larger is truncated.
      const target = total !== null ? Math.min(total, TEXT_PREVIEW_BYTES) : null;
      truncated = total !== null && total > TEXT_PREVIEW_BYTES;
      while (target === null || received < target) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = TEXT_PREVIEW_BYTES - received;
        // Without a length, one byte past the bound is the proof that the file
        // is longer than the prefix; at the bound exactly, the next read decides.
        if (value.byteLength === 0) continue;
        // A trusted length the body itself overruns is a broken answer, not a
        // truncation: the header described a different body.
        if (target !== null && !truncated && received + value.byteLength > target) throw textPreviewBroken();
        if (value.byteLength > room) {
          const prefix = value.subarray(0, room);
          received += prefix.byteLength;
          pieces.push(decoder.decode(prefix, { stream: true }));
          truncated = true;
          await stop();
          break;
        }
        received += value.byteLength;
        pieces.push(decoder.decode(value, { stream: true }));
        // A trusted oversize body is dropped the moment the prefix is complete;
        // nothing past 2 MiB is ever downloaded just to be thrown away.
        if (truncated && received >= TEXT_PREVIEW_BYTES) {
          await stop();
          break;
        }
      }
      // A trusted length the body never reached is a dropped socket, exactly as
      // fetchBlob treats it; a body that simply ended is complete.
      if (target !== null && received !== target) throw textPreviewBroken();
      // Only a body that ended on its own is decoded as complete: truncation
      // must not flush the dangling multi-byte sequence into a replacement char.
      if (!truncated) pieces.push(decoder.decode());
    }
  } catch (error) {
    // Abort first: the caller's cancellation is that contract, not a wrapping.
    if (opts.signal && opts.signal.aborted) throw error && error.name === 'AbortError' ? error : aborted();
    if (error && error.name === 'AbortError') throw error;
    if (error instanceof ApiError) throw error;
    throw textPreviewBroken();
  } finally {
    await stop();
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return { text: pieces.join(''), truncated };
}

/** The caller's Blob limit as a real number, or null when unbounded. */
function byteLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * A body over a caller's limit is not an ordinary network failure: the browser
 * can still save it directly, so the message points at that way out.
 */
function downloadTooLarge() {
  return new ApiError('文件超过在线下载上限，请使用浏览器自带的“另存为”直接下载。', { code: 'DOWNLOAD_TOO_LARGE' });
}

/** Readable text for a failure that should not be swallowed. */
function errorText(error, fallback) {
  const text = error && error.message ? String(error.message).trim() : '';
  return text || fallback;
}

/**
 * Authenticated URL for links/images: fetching binary content through fetch
 * keeps the bearer header, so blobs are turned into object URLs by the caller.
 *
 * `onProgress(loaded, total)` is optional. The body is counted through a
 * TransformStream and re-wrapped as a Response, so the blob is still accumulated
 * by the browser and the client never keeps an unbounded chunk array. When
 * `total` is null the response gave no trustworthy length (chunked, compressed,
 * or a synthetic test stream): callers must show an indeterminate bar.
 *
 * `maxBytes` is optional and only for callers who cannot hold a huge file: a
 * declared length over the limit is refused before buffering, and a chunked
 * body is counted and stopped as soon as it crosses the same limit. A response
 * with no readable body or no TransformStream cannot be bounded, so it is
 * refused instead of read whole; only a trusted zero length still resolves to an
 * empty Blob. Without a limit the old contract is byte-for-byte unchanged.
 */
export async function fetchBlob(path, options) {
  const opts = options || {};
  const response = await openBinary(path, opts);
  const report = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const maxBytes = byteLimit(opts.maxBytes);
  // The old contract — no listener, no limit, no wrapper — stays byte-for-byte.
  if (!report && maxBytes === null) return response.blob();

  const total = trustedByteTotal(response);
  const reportProgress = (loaded) => {
    if (!report) return;
    try { report(loaded, total); } catch { /* a broken listener must not stop the bytes */ }
  };
  reportProgress(0);

  if (maxBytes !== null && total !== null && total > maxBytes) {
    // Refuse a declared oversize before reading any of it.
    try { await response.body.cancel(); } catch { /* body may be absent or locked */ }
    throw downloadTooLarge();
  }

  // Without a readable body and TransformStream the cap cannot be enforced: a
  // whole-body read here would only reject after every byte was buffered. A
  // trusted zero length is the one answer that needs no read at all.
  if (!response.body || typeof TransformStream !== 'function') {
    if (maxBytes !== null) {
      try { await response.body.cancel(); } catch { /* absent or locked */ }
      if (opts.signal && opts.signal.aborted) throw downloadAborted();
      if (total === 0) return new Blob([], { type: response.headers.get('content-type') || '' });
      throw downloadTooLarge();
    }
    try {
      const blob = await response.blob();
      reportProgress(blob.size);
      return blob;
    } catch (error) {
      if (opts.signal && opts.signal.aborted) throw downloadAborted();
      throw error;
    }
  }

  let received = 0;
  const counter = new TransformStream({
    transform(chunk, controller) {
      received += chunk && typeof chunk.byteLength === 'number' ? chunk.byteLength : 0;
      // A chunked response has no length to check first; stop at the crossing
      // point so the client never buffers past the limit.
      if (maxBytes !== null && received > maxBytes) throw downloadTooLarge();
      reportProgress(received);
      controller.enqueue(chunk);
    },
  });
  try {
    // Response(stream).blob() lets the browser accumulate the bytes. Holding the
    // chunks in an array here would double a 2 GiB download in JS memory.
    const streamed = response.body.pipeThrough(counter);
    const wrapped = new Response(streamed, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    const blob = await wrapped.blob();
    if (opts.signal && opts.signal.aborted) throw downloadAborted();
    // A trusted Content-Length is a promise about the body. A proxy that drops
    // the socket can close the stream early; saving that short blob as the file
    // would silently truncate it.
    if (total !== null && received !== total) throw new ApiError('下载中断，请重新下载。', { code: 'NETWORK_ERROR' });
    if (received !== blob.size && total === null) reportProgress(blob.size);
    return blob;
  } catch (error) {
    if (opts.signal && opts.signal.aborted) throw downloadAborted();
    if (error && error.name === 'AbortError') throw error;
    if (error instanceof ApiError) throw error;
    throw new ApiError('下载中断，请重新下载。', { code: 'NETWORK_ERROR' });
  }
}

/**
 * Streams a binary response straight into a FileSystemFileHandle.
 *
 * `handle.createWritable()` is awaited by the caller (a browser picker must be
 * opened from its own click before this function is called). Bytes are piped,
 * never collected in a Blob, so a multi-GB share download keeps flat memory and
 * honours the writable's backpressure. A trusted Content-Length is verified in
 * the transform's flush, before the writable closes: a short body errors the
 * pipe, the writable is aborted, and no truncated file is committed.
 *
 * Piping needs a readable body and a TransformStream. Without both, this throws
 * UNSUPPORTED (a private caller may save natively) rather than reading the whole
 * body; only a trusted zero-length response still closes an empty file.
 *
 * Resolves `{ size }` with the bytes actually written. Abort is preserved as an
 * AbortError; other failures carry a readable message (network or disk).
 */
export async function saveDownloadStream(path, handle, options) {
  const opts = options || {};
  if (!handle || typeof handle.createWritable !== 'function') {
    throw new ApiError('当前浏览器不支持直接保存到磁盘。', { code: 'UNSUPPORTED' });
  }
  if (opts.signal && opts.signal.aborted) throw downloadAborted();
  const response = await openBinary(path, opts);
  const total = trustedByteTotal(response);
  const report = (loaded) => {
    try { if (typeof opts.onProgress === 'function') opts.onProgress(loaded, total); } catch { /* listener */ }
  };

  // Checked before any writable exists: without a readable body and a
  // TransformStream there is nothing to pipe, and buffering the whole body
  // instead would break the flat-memory contract this function exists for.
  const streamable = Boolean(response.body) && typeof TransformStream === 'function';
  if (!streamable && total !== 0) {
    try { await response.body.cancel(); } catch { /* absent or locked */ }
    throw new ApiError('当前浏览器不支持流式保存。', { code: 'UNSUPPORTED' });
  }

  const abortWritable = async (writable) => {
    try { await writable.abort(); } catch { /* already closed or errored */ }
  };

  let writable;
  try {
    writable = await handle.createWritable();
  } catch (error) {
    if (opts.signal && opts.signal.aborted) throw downloadAborted();
    if (error && error.name === 'AbortError') throw error;
    throw new ApiError('无法创建保存文件：' + errorText(error, '请检查保存位置。'), { code: 'SAVE_FAILED' });
  }

  report(0);
  const fail = async (error) => {
    await abortWritable(writable);
    if (opts.signal && opts.signal.aborted) return downloadAborted();
    if (error && error.name === 'AbortError') return downloadAborted();
    if (error instanceof ApiError) return error;
    const name = error && error.name;
    if (name === 'QuotaExceededError' || name === 'NotAllowedError'
      || name === 'NoModificationAllowedError' || name === 'InvalidStateError') {
      return new ApiError('保存到磁盘失败：' + errorText(error, '请检查磁盘空间或保存位置。'), { code: 'SAVE_FAILED' });
    }
    return new ApiError('下载中断，请重新下载。', { code: 'NETWORK_ERROR' });
  };

  if (total === 0 && !streamable) {
    // A trusted zero length is the one body that needs no read: close an empty
    // file instead of collecting bytes that the header says are not there.
    try {
      await writable.close();
      return { size: 0 };
    } catch (error) {
      throw await fail(error);
    }
  }

  let received = 0;
  const verifier = new TransformStream({
    transform(chunk, controller) {
      received += chunk && typeof chunk.byteLength === 'number' ? chunk.byteLength : 0;
      report(received);
      controller.enqueue(chunk);
    },
    flush() {
      // Runs before the writable's close: a dropped socket must not commit a
      // partial file that looks complete.
      if (total !== null && received !== total) {
        throw new ApiError('下载中断，请重新下载。', { code: 'NETWORK_ERROR' });
      }
    },
  });
  try {
    // pipeTo gives backpressure and cancels the body when the signal aborts.
    await response.body.pipeThrough(verifier).pipeTo(writable, opts.signal ? { signal: opts.signal } : undefined);
    if (opts.signal && opts.signal.aborted) throw downloadAborted();
    return { size: received };
  } catch (error) {
    throw await fail(error);
  }
}

/**
 * True on iOS and iPadOS, including iPadOS 13+ desktop-class Safari whose UA
 * claims Macintosh while exposing multi-touch (`maxTouchPoints > 1`).
 */
export function isIOSOrIPadOS(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  const platform = String(nav.platform || '');
  const maxTouchPoints = Number(nav.maxTouchPoints) || 0;
  return (platform === 'MacIntel' || /Macintosh/i.test(ua)) && maxTouchPoints > 1;
}

/**
 * Save a Blob under a filename without leaking the object URL.
 *
 * Forces `application/octet-stream` via zero-copy `slice()` so Safari/iPadOS
 * WebKit does not open an inline-viewable MIME type (e.g. `application/pdf`)
 * in the current tab and unload the app mid-batch.
 */
export function saveBlob(blob, filename) {
  const payload = blob instanceof Blob
    ? (blob.type === 'application/octet-stream' ? blob : blob.slice(0, blob.size, 'application/octet-stream'))
    : new Blob([blob], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(payload);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'download';
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  const revokeTimer = setTimeout(() => URL.revokeObjectURL(url), 20000);
  if (revokeTimer && typeof revokeTimer.unref === 'function') revokeTimer.unref();
}

/* The one-shot downloadNode() helper is gone: every download now goes through
   lib/downloads.js, which owns the task, its progress and its retry. A second
   fire-and-forget path would be a second set of rules for the same bytes. */

/**
 * XHR raw upload: fetch has no upload progress events, so the two PUT flows
 * (simple and resumable chunk) go through XHR with the same auth header.
 *
 * Guards against silent TCP stalls with an activity watchdog: resets on every
 * advancing `xhr.upload` progress tick, switches to `responseTimeoutMs` once
 * the upload body finishes sending, and rejects with a retryable 408
 * `UPLOAD_TIMEOUT` so `upload.js` can recover automatically.
 */
export function putRaw(path, blob, options) {
  const opts = options || {};
  const makeAbortError = () => {
    const error = new ApiError('已取消上传。', { code: 'ABORTED' });
    error.name = 'AbortError';
    return error;
  };
  const blobBytes = blob && typeof blob.size === 'number' && Number.isFinite(blob.size) ? blob.size : 0;
  const defaultResponseMs = Math.max(12_000, Math.min(45_000, Math.ceil(blobBytes / (128 * 1024)) * 1000));
  const stallMs = opts.stallTimeoutMs === false
    ? 0
    : (opts.stallTimeoutMs !== undefined ? Math.max(0, Number(opts.stallTimeoutMs) || 0) : 10_000);
  const connectMs = opts.connectTimeoutMs !== undefined
    ? Math.max(0, Number(opts.connectTimeoutMs) || 0)
    : (opts.stallTimeoutMs !== undefined ? stallMs : 12_000);
  const responseMs = opts.responseTimeoutMs !== undefined
    ? Math.max(0, Number(opts.responseTimeoutMs) || 0)
    : (opts.stallTimeoutMs !== undefined ? stallMs : defaultResponseMs);

  const ios = isIOSOrIPadOS();
  const useFetch = opts.transport === 'fetch' || (ios && typeof fetch === 'function' && opts.transport !== 'xhr');
  const requestUrl = (() => {
    const base = apiUrl(path);
    if (!opts.freshConnection) return base;
    return base + (base.includes('?') ? '&' : '?') + 'fresh=1';
  })();

  if (useFetch) {
    return (async () => {
      if (opts.signal && opts.signal.aborted) throw makeAbortError();
      let payload = blob;
      if (blob instanceof Blob && blob.size > 0 && blob.size <= 4 * 1024 * 1024) {
        try {
          payload = await readBlobBuffer(blob, { signal: opts.signal, timeoutMs: connectMs || 12_000 });
        } catch (error) {
          if (error && (error.name === 'AbortError' || error.status === 408 || error.code === 'UPLOAD_TIMEOUT')) {
            throw error;
          }
          throw new ApiError('读取本地文件失败，请重试。', { code: 'NETWORK_ERROR' });
        }
      }
      if (opts.signal && opts.signal.aborted) throw makeAbortError();

      const fetchTimeoutMs = opts.responseTimeoutMs !== undefined
        ? responseMs
        : (opts.stallTimeoutMs !== undefined ? stallMs : Math.max(connectMs, responseMs, 20_000));
      const ctrl = new AbortController();
      let timedOut = false;
      let timer = null;
      let heartbeat = null;
      let startedAt = Date.now();
      let hiddenAt = 0;
      let onAbort = null;
      let onOnline = null;
      let onVisibility = null;
      let onResumeWake = null;

      const triggerTimeout = () => {
        if (timedOut) return;
        timedOut = true;
        ctrl.abort();
      };
      const checkStale = () => {
        if (!timedOut && fetchTimeoutMs > 0 && (Date.now() - startedAt >= fetchTimeoutMs)) {
          triggerTimeout();
        }
      };

      if (opts.signal && typeof opts.signal.addEventListener === 'function') {
        onAbort = () => ctrl.abort();
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (fetchTimeoutMs > 0) {
        timer = setTimeout(triggerTimeout, fetchTimeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        heartbeat = setInterval(checkStale, 2000);
        if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        onOnline = () => {
          if (!timedOut && Date.now() - startedAt >= 2000) triggerTimeout();
        };
        window.addEventListener('online', onOnline);
        onResumeWake = () => checkStale();
        window.addEventListener('pageshow', onResumeWake);
        window.addEventListener('focus', onResumeWake);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        onVisibility = () => {
          if (document.visibilityState === 'hidden') {
            hiddenAt = Date.now();
            return;
          }
          if (document.visibilityState === 'visible') {
            const hiddenMs = hiddenAt ? (Date.now() - hiddenAt) : 0;
            hiddenAt = 0;
            if (!timedOut && hiddenMs >= 3000 && (Date.now() - startedAt >= 2000)) {
              triggerTimeout();
              return;
            }
            checkStale();
          }
        };
        document.addEventListener('visibilitychange', onVisibility);
      }

      const headers = new Headers();
      if (token) headers.set('Authorization', 'Bearer ' + token);
      if (opts.contentType) headers.set('Content-Type', opts.contentType);
      if (opts.headers) {
        for (const key of Object.keys(opts.headers)) {
          if (opts.headers[key] !== undefined && opts.headers[key] !== null) {
            headers.set(key, String(opts.headers[key]));
          }
        }
      }

      try {
        let response;
        try {
          response = await fetch(requestUrl, {
            method: 'PUT',
            headers,
            body: payload,
            signal: ctrl.signal,
            credentials: 'same-origin',
            cache: 'no-store',
          });
        } catch (error) {
          if (opts.signal && opts.signal.aborted) throw makeAbortError();
          if (timedOut) throw new ApiError('上传连接超时，请重试。', { status: 408, code: 'UPLOAD_TIMEOUT' });
          if (error && error.name === 'AbortError') throw makeAbortError();
          throw new ApiError('上传中断，请重试。', { code: 'NETWORK_ERROR' });
        }

        let text = '';
        try {
          text = await response.text();
        } catch (error) {
          if (opts.signal && opts.signal.aborted) throw makeAbortError();
          if (timedOut) throw new ApiError('上传连接超时，请重试。', { status: 408, code: 'UPLOAD_TIMEOUT' });
          if (error && error.name === 'AbortError') throw makeAbortError();
          throw new ApiError('上传中断，请重试。', { code: 'NETWORK_ERROR' });
        }

        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        if (!response.ok) {
          const envelope = parsed && parsed.error;
          const error = new ApiError(
            (envelope && envelope.message) || FALLBACK_MESSAGE[response.status] || '上传失败（' + response.status + '）',
            { status: response.status, code: (envelope && envelope.code) || 'HTTP_' + response.status, payload: parsed },
          );
          if (response.status === 401 && token) { clearToken(); fireUnauthorized(); }
          throw error;
        }
        const totalBytes = payload && typeof payload.byteLength === 'number' ? payload.byteLength : blobBytes;
        if (opts.onProgress) opts.onProgress(totalBytes, totalBytes);
        return parsed;
      } finally {
        if (timer) { clearTimeout(timer); timer = null; }
        if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
        if (onAbort && opts.signal && typeof opts.signal.removeEventListener === 'function') {
          opts.signal.removeEventListener('abort', onAbort);
        }
        if (onOnline && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('online', onOnline);
        }
        if (onResumeWake && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('pageshow', onResumeWake);
          window.removeEventListener('focus', onResumeWake);
        }
        if (onVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility);
        }
      }
    })();
  }

  return new Promise((resolve, reject) => {
    if (opts.signal && opts.signal.aborted) {
      reject(makeAbortError());
      return;
    }

    const sendWithXhr = (payload) => {
      if (opts.signal && opts.signal.aborted) {
        reject(makeAbortError());
        return;
      }
      const xhr = new XMLHttpRequest();
      let settled = false;
      let timer = null;
      let heartbeat = null;
      let lastLoaded = -1;
      let uploadCompleted = false;
      let lastActivityAt = Date.now();
      let activeTimeoutMs = 0;
      let hiddenAt = 0;
      let onAbort = null;
      let onOnline = null;
      let onVisibility = null;
      let onResumeWake = null;

      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
        if (onAbort && opts.signal && typeof opts.signal.removeEventListener === 'function') {
          opts.signal.removeEventListener('abort', onAbort);
          onAbort = null;
        }
        if (onOnline && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('online', onOnline);
          onOnline = null;
        }
        if (onResumeWake && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('pageshow', onResumeWake);
          window.removeEventListener('focus', onResumeWake);
          onResumeWake = null;
        }
        if (onVisibility && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility);
          onVisibility = null;
        }
      };
      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const abortTimeout = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { xhr.abort(); } catch { /* ignore */ }
        reject(new ApiError('上传连接超时，请重试。', { status: 408, code: 'UPLOAD_TIMEOUT' }));
      };
      const armTimer = (ms) => {
        if (timer) { clearTimeout(timer); timer = null; }
        lastActivityAt = Date.now();
        activeTimeoutMs = ms > 0 ? ms : 0;
        if (!(ms > 0) || settled) return;
        timer = setTimeout(abortTimeout, ms);
        if (timer && typeof timer.unref === 'function') timer.unref();
      };
      const checkStale = () => {
        if (!settled && activeTimeoutMs > 0 && (Date.now() - lastActivityAt >= activeTimeoutMs)) {
          abortTimeout();
        }
      };

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        onOnline = () => {
          if (!settled && Date.now() - lastActivityAt >= 2000) abortTimeout();
        };
        window.addEventListener('online', onOnline);
        onResumeWake = () => checkStale();
        window.addEventListener('pageshow', onResumeWake);
        window.addEventListener('focus', onResumeWake);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        onVisibility = () => {
          if (document.visibilityState === 'hidden') {
            hiddenAt = Date.now();
            return;
          }
          if (document.visibilityState === 'visible') {
            const hiddenMs = hiddenAt ? (Date.now() - hiddenAt) : 0;
            hiddenAt = 0;
            if (!settled && hiddenMs >= 3000 && (Date.now() - lastActivityAt >= 2000)) {
              abortTimeout();
              return;
            }
            checkStale();
          }
        };
        document.addEventListener('visibilitychange', onVisibility);
      }

      xhr.open('PUT', requestUrl, true);
      if (connectMs > 0 || responseMs > 0) {
        try { xhr.timeout = Math.max(60_000, connectMs + responseMs * 2); } catch { /* ignore */ }
      }
      if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
      if (opts.contentType) xhr.setRequestHeader('Content-Type', opts.contentType);
      if (opts.headers) {
        for (const key of Object.keys(opts.headers)) {
          if (opts.headers[key] !== undefined && opts.headers[key] !== null) xhr.setRequestHeader(key, String(opts.headers[key]));
        }
      }
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable) {
          if (event.loaded > lastLoaded) {
            lastLoaded = event.loaded;
            if (!uploadCompleted) armTimer(stallMs);
          }
          if (opts.onProgress) opts.onProgress(event.loaded, event.total);
        } else if (!uploadCompleted) {
          armTimer(stallMs);
        }
      });
      xhr.upload.addEventListener('load', () => {
        uploadCompleted = true;
        armTimer(responseMs);
      });
      xhr.addEventListener('load', () => {
        let parsed = null;
        try { parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { parsed = null; }
        if (xhr.status >= 200 && xhr.status < 300) { settleResolve(parsed); return; }
        const envelope = parsed && parsed.error;
        const error = new ApiError(
          (envelope && envelope.message) || FALLBACK_MESSAGE[xhr.status] || '上传失败（' + xhr.status + '）',
          { status: xhr.status, code: (envelope && envelope.code) || 'HTTP_' + xhr.status, payload: parsed },
        );
        if (xhr.status === 401 && token) { clearToken(); fireUnauthorized(); }
        settleReject(error);
      });
      xhr.addEventListener('error', () => settleReject(new ApiError('上传中断，请重试。', { code: 'NETWORK_ERROR' })));
      xhr.addEventListener('timeout', () => settleReject(new ApiError('上传连接超时，请重试。', { status: 408, code: 'UPLOAD_TIMEOUT' })));
      xhr.addEventListener('abort', () => settleReject(makeAbortError()));
      if (opts.signal && typeof opts.signal.addEventListener === 'function') {
        onAbort = () => {
          try { xhr.abort(); } catch { /* ignore */ }
          if (!settled) settleReject(makeAbortError());
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (connectMs > 0 || stallMs > 0 || responseMs > 0) {
        heartbeat = setInterval(checkStale, 2000);
        if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
      }
      armTimer(connectMs);
      xhr.send(payload);
    };

    if (ios && blob instanceof Blob && blob.size > 0 && blob.size <= 4 * 1024 * 1024) {
      readBlobBuffer(blob, { signal: opts.signal, timeoutMs: connectMs || 12_000 }).then(
        (buffer) => sendWithXhr(buffer),
        (error) => {
          if (error && (error.name === 'AbortError' || error.status === 408 || error.code === 'UPLOAD_TIMEOUT')) {
            reject(error);
            return;
          }
          reject(new ApiError('读取本地文件失败，请重试。', { code: 'NETWORK_ERROR' }));
        },
      );
      return;
    }

    sendWithXhr(blob);
  });
}
