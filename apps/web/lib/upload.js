/*
 * upload.js — two upload flows, chosen by size.
 *
 *   <= 8 MiB  PUT /uploads?parentId=&name=      (single request)
 *   >  8 MiB  POST /uploads/sessions + chunked PUTs + complete
 *
 * Before either flow starts, a file above 1 MiB probes GET /blobs/<sha256>:
 * when the server already holds those bytes the upload is reduced to
 * POST /uploads/instant and no content is transferred at all. The probe is a
 * best-effort shortcut — a 404, an old server or a network hiccup falls back to
 * the normal flow silently.
 *
 * Both flows publish progress through an EventTarget-like emitter so the queue
 * UI subscribes once per item. SHA-256 is computed with crypto.subtle for small
 * inputs and on a shared background worker for a large Blob (see sha256.js), and
 * sent as X-Checksum-Sha256 / session sha256 so the server can reject corruption.
 */

import { isIOSOrIPadOS, putRaw, request } from './api.js';
import { readBlobBuffer, sha256Stream, sha256Background } from './sha256.js';

export const SIMPLE_LIMIT = 8 * 1024 * 1024; // 8 MiB
/** Above this a local Blob is hashed on the shared background worker. */
const BACKGROUND_HASH_LIMIT = 64 * 1024 * 1024; // 64 MiB
const CHUNK_SIZE = 2 * 1024 * 1024;   // 2 MiB chunks: faster stall recovery & less socket buffer blocking
const IOS_SIMPLE_LIMIT = 2 * 1024 * 1024; // 2 MiB on iOS/iPadOS Safari
const IOS_CHUNK_SIZE = 2 * 1024 * 1024;   // 2 MiB chunks on iOS/iPadOS Safari
const IOS_SUBTLE_LIMIT = 16 * 1024 * 1024; // 16 MiB WebCrypto ceiling on iOS/iPadOS Safari
export const INSTANT_LIMIT = 1024 * 1024;    // only files above 1 MiB probe for a dedup hit
export const UPLOAD_CONCURRENCY = 3;         // transfers in flight at once
const CHUNK_PARALLEL = 2;             // chunks of one file in flight at once
export const MAX_ATTEMPTS = 4;               // first try plus three automatic retries
/** Backoff before retry 1/2/3. A dropped wifi link is usually back within seconds. */
export const RETRY_BACKOFF = [1000, 3000, 9000];

/**
 * Whether an error is worth another attempt.
 *
 * 408/429/5xx are transient by definition; a 0 means the XHR never reached the
 * server at all. Everything else — quota, bad chunk size, checksum mismatch —
 * is a statement about the request, and repeating it would just waste a slot.
 */
export function isRetryable(error) {
  if (!error) return false;
  if (error.name === 'AbortError') return false;
  if (error.code === 'UPLOAD_FINALIZING') return true;
  const status = Number(error.status) || 0;
  if (status === 0) return error.code === 'NETWORK_ERROR' || /network|offline|中断/i.test(String(error.message || ''));
  return status === 408 || status === 429 || status >= 500;
}

// A pause or cancellation releases the slot immediately, even mid-backoff or
// while waiting for an offline link to come back online.
function waitForRetry(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let offlineTimer = null;
    let waitOnline = false;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (offlineTimer) { clearTimeout(offlineTimer); offlineTimer = null; }
      signal.removeEventListener('abort', onAbort);
      if (waitOnline && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('focus', onWake);
      }
      if (waitOnline && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onWake);
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => finish();
    const onOnline = () => {
      if (!timer) finish();
    };
    const onWake = () => {
      if (!timer && (typeof navigator === 'undefined' || navigator.onLine !== false)) finish();
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (typeof navigator !== 'undefined' && navigator.onLine === false
      && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      waitOnline = true;
      window.addEventListener('online', onOnline, { once: true });
      window.addEventListener('focus', onWake);
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onWake);
      }
    }

    timer = setTimeout(() => {
      timer = null;
      if (waitOnline && typeof navigator !== 'undefined' && navigator.onLine === false) {
        offlineTimer = setTimeout(finish, 10_000);
        if (offlineTimer && typeof offlineTimer.unref === 'function') offlineTimer.unref();
        return;
      }
      finish();
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * An AbortSignal that aborts when any of the inputs does, plus the explicit way
 * to release it: { signal, dispose }.
 *
 * Upload attempts need this because two independent stops exist: the attempt's
 * own controller (pause/cancel) and the uploader's lifetime (sign-out). Native
 * AbortSignal.any is used when present and needs no cleanup (dispose is a
 * no-op); the fallback subscribes plain listeners to every source, so it must
 * be disposed once the attempt settles. `once: true` only removes a listener
 * that actually fired, and a normal completion, a failure or a retry must not
 * leave one behind on the long-lived lifetime signal: such a listener keeps the
 * whole attempt closure (and the File and onProgress it captures) reachable for
 * as long as the account stays signed in.
 */
function composeSignals(...signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return { signal: new AbortController().signal, dispose() {} };
  if (list.length === 1) return { signal: list[0], dispose() {} };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    try { return { signal: AbortSignal.any(list), dispose() {} }; } catch { /* fall through to the listeners */ }
  }
  const combined = new AbortController();
  const stop = () => { combined.abort(); };
  const subscribed = [];
  for (const signal of list) {
    if (signal.aborted) { combined.abort(); break; }
    if (typeof signal.addEventListener !== 'function') continue;
    signal.addEventListener('abort', stop, { once: true });
    subscribed.push(signal);
  }
  const dispose = () => {
    // Unsubscribe from every source, fired or not, so neither this attempt's
    // controller nor the uploader's lifetime retains the attempt after it ends.
    for (const signal of subscribed) {
      try { signal.removeEventListener('abort', stop); } catch { /* ignore */ }
    }
    subscribed.length = 0;
  };
  return { signal: combined.signal, dispose };
}

/**
 * Tiny emitter: on(event, fn) -> off().
 * Events: progress (network bytes), hash-progress (hashing bytes), state, done.
 */
function createEmitter() {
  const listeners = new Map();
  return {
    on(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
      return () => { const set = listeners.get(type); if (set) set.delete(handler); };
    },
    emit(type, payload) {
      const set = listeners.get(type);
      if (!set) return;
      for (const handler of Array.from(set)) {
        try { handler(payload); } catch (error) { console.warn('[mdrive] upload listener failed', error); }
      }
    },
  };
}

function supportsSubtle() {
  return !!(typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function');
}

/**
 * Lowercase SHA-256, including insecure HTTP origins and large local files.
 *
 * Optional { signal, onProgress }: cancellation is checked before the read and
 * after the digest, and onProgress(loadedBytes) only ever reports bytes that
 * were really hashed — the whole input, once, at the end.
 *
 * A large Blob (> 64 MiB) is hashed on the shared background worker so a folder
 * of big files no longer blocks the page for seconds; the byte progress it
 * reports is real, slice by slice. Everything else keeps its old route: WebCrypto
 * for an in-memory buffer or a small Blob, and the bounded main-thread stream
 * when the origin has no crypto.subtle. If no worker can run (an old browser, a
 * CSP that blocks worker-src, a broken module) the same stream takes over, so
 * correctness never depends on the worker.
 */
function fetchTimeoutFor(bytes) {
  return Math.max(25_000, Math.min(120_000, Math.ceil(Math.max(0, Number(bytes) || 0) / (64 * 1024)) * 1000));
}

export async function sha256(blob, { signal, onProgress } = {}) {
  if (signal && signal.aborted) throw abortError();
  const report = typeof onProgress === 'function' ? onProgress : null;
  if (blob instanceof Blob && isIOSOrIPadOS() && blob.size > IOS_SUBTLE_LIMIT) {
    return sha256Stream(blob, { signal, onProgress: report, chunkSize: 2 * 1024 * 1024 });
  }
  if (blob instanceof Blob && blob.size > BACKGROUND_HASH_LIMIT) {
    return sha256Background(blob, { signal, onProgress: report });
  }
  if (!supportsSubtle()) {
    return sha256Stream(blob, { signal, onProgress: report }); // HTTP fallback, same contract
  }
  let buffer;
  if (blob instanceof Blob) buffer = await readBlobBuffer(blob, { signal, timeoutMs: 30_000 });
  else buffer = blob;
  if (signal && signal.aborted) throw abortError();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  if (signal && signal.aborted) throw abortError();
  if (report) report(buffer.byteLength);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function mimeOf(file) {
  if (file.type) return file.type;
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.md') || name.endsWith('.markdown')) return 'text/markdown';
  if (name.endsWith('.txt') || name.endsWith('.log')) return 'text/plain';
  if (name.endsWith('.json')) return 'application/json';
  if (name.endsWith('.pdf')) return 'application/pdf';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.csv')) return 'text/csv';
  return 'application/octet-stream';
}

/** 1.2 MB/s from a byte rate. */
export function formatSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0;
  if (value <= 0) return '';
  if (value < 1024) return Math.round(value) + ' B/s';
  if (value < 1024 * 1024) return (value / 1024).toFixed(0) + ' KB/s';
  return (value / (1024 * 1024)).toFixed(1) + ' MB/s';
}

/** Whole seconds left at the measured speed, or null when nothing is moving. */
export function etaSeconds(remainingBytes, bytesPerSecond) {
  const remaining = Number(remainingBytes) || 0;
  const speed = Number(bytesPerSecond) || 0;
  if (remaining <= 0) return 0;
  if (speed <= 0) return null;
  return Math.max(1, Math.round(remaining / speed));
}

/** Row status line: "1.2 MB/s · 剩余 8s" while bytes move, otherwise "42%". */
export function transferLabel(task) {
  const t = task || {};
  const pct = Math.round((Number(t.progress) || 0) * 100);
  const speed = Number(t.speed) || 0;
  const eta = etaSeconds((Number(t.size) || 0) - (Number(t.uploaded) || 0), speed);
  if (speed > 0 && eta !== null && eta > 0) return formatSpeed(speed) + ' · 剩余 ' + eta + 's';
  return pct + '%';
}

function encodeQuery(params) {
  const search = new URLSearchParams();
  for (const key of Object.keys(params)) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

let counter = 0;
function nextId() {
  counter += 1;
  return 'up-' + Date.now().toString(36) + '-' + counter;
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * The AbortError that means "the uploader for this account was retired", not
 * "the user paused or canceled this row". Carries `interrupted` so a caller can
 * tell a sign-out from a deliberate stop, and settles outcomeOf waiters of a
 * folder plan with a distinguishable rejection.
 */
function interruptedError() {
  const error = abortError();
  error.interrupted = true;
  return error;
}

/**
 * Ask the server whether it already holds these bytes.
 *
 * Resolves to { node, deduplicated } when the file was created without a body,
 * or null for every other outcome — the caller then uploads normally. Nothing in
 * here may fail an upload: the probe is a shortcut, not a requirement.
 */
async function tryInstantUpload(task, file, options) {
  const opts = options || {};
  const client = opts.client || { request, putRaw };
  const hash = opts.hash || '';
  if (!hash || !file || !(file.size > INSTANT_LIMIT)) return null;
  if (typeof client.request !== 'function') return null;

  let probe = null;
  try {
    probe = await client.request('/blobs/' + encodeURIComponent(hash), { signal: opts.signal, timeoutMs: 15000 });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    return null; // 404 on a server without the route, or a network blip
  }
  if (!probe || probe.exists !== true) return null;

  try {
    const payload = await client.request('/uploads/instant', {
      method: 'POST',
      signal: opts.signal,
      timeoutMs: 30000,
      body: {
        name: task.name,
        parentId: opts.parentId || undefined,
        workspaceId: !opts.parentId && opts.workspaceId ? opts.workspaceId : undefined,
        sha256: hash,
        size: file.size,
        mime: task.type,
        onConflict: opts.onConflict || undefined,
        expectedVersion: opts.expectedVersion,
        expectedNodeId: opts.expectedNodeId,
      },
    });
    const node = payload && payload.node ? payload.node : payload;
    if (!node || !node.id) return null;
    return { node, deduplicated: true };
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    if (error && error.status === 409) throw error;
    // BLOB_NOT_FOUND (the blob was evicted meanwhile) or an old build: upload it.
    return null;
  }
}

/**
 * Create an upload task.
 *
 * options: { file, parentId, onConflict, api, signal }
 *   api: { request, putRaw } — injected so the module stays testable.
 *   signal: optional lifetime signal from the uploader that owns this task. It
 *     is combined with each attempt's own signal, so retiring the uploader
 *     aborts hashing and every network request without looking like a pause.
 * Returns a task with: id, name, size, state, progress, cancel(), pause(),
 * resume(), retry(), start(), markQueued() (wait again without starting, emits
 * `queued`), attachScheduler(), and an emitter (on). A task handed to a
 * scheduler is "owned" by it: retry()/resume() then re-enter that scheduler as
 * queued instead of starting a transfer that would ignore the live limit.
 */
export function createUploadTask(options) {
  const opts = options || {};
  const file = opts.file;
  const parentId = opts.parentId || null;
  const workspaceId = !parentId && opts.workspaceId ? String(opts.workspaceId) : null;
  const onConflict = opts.onConflict || null;
  const conditions = { expectedVersion: opts.expectedVersion, expectedNodeId: opts.expectedNodeId };
  const client = opts.api || { request, putRaw };
  // A task handed a session id is a *resume*: the bytes are partly on the
  // server already, so it skips the dedup probe and the hash has usually been
  // computed before the reload that lost the File object.
  const resumeSessionId = opts.sessionId || null;
  // Injected in tests so the backoff does not make the suite wait 13 seconds.
  const backoff = Array.isArray(opts.retryBackoff) && opts.retryBackoff.length ? opts.retryBackoff : RETRY_BACKOFF;
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) || MAX_ATTEMPTS);
  const estimatedChunks = Math.max(1, Math.ceil((Number(file?.size) || 0) / (isIOSOrIPadOS() ? IOS_CHUNK_SIZE : CHUNK_SIZE)));
  const maxProgressRetries = Math.max(maxAttempts * 8, 32, estimatedChunks * 2);
  const explicitChunkParallel = opts.chunkParallel !== undefined && opts.chunkParallel !== null
    ? Math.max(1, Number(opts.chunkParallel) || CHUNK_PARALLEL)
    : null;
  const emitter = createEmitter();
  // Lifetime signal of the uploader that created this row. Undefined for a raw
  // task (every existing test and the headless path), which keeps its behaviour.
  const lifetime = opts.signal || null;
  let controller = new AbortController();
  let running = null;
  let runFailures = 0;
  let runTries = 0;
  let pauseRequested = false;
  let degradedToSingleLane = false;
  let degradedToFetch = false;
  let completeAttempted = false;
  let speedSamples = [];
  let transferStartedAt = 0;
  let transferBaseBytes = 0;
  // Set once the owning uploader is retired: this row may never start again.
  let retired = false;
  let retiredError = null;

  const task = {
    id: nextId(),
    name: file.name,
    size: file.size,
    // Kept so the stored resume handle can be identified and dropped later: a
    // task outlives the File object in every code path that has no handle.
    lastModified: Number(file.lastModified) || 0,
    type: mimeOf(file),
    parentId,
    onConflict,
    state: 'queued',     // queued | hashing | uploading | finalizing | paused | done | error | canceled
    progress: 0,         // 0..1
    uploaded: 0,
    sessionId: resumeSessionId,
    resumed: Boolean(resumeSessionId),
    chunkSize: CHUNK_SIZE,
    hash: opts.hash || '', // cached SHA-256: a retry must not re-read the whole file
    // Bytes of the current hashing pass that the hasher really reported, or null
    // until it reports. Never folded into `uploaded`: hashing is not transfer.
    hashBytes: null,
    deduplicated: false, // true when the server already held these bytes
    error: null,
    node: null,
    attempts: 0,
    startedAt: 0,
    speed: 0,
    retrying: false,
    on: emitter.on,
  };

  function setState(state, extra) {
    task.state = state;
    emitter.emit('state', { task, state, ...(extra || {}) });
  }
  function setProgress(loaded, total, progressOpts) {
    // Never backwards: a chunk that restarts reports its own base again, and a
    // resumed session re-reports bytes the server already holds. The bar may
    // pause, it may not retreat.
    const next = Math.max(0, Number(loaded) || 0);
    task.uploaded = Math.max(task.uploaded, next);
    task.progress = total > 0 ? Math.min(1, task.uploaded / total) : 0;
    const now = Date.now();
    if (progressOpts && progressOpts.resetBaseline) {
      transferStartedAt = now;
      transferBaseBytes = task.uploaded;
      speedSamples = [{ at: now, bytes: task.uploaded }];
      task.speed = 0;
      emitter.emit('progress', { task, loaded, total, progress: task.progress, speed: task.speed });
      return;
    }
    speedSamples.push({ at: now, bytes: task.uploaded });
    while (speedSamples.length > 2 && now - speedSamples[0].at > 2500) {
      speedSamples.shift();
    }
    const oldest = speedSamples[0];
    const windowMs = oldest ? now - oldest.at : 0;
    const windowBytes = oldest ? task.uploaded - oldest.bytes : 0;
    const elapsed = now - (transferStartedAt || task.startedAt);
    const moved = Math.max(0, task.uploaded - transferBaseBytes);
    if (windowMs >= 200 && windowBytes > 0) {
      task.speed = windowBytes / (windowMs / 1000);
    } else {
      task.speed = elapsed > 400 && moved > 0 ? moved / (elapsed / 1000) : 0;
    }
    emitter.emit('progress', { task, loaded, total, progress: task.progress, speed: task.speed });
  }
  function isPaused() {
    return pauseRequested || task.state === 'paused';
  }

  /**
   * Stop an attempt whose owner was retired (or whose signal was aborted) from
   * reaching a terminal state. The API layer honours the signal, but a response
   * that was already on its way can still resolve; a late `done` would be
   * persisted into the next account's history and the old row would look
   * finished when the session is really still resumable.
   */
  function assertLive(signal) {
    if (isStopped()) throw retiredError || interruptedError();
    if (signal && signal.aborted) throw abortError();
  }
  function fail(error) {
    if (isStopped()) {
      // A retired row is never re-queued and its late terminal state is not a
      // verdict: mark it interrupted and let the uploader persist the snapshot
      // it took when it retired. A late response must not look like a failure
      // the user has to retry (retry of a retired row is refused anyway).
      task.error = interruptedError();
      if (task.state !== 'canceled') setState('canceled', { interrupted: true });
      return;
    }
    if (error && error.name === 'AbortError') {
      task.error = null;
      if (error.interrupted) {
        // The uploader was retired mid-attempt: this is not a pause, and the
        // late terminal state must not overwrite the interrupted snapshot.
        if (task.state !== 'canceled') setState('canceled', { interrupted: true });
        return;
      }
      if (isPaused()) {
        pauseRequested = true;
        if (task.state !== 'paused') setState('paused');
        return;
      }
      // Requeued (or already canceled) while this attempt was unwinding: the
      // queue owns the row now, so the abort must not stamp it canceled again
      // and drop the retry.
      if (task.state === 'queued' || task.state === 'canceled') return;
      setState('canceled');
      return;
    }
    task.error = error;
    setState('error', { message: error && error.message ? error.message : '上传失败' });
  }

  /** The scheduler that owns this row, when it was queued through one. */
  let owner = null;

  /**
   * May this row still be started?
   *
   * Three independent stops end a row's life: the uploader retired it
   * explicitly, the uploader's lifetime signal was aborted (sign-out), or the
   * scheduler that owns it was closed. A row held outside the active sets — a
   * failed/canceled row the UI still shows, a raw task a closed queue adopted —
   * can outlive all of them, so every entry point (start, resume, retry,
   * markQueued) asks this before it does anything. This guard is also why the
   * task does not subscribe to the lifetime signal any more: a listener there
   * would capture the task for the whole signed-in session (see the note at the
   * end of createUploadTask), and this check covers the same case without one.
   */
  function isStopped() {
    return retired
      || Boolean(lifetime && lifetime.aborted)
      || Boolean(owner && owner.closed === true);
  }

  /**
   * Hand the row back to the queue instead of starting a transfer directly.
   *
   * A task added to a scheduler must re-enter through that scheduler on retry
   * or 继续: otherwise a manual retry ignores the live concurrency limit and
   * can run beside the previous attempt. Returns false for a raw task (one
   * created and used without a scheduler), which then starts itself as before.
   */
  function requeueViaOwner() {
    if (owner && typeof owner.requeue === 'function') {
      return owner.requeue(task) === true;
    }
    return false;
  }

  /**
   * Put the row back in the waiting state without starting work. Small helper
   * for the scheduler: it marks a row queued (and emits `queued`) when a
   * retried/resumed task waits for a slot, or when 全部继续 revives a parked row.
   */
  task.markQueued = () => {
    if (isStopped()) {
      // A retired row may be re-emitted by an old caller, but it keeps its
      // terminal state: nothing may revive it after sign-out.
      emitter.emit('queued', { task, interrupted: true });
      return false;
    }
    const changed = task.state !== 'queued';
    if (changed) pauseRequested = false;
    if (changed) setState('queued');
    emitter.emit('queued', { task });
    return changed;
  };

  /** Called by the scheduler that adopts the row (see createUploadScheduler). */
  task.attachScheduler = (scheduler) => { owner = scheduler || null; };
  task.detachScheduler = () => { owner = null; };

  /** Hard stop: aborts the transfer and drops the resumable session server side. */
  task.cancel = () => {
    if (task.state === 'done' || task.state === 'canceled') return;
    pauseRequested = false;
    controller.abort();
    // A stopped row must not issue anything, not even a cleanup DELETE: the
    // uploader that is signing out already settled the snapshot, and the old
    // account's bearer is on its way out.
    if (task.sessionId && !isStopped()) {
      // Best effort: drop the temp chunks on the server.
      try {
        client.request('/uploads/sessions/' + encodeURIComponent(task.sessionId), { method: 'DELETE' }).catch(() => {});
      } catch { /* ignore */ }
    }
    // A canceled waiting/parked row must not pin whenIdle until someone
    // resumes the queue. Active attempts still own their slot until they exit.
    owner?.remove?.(task);
    if (task.state !== 'canceled') setState('canceled');
  };

  /**
   * Soft stop: aborts the transfer but keeps the session, so resume() continues
   * from the chunks the server already holds.
   */
  task.pause = () => {
    const state = task.state;
    if (isStopped()) return false;
    if (state === 'done' || state === 'canceled' || state === 'error' || state === 'paused') return false;
    pauseRequested = true;
    controller.abort();
    if (task.state !== 'paused') setState('paused');
    return true;
  };

  task.resume = () => {
    if (isStopped()) return Promise.resolve(task.node);
    if (task.state !== 'paused') return Promise.resolve(task.node);
    // Queued (not started) when a scheduler owns the row: it re-enters there
    // behind the live limit and behind the previous attempt's slot.
    if (requeueViaOwner()) return Promise.resolve(task.node);
    pauseRequested = false;
    return task.start();
  };

  task.retry = () => {
    if (isStopped()) return Promise.resolve(task.node);
    if (task.state !== 'error' && task.state !== 'canceled') return Promise.resolve(task.node);
    task.error = null;
    if (requeueViaOwner()) return Promise.resolve(task.node);
    return task.start();
  };

  async function runUpload(signal) {
    task.attempts += 1;
    runTries += 1;
    let settledBytesThisRun = 0;
    speedSamples = [];
    task.startedAt = Date.now();
    // A resumed session keeps the bytes it already delivered on screen: resetting
    // the bar to 0 and then jumping to 62% reads as a stall followed by a lie.
    if (!task.sessionId) {
      task.progress = 0;
      task.uploaded = 0;
    }
    task.speed = 0;
    if (!task.sessionId) task.deduplicated = false;
    const ios = isIOSOrIPadOS();
    task.retrying = false;
    setState('hashing');
    try {
      // Hash once per task, not once per attempt: a 2 GiB file costs a full read.
      // The signal makes hashing itself cancellable; an abort must propagate
      // instead of degrading to an unhashed upload.
      let hash = task.hash;
      if (!hash) {
        // Hashing is a stage with its own byte count, and it resets at the start
        // of every real hashing pass. It is reported only on `hash-progress`:
        // `progress` means network bytes, so a hashing tick there (0 network
        // bytes by definition) reads to every consumer as a stalled transfer.
        // Payload: { task, phase: 'hashing', hashBytes, hashTotal }.
        task.hashBytes = null;
        const onHashProgress = (loaded) => {
          const size = Math.max(0, Number(file.size) || 0);
          const next = Math.max(task.hashBytes || 0, Math.min(Math.max(0, Number(loaded) || 0), size));
          task.hashBytes = next;
          emitter.emit('hash-progress', { task, phase: 'hashing', hashBytes: next, hashTotal: size });
        };
        try {
          hash = await sha256(file, { signal, onProgress: onHashProgress });
        } catch (error) {
          if (error && error.name === 'AbortError') throw error;
          hash = '';
        }
        task.hash = hash;
      }
      if (signal.aborted) throw abortError();

      // A resume already has a session and a partially written blob target:
      // probing for a dedup hit here would create a *second* node and leak the
      // session, so the shortcut is skipped for it.
      const instant = task.sessionId
        ? null
        : await tryInstantUpload(task, file, { hash, parentId, workspaceId, onConflict, ...conditions, client, signal });
      if (instant) {
        assertLive(signal);
        task.node = instant.node;
        task.deduplicated = true;
        setProgress(task.size, task.size);
        task.progress = 1;
        setState('done');
        emitter.emit('done', { task, node: task.node });
        return task.node;
      }
      if (signal.aborted) throw abortError();

      transferStartedAt = Date.now();
      transferBaseBytes = task.uploaded;
      speedSamples = [{ at: transferStartedAt, bytes: task.uploaded }];
      setState('uploading');
      const effectiveSimpleLimit = ios ? IOS_SIMPLE_LIMIT : SIMPLE_LIMIT;
      if (file.size <= effectiveSimpleLimit) {
        const node = await (client.putRaw || putRaw)(
          '/uploads' + encodeQuery({ parentId, workspaceId: !parentId && workspaceId ? workspaceId : undefined, name: file.name, onConflict, ...conditions }),
          file,
          {
            contentType: task.type,
            headers: hash ? { 'X-Checksum-Sha256': hash } : undefined,
            signal,
            onProgress: setProgress,
            ...(ios || degradedToFetch ? { transport: 'fetch', freshConnection: degradedToFetch, responseTimeoutMs: fetchTimeoutFor(file.size), connectTimeoutMs: 12_000 } : {}),
          },
        );
        task.node = node && node.node ? node.node : node;
      } else {
        const parallel = explicitChunkParallel ?? (degradedToSingleLane || (owner && owner.activeCount > 1) ? 1 : CHUNK_PARALLEL);
        task.node = await resumableUpload(task, file, {
          parentId, workspaceId, hash, client, signal, onConflict, ...conditions, setState, setProgress,
          parallel,
          chunkSize: ios ? IOS_CHUNK_SIZE : CHUNK_SIZE,
          ios,
          useFetch: ios || degradedToFetch,
          freshConnection: degradedToFetch,
          wasCompleting: completeAttempted,
          onCompleting: () => { completeAttempted = true; },
          onChunkSettled: (bytes) => { settledBytesThisRun += bytes; },
        });
      }
      // The request resolved, but the row may have been retired meanwhile: a
      // late success is not a verdict any more.
      assertLive(signal);
      setProgress(task.size, task.size);
      task.progress = 1;
      setState('done');
      emitter.emit('done', { task, node: task.node });
      return task.node;
    } catch (error) {
      if (settledBytesThisRun > 0) runFailures = 0;
      runFailures += 1;
      // A dropped connection or stalled chunk is not a verdict. Network errors,
      // 408 timeouts and 5xx retry with backoff, and forward chunk progress
      // refreshes the consecutive-failure budget so a long file can survive
      // spaced Wi-Fi blips. Permanent failures (413, 409, CHECKSUM) go straight
      // to the row.
      if (isRetryable(error) && runFailures < maxAttempts && runTries < maxProgressRetries && !isPaused() && !isStopped()) {
        degradedToSingleLane = true;
        degradedToFetch = true;
        task.retrying = true;
        task.speed = 0;
        speedSamples = [];
        emitter.emit('progress', { task, loaded: task.uploaded, total: task.size, progress: task.progress, speed: 0 });
        const delay = settledBytesThisRun > 0 && !Array.isArray(opts.retryBackoff)
          ? 300
          : backoff[Math.min(runFailures - 1, backoff.length - 1)];
        await waitForRetry(delay, signal);
        task.retrying = false;
        // Stopped during the backoff (retired, signed out, or the owning
        // scheduler was closed): never issue the next request.
        if (isStopped()) throw retiredError || interruptedError();
        // Retry inside the same attempt: it reuses this run's exact signal (the
        // same controller and the same composition), so a fallback composition
        // is not built per retry and start()'s single dispose covers them all.
        if (!isPaused() && !signal.aborted) return runUpload(signal);
      }
      // The last network error predates the user's action. Never let it
      // replace paused/canceled (or a retry requeued while we unwound).
      const failure = signal.aborted && error?.name !== 'AbortError' ? abortError() : error;
      fail(failure);
      throw failure;
    }
  }

  /**
   * The signal for one attempt: the attempt controller combined with the
   * uploader's lifetime signal. Both must be able to stop hashing and every
   * request; the combination makes a retirement indistinguishable from an
   * abort for any in-flight promise, while the flags above say which it was.
   *
   * Returns { signal, dispose }. dispose() is a no-op when the composition is
   * native (AbortSignal.any holds no reference back to us); with the listener
   * fallback it removes every abort listener from both sources. start() calls it
   * in a finally block once the attempt has settled, so a completed, failed or
   * paused attempt leaves nothing subscribed to the account's lifetime signal.
   *
   * This is the *only* use of the lifetime signal: an in-flight attempt is
   * stopped by the signal itself, and a row that is not running is stopped by
   * isStopped() at its entry point. Nothing subscribes to the lifetime per task
   * across attempts: such a listener would capture the task, and with it the
   * File and the emitter, for as long as the account stays signed in — the
   * retention leak found on the finished-task path.
   */
  function createAttemptSignal() {
    return composeSignals(controller.signal, lifetime);
  }

  /** Stop this row for good because the uploader that owns it was retired. */
  task.retire = (reason) => {
    if (retired) return;
    retired = true;
    retiredError = interruptedError();
    const state = task.state;
    pauseRequested = false;
    controller.abort();
    // Settle the row now, synchronously, so nothing that looks at it can decide
    // to start it: a queued/parked row becomes an interrupted cancellation, and
    // a late response can no longer overwrite that with done/error.
    if (state !== 'done' && state !== 'canceled') {
      task.error = retiredError;
      setState('canceled', { interrupted: true });
    }
    // Only a resumable session is worth keeping: its chunks are on the server
    // and the account can continue it after signing in again. No DELETE here —
    // that would destroy the very progress a resume depends on — and no other
    // request either, since this uploader may no longer talk to the server.
  };

  // No per-task lifetime listener. A row created after the uploader was retired
  // (or after its lifetime signal fired) starts out already stopped: it records
  // the interrupted error so a late observer still sees why, but it subscribes
  // to nothing. A per-row abort listener would keep every task — and the File
  // it closes over — reachable from the uploader's signal until sign-out, which
  // is exactly the retention this file must not have.
  if (lifetime && lifetime.aborted) task.retire();

  /**
   * One attempt. A paused task keeps its task object (and its session id), so
   * resume() simply calls start() again; the AbortSignal is recreated because an
   * aborted signal can never be reused. The composition (and, with the listener
   * fallback, its subscriptions) is disposed in a finally block: every exit from
   * this run — done, error, canceled, paused, retired, or a retry that re-enters
   * runUpload with the same signal — releases it.
   */
  task.start = function start() {
    if (isStopped()) return Promise.resolve(task.node);
    if (running) return running;
    task.error = null;
    pauseRequested = false;
    runFailures = 0;
    runTries = 0;
    controller = new AbortController();
    const attempt = createAttemptSignal();
    running = runUpload(attempt.signal).finally(() => {
      running = null;
      attempt.dispose();
    });
    return running;
  };

  return task;
}

/** Chunked session flow with resume support (GET session -> skip received). */
async function resumableUpload(task, file, options) {
  const client = options.client;
  const request = client.request;
  // The chunk size is only authoritative once the session exists: a resumed
  // session may have been opened with a size this client did not choose. The
  // chunk count therefore has to be derived *after* the session is known —
  // deriving it here first (as this used to) silently mislabels every boundary
  // of a resumed upload whose chunkSize differs from CHUNK_SIZE.
  const requestedChunkSize = Math.min(Math.max(Number(options.chunkSize) || CHUNK_SIZE, 64 * 1024), 64 * 1024 * 1024);

  let session = null;
  if (task.sessionId) {
    try {
      const resumed = await request('/uploads/sessions/' + encodeURIComponent(task.sessionId), {
        signal: options.signal,
        timeoutMs: 15000,
      });
      if (resumed && resumed.upload) session = resumed.upload;
    } catch (error) {
      // A retired/aborted attempt must not fall back to opening a new session:
      // that would be a request after sign-out, under the wrong account.
      if (error && error.name === 'AbortError') throw error;
      if (isRetryable(error)) throw error;
      if (error && error.status === 404 && options.wasCompleting && options.hash) {
        const recovered = await tryInstantUpload(task, file, {
          hash: options.hash,
          parentId: options.parentId,
          workspaceId: options.workspaceId,
          onConflict: options.onConflict,
          expectedVersion: options.expectedVersion,
          expectedNodeId: options.expectedNodeId,
          client,
          signal: options.signal,
        });
        if (recovered && recovered.node) return recovered.node;
      }
      session = null;
    }
  }
  if (!session) {
    const created = await request('/uploads/sessions', {
      method: 'POST',
      signal: options.signal,
      timeoutMs: 15000,
      body: {
        name: file.name,
        size: file.size,
        sha256: options.hash || undefined,
        parentId: options.parentId || undefined,
        workspaceId: !options.parentId && options.workspaceId ? options.workspaceId : undefined,
        chunkSize: requestedChunkSize,
        onConflict: options.onConflict || undefined,
        expectedVersion: options.expectedVersion,
        expectedNodeId: options.expectedNodeId,
      },
    });
    session = created && created.upload ? created.upload : created;
  }
  task.sessionId = session.id;
  task.chunkSize = Number(session.chunkSize) || requestedChunkSize;

  const size = Math.max(1, Math.floor(task.chunkSize));
  const totalChunks = Number(session.totalChunks) > 0
    ? Number(session.totalChunks)
    : Math.max(1, Math.ceil(file.size / size));
  const received = new Set(Array.isArray(session.receivedChunks) ? session.receivedChunks : []);
  // Start the bar where the server actually is: on resume the already stored
  // chunks are bytes delivered, and reporting 0% first reads as a fresh upload.
  const chunkLength = (index) => {
    const start = index * size;
    return Math.min(file.size, start + size) - start;
  };
  let settled = 0;
  for (const index of received) settled += chunkLength(index);
  // Bytes of the chunks currently in flight, keyed by index: progress is the
  // settled total plus whatever the open requests have delivered so far.
  const inFlight = new Map();
  const report = () => {
    let partial = 0;
    for (const loaded of inFlight.values()) partial += loaded;
    options.setProgress(Math.min(settled + partial, file.size), file.size);
  };
  options.setProgress(Math.min(settled, file.size), file.size, { resetBaseline: true });

  const missing = [];
  for (let index = 0; index < totalChunks; index += 1) if (!received.has(index)) missing.push(index);

  // Two chunks in flight per session. One at a time leaves the pipe empty for a
  // full round trip after every 8 MiB — on a 40 ms link that is a visible ceiling
  // far below the line rate. More than two starts to compete with the other
  // files the scheduler is already running.
  let cursor = 0;
  let lastLaneActivityAt = Date.now();
  const laneAbort = new AbortController();
  const laneSignal = composeSignals(options.signal, laneAbort.signal);
  let outcomes;
  try {
    const worker = async () => {
      while (cursor < missing.length) {
        // A retirement, pause or fatal sibling error may land between two
        // chunks: never open the next request on a dead signal.
        if (laneSignal.signal.aborted) throw abortError();
        const index = missing[cursor];
        cursor += 1;
        const length = chunkLength(index);
        const start = index * size;
        let lastChunkLoaded = 0;
        inFlight.set(index, 0);
        try {
          await (client.putRaw || putRaw)(
            '/uploads/sessions/' + encodeURIComponent(session.id) + '/chunks/' + index,
            file.slice(start, start + length),
            {
              contentType: 'application/octet-stream',
              signal: laneSignal.signal,
              ...(options.useFetch
                ? { transport: 'fetch', freshConnection: Boolean(options.freshConnection), responseTimeoutMs: fetchTimeoutFor(length), connectTimeoutMs: 12_000 }
                : (options.ios ? { stallTimeoutMs: 8000, connectTimeoutMs: 10000, responseTimeoutMs: fetchTimeoutFor(length), freshConnection: true } : {})),
              onProgress: (loaded) => {
                if (loaded > lastChunkLoaded) {
                  lastChunkLoaded = loaded;
                  lastLaneActivityAt = Date.now();
                }
                inFlight.set(index, Math.min(loaded, length));
                report();
              },
            },
          );
        } catch (error) {
          inFlight.delete(index);
          // A permanent error (401/403/404/409/413) means the session cannot
          // succeed: abort the sibling lane immediately instead of uploading
          // remaining chunks into a dead session. If a lane timed out and no
          // lane has made progress recently, abort the wedged sibling too.
          if (!isRetryable(error)) laneAbort.abort();
          else if ((error?.code === 'UPLOAD_TIMEOUT' || error?.status === 408) && (Date.now() - lastLaneActivityAt >= 3000)) {
            laneAbort.abort();
          }
          throw error;
        }
        inFlight.delete(index);
        lastLaneActivityAt = Date.now();
        settled += length;
        if (typeof options.onChunkSettled === 'function') options.onChunkSettled(length);
        report();
      }
    };
    const lanes = Math.min(Math.max(1, Number(options.parallel) || CHUNK_PARALLEL), missing.length);
    // allSettled, not all: when the user pauses, one lane rejects with AbortError
    // while its sibling is mid-chunk. Waiting for the sibling to unwind keeps the
    // accounting honest — a chunk that finished during the abort is counted as
    // stored, so resume does not re-send bytes the server already holds.
    outcomes = await Promise.allSettled(Array.from({ length: lanes }, () => worker()));
  } finally {
    laneSignal.dispose();
  }
  const failure = outcomes.find((outcome) => outcome.status === 'rejected' && outcome.reason?.name !== 'AbortError')
    || outcomes.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  // A retirement/pause that landed after the last chunk must not be turned into
  // a complete POST: nothing may be issued on an aborted attempt, even when the
  // API layer would ignore the signal.
  if (options.signal && options.signal.aborted) throw abortError();

  options.setState('finalizing');
  if (typeof options.onCompleting === 'function') options.onCompleting();
  const completeTimeoutMs = Math.max(60_000, Math.min(300_000, Math.ceil((Number(file.size) || 0) / (1024 * 1024)) * 2000));
  const completed = await request('/uploads/sessions/' + encodeURIComponent(session.id) + '/complete', {
    method: 'POST',
    signal: options.signal,
    timeoutMs: completeTimeoutMs,
    body: { onConflict: options.onConflict || undefined, expectedVersion: options.expectedVersion, expectedNodeId: options.expectedNodeId },
  });
  return completed && completed.node ? completed.node : completed;
}

const TERMINAL_STATES = new Set(['done', 'error', 'canceled']);

/** done | error | canceled: a row the scheduler must never start again. */
function isTerminalState(state) {
  return TERMINAL_STATES.has(String(state || ''));
}

/** Put a row back in the waiting state without starting it. */
function markQueued(task) {
  if (!task) return;
  if (typeof task.markQueued === 'function') task.markQueued();
  else task.state = 'queued';
}

/**
 * The upload scheduler: keeps at most limit transfers in flight and refills a
 * slot as soon as one settles, so dropping 200 files starts 3 of them.
 *
 * `limit` is live. setLimit() changes the slot count of the one shared
 * scheduler, which is what lets a folder plan already running pick up the new
 * number instead of being frozen at the value it started with: the plan keeps
 * more files queued than any slot count it may be granted, and the pump below
 * decides how many of them actually run.
 *
 * pause() soft-stops every running task (their sessions stay valid) and parks
 * them; resume() marks the parked rows queued again and puts them back at the
 * front of the queue. A failing task only frees its own slot — the rest of the
 * queue keeps going.
 *
 * retry()/resume() on a task owned by the queue must re-enter through
 * requeue(), not start the transfer on its own: that is what keeps a manual
 * retry behind the same live limit and behind the previous attempt's slot.
 */
export function createUploadScheduler(options) {
  const opts = options || {};
  let limit = Math.max(1, Math.floor(Number(opts.limit) || UPLOAD_CONCURRENCY));
  const startTask = typeof opts.start === 'function' ? opts.start : (task) => task.start();
  const pending = [];
  const active = new Set();
  const parked = [];
  // Every task this scheduler has adopted. Ownership survives settling: a row
  // that failed or was canceled is still this queue's row, so its manual retry
  // must come back through the queue instead of starting beside the live limit.
  // A WeakSet, not a Set: a settled task object (and the File it closes over)
  // must be collectable once the UI drops the row instead of being retained here
  // for the lifetime of the scheduler.
  const owned = new WeakSet();
  // Requeued while the previous attempt still held a slot: re-enter pending
  // when that attempt releases it, never before (that would exceed the limit).
  const waitingRelease = new Set();
  let paused = false;
  let idleWaiters = [];
  // Set by close(): nothing may be adopted or started again, and every waiter
  // that is still waiting for a slot is released as interrupted. Retiring an
  // uploader flips this synchronously, so a sign-out cannot be raced by a
  // folder walk or a click that queued something a microtask earlier.
  let closed = false;

  const isIdle = () => active.size === 0 && pending.length === 0 && parked.length === 0;

  /** Tell a raw task which scheduler owns it; the scheduler is reusable. */
  function adopt(task) {
    if (!task) return;
    // WeakSet keys must be objects: a primitive task is not something this
    // scheduler can own (the test mocks are plain objects and keep working).
    if (typeof task !== 'object' && typeof task !== 'function') return;
    owned.add(task);
    if (typeof task.attachScheduler === 'function') task.attachScheduler(api);
  }

  function settleIdle() {
    if (!idleWaiters.length) return;
    // A closed scheduler is idle for good: a folder plan waiting for a slot
    // must not hang after the uploader it queued into was retired.
    if (!closed && !isIdle()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Stop one adopted row for good; a stub without retire() is marked canceled. */
  function retireTask(task) {
    if (!task) return;
    if (typeof task.retire === 'function') {
      try { task.retire(); } catch { /* a broken row must not block retirement */ }
      return;
    }
    if (typeof task === 'object' && !isTerminalState(task.state)) task.state = 'canceled';
  }

  function pump() {
    if (closed) {
      // A closed scheduler never starts anything, but it must not look busy:
      // release every waiter so a folder plan cannot hang on a dead uploader.
      pending.length = 0;
      parked.length = 0;
      waitingRelease.clear();
      settleIdle();
      return;
    }
    while (!paused && active.size < limit && pending.length) {
      const task = pending.shift();
      // A row canceled (or finished/failed) while it was waiting must be
      // dropped here, not started: with one slot the queue may sit for seconds
      // while the user cancels the next file.
      if (!task || isTerminalState(task.state)) continue;
      // A waiting row the user paused is not runnable. Park it and keep going:
      // a paused row must not block the runnable rows behind it, or one paused
      // file would freeze every transfer still waiting for a free slot. 全部继续
      // puts it back in front of the queue.
      if (task.state === 'paused') {
        parked.push(task);
        continue;
      }
      active.add(task);
      let job;
      try { job = Promise.resolve(startTask(task)); } catch (error) { job = Promise.reject(error); }
      job.then(() => {}, () => {}).finally(() => {
        active.delete(task);
        if (task) {
          if (waitingRelease.has(task)) {
            waitingRelease.delete(task);
            // The old attempt has released its slot: only now may the
            // retried/resumed row re-enter, and only if it is still runnable.
            if (closed) { /* a closed scheduler re-admits nothing */ }
            else if (task.state === 'paused') parked.push(task);
            else if (!isTerminalState(task.state) && !pending.includes(task)) pending.push(task);
          } else if (task.state === 'paused' && !closed) {
            // A parked task is unfinished, not settled: resume() restarts it.
            parked.push(task);
          }
        }
        pump();
        settleIdle();
      });
    }
    settleIdle();
  }

  const api = {
    get limit() { return limit; },
    /**
     * Change the number of transfers allowed at once.
     *
     * Raising it pumps immediately, so a queued file starts on the next tick;
     * lowering it does not abort anything — the active transfers run out and
     * the pump simply stops refilling until it is back below the new limit.
     * Returns the limit that is in force (clamped to at least one).
     */
    setLimit(value) {
      const next = Math.max(1, Math.floor(Number(value) || limit));
      if (next !== limit) limit = next;
      if (!closed) pump();
      return limit;
    },
    get paused() { return paused; },
    get closed() { return closed; },
    get activeCount() { return active.size; },
    get pendingCount() { return pending.length; },

    /** Queue one task; it starts immediately when a slot is free. */
    add(task) {
      if (!task) return;
      if (closed) {
        // The owner is gone: adopt nothing and start nothing. The task itself
        // carries the lifetime signal when it came from this uploader, so it is
        // already settling as interrupted; a foreign row is left untouched.
        retireTask(task);
        return;
      }
      adopt(task);
      pending.push(task);
      pump();
    },
    addAll(tasks) {
      for (const task of tasks || []) {
        if (!task) continue;
        if (closed) { retireTask(task); continue; }
        adopt(task);
        pending.push(task);
      }
      if (!closed) pump();
    },

    /** 全部暂停: abort what is running, keep everything else queued. */
    pause() {
      if (paused || closed) return;
      paused = true;
      for (const task of Array.from(active)) {
        if (task && typeof task.pause === 'function') task.pause();
      }
      // A row the user paused while it was still waiting is unfinished too, so
      // it belongs with the parked ones and comes back on 全部继续.
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const task = pending[index];
        if (task && task.state === 'paused') { pending.splice(index, 1); parked.push(task); }
      }
    },

    /** 全部继续: re-queue the parked tasks in front of the untouched ones. */
    resume() {
      if (closed) return;
      if (!paused && !parked.length) return;
      paused = false;
      // Parked rows come back in front of the untouched queue. A row whose
      // attempt is still active, however, must go through requeue(): that is
      // the path that defers its re-entry until the old attempt releases its
      // slot. Pushing it straight into pending here would either overrun the
      // limit or — with one slot — leave it stranded, because the retiring
      // attempt would never see it as waiting to re-enter.
      const revived = parked.splice(0);
      const front = [];
      for (const task of revived) {
        // A row canceled (or finished/failed) while parked must never be
        // resurrected by 全部继续: markQueued() would wipe its terminal state.
        if (!task || isTerminalState(task.state)) continue;
        if (active.has(task)) {
          api.requeue(task);
          continue;
        }
        if (pending.includes(task)) continue;
        markQueued(task);
        front.push(task);
      }
      pending.unshift(...front);
      // 全部暂停 paused these rows in place, where they still occupy a slot
      // until the aborted request unwinds: they never reached parked, so the
      // parked list above cannot bring them back. Re-enter each through
      // requeue(), which marks it queued now and defers its re-entry to
      // waitingRelease until the old attempt releases its slot — so the freed
      // slot and the live limit still govern. Without this a task paused
      // mid-request and resumed synchronously stays paused forever, because no
      // other path ever moves it back to the queue.
      for (const task of Array.from(active)) {
        if (!task || task.state !== 'paused') continue;
        api.requeue(task);
      }
      pump();
    },

    /** The tasks currently transferring (a snapshot, safe to iterate). */
    activeTasks() { return Array.from(active); },

    /**
     * Drop one canceled row from this scheduler's waiting bookkeeping.
     *
     * A per-batch abort cancels the rows it owns while some of them are still
     * pending, parked (全部暂停) or waiting for an old attempt to release its
     * slot. Those entries are terminal now, but leaving them in the arrays
     * would keep whenIdle() pinned on work that can never run and would let a
     * later pump resurrect a canceled row. The active set is deliberately
     * untouched: a running attempt still owns its slot until it unwinds, and
     * its settle handler removes it and refills.
     *
     * No pump here: cancelBatch() calls this from an abort dispatch where the
     * rest of the same batch may not have been canceled yet, so starting a
     * freed slot now could run a file the user just canceled. The attempt that
     * unwinds (or the next settle) refills as usual.
     */
    remove(task) {
      if (!task) return;
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        if (pending[index] === task) pending.splice(index, 1);
      }
      for (let index = parked.length - 1; index >= 0; index -= 1) {
        if (parked[index] === task) parked.splice(index, 1);
      }
      waitingRelease.delete(task);
      settleIdle();
    },

    /** Is this row owned by this scheduler? Ownership outlives a settled attempt. */
    owns(task) {
      return owned.has(task);
    },

    /** True while the user is waiting for 全部继续 on this row. */
    isParked(task) {
      return parked.includes(task);
    },

    /**
     * Manual retry/resume of a row this scheduler already knows.
     *
     * The transfer must not start here: it goes queued and back into pending,
     * so it waits for the live limit and, when the previous attempt is still
     * unwinding, for that attempt to release its slot. Parked and duplicate
     * entries of the same task are dropped first, so one row never runs twice.
     * Canceling a row while it waits works as usual: the pump drops a
     * terminal row instead of starting it.
     * Returns false when the row is unknown (the raw task then starts itself).
     */
    requeue(task) {
      if (!task || !this.owns(task)) return false;
      // A closed scheduler has no runtime left: a manual 重试/继续 must not
      // resurrect the row (the owning task's own guard also refuses).
      if (closed) return true;
      for (let index = parked.length - 1; index >= 0; index -= 1) if (parked[index] === task) parked.splice(index, 1);
      for (let index = pending.length - 1; index >= 0; index -= 1) if (pending[index] === task) pending.splice(index, 1);
      markQueued(task);
      if (active.has(task)) {
        // The old attempt still occupies a slot: mark it queued now, re-enter
        // pending only when that attempt settles — never above the limit.
        waitingRelease.add(task);
        pump();
        return true;
      }
      waitingRelease.delete(task);
      pending.push(task);
      pump();
      return true;
    },

    /** Queue a task's retry/resume through this scheduler (alias of requeue). */
    retry(task) { return this.requeue(task); },

    /**
     * Stop this scheduler for good (an uploader is being retired).
     *
     * Synchronous, and the only place that changes anything for pending rows:
     * it drops the waiting/parked/waiting-release sets before retiring each
     * row, so a pump triggered by a settling attempt cannot start one of them
     * in between. Active attempts are retired too (their lifetime signal also
     * aborts), and every idle waiter is released. Idempotent.
     */
    close() {
      if (closed) return;
      closed = true;
      const waiting = pending.splice(0);
      const parkedRows = parked.splice(0);
      const releasing = Array.from(waitingRelease);
      waitingRelease.clear();
      const rows = new Set([...waiting, ...parkedRows, ...releasing, ...active]);
      rows.delete(null);
      rows.delete(undefined);
      for (const task of rows) retireTask(task);
      paused = false;
      settleIdle();
    },

    /** Resolves once nothing is running and nothing is waiting. */
    whenIdle() {
      if (closed || isIdle()) return Promise.resolve();
      return new Promise((resolve) => { idleWaiters.push(resolve); });
    },
  };
  return api;
}
