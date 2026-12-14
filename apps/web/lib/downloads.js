/*
 * downloads.js — the page's download center.
 *
 * Firefox puts every download in one panel for a reason: a single click on a
 * 2 GiB file gives no feedback for minutes, and the browser's own shelf is not
 * part of this page. This module keeps the same model:
 *
 *   - one compact entry in the global topbar, always reachable while the page
 *     is open, with a count and a progress hairline;
 *   - one panel listing every task: single files, batches and ZIP archives;
 *   - a task that reports exactly what it knows: packaging (real server-side
 *     entry/byte progress when reported, otherwise indeterminate), transferring
 *     (real response bytes, percent only with a trusted length), handed to the
 *     browser, canceled or failed with a readable reason.
 *
 * The transport stays in api.js. A task only describes "prepare (optional) →
 * fetch → save", so the ZIP flow can refuse to delete its carrier until the
 * save really happened, and a retry can reuse a carrier that already exists.
 *
 * A ZIP carrier is either a real node (an older server) or, on a current one, a
 * row in the archive-download registry that carries its own expiry. Only the
 * temporary kind is fetched through its own route, and only it can be dropped:
 * when the registry no longer has it, the next retry packages it again.
 *
 * Rendering is deliberately plain: the panel is built once, rows are keyed by
 * task id and updated in place. Progress repaints are throttled, because a
 * fast LAN can deliver hundreds of chunks per second.
 */

import { h, raw } from './dom.js';
import { mountGlass, unmountGlass } from '../ui/liquid-glass.js';
import { icon, bytes } from './format.js';
import { fetchBlob, saveBlob, contentUrl, archiveDownloadUrl, saveDownloadStream, request, isIOSOrIPadOS } from './api.js';
import { registerPopup } from './focus.js';
import { formatSpeed } from './upload.js';

/* The streamed-to-disk save lives with the transport (api.js) so both download
   paths share one set of status and length rules; it is re-exported here because
   this module is the download surface a page imports from. */
export { saveDownloadStream };

/**
 * The most one private download may ever hold in memory.
 *
 * A page cannot promise a 2 GiB Blob: the tab would be killed before the save
 * dialog appeared. The signed-in center therefore buffers nothing above this,
 * and even a "small" target is fetched through fetchBlob's own maxBytes so a
 * lying Content-Length or a chunked body is stopped at the same line.
 */
export const PRIVATE_BLOB_LIMIT = 64 * 1024 * 1024;

/** The same-origin route a browser hand-off opens; the ticket is its only arg. */
const DOWNLOAD_TICKET_PATH = '/api/v1/download-ticket';

let counter = 0;

function abortError() {
  const error = new Error('已取消下载。');
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

function isAbort(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORTED');
}

function messageOf(error) {
  const text = error && error.message ? String(error.message).trim() : '';
  return text || '下载失败，请重试。';
}

/** A concurrency limit: a positive whole number, or null for "no queue". */
function normalizeLimit(value) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.floor(number);
}

/** A serial hand-off interval in ms; anything unusable disables the throttle. */
function normalizeInterval(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/** A carrier built by the archive-download registry instead of a real node. */
function isTemporaryCarrier(carrier) {
  return Boolean(carrier) && carrier.temporary === true;
}

/**
 * True once a temporary carrier's own expiry has passed.
 *
 * `expiresAt` is the registry's ISO timestamp. A missing or unreadable one is
 * no proof of expiry — the fetch then answers ARCHIVE_DOWNLOAD_UNAVAILABLE,
 * which is handled one step later — so only a parsed, past date qualifies.
 */
function carrierExpired(carrier, now) {
  const expires = carrier && carrier.expiresAt;
  if (!expires) return false;
  const at = Date.parse(String(expires));
  return Number.isFinite(at) && at <= now;
}

/**
 * Schedule one delayed step of the save throttle.
 *
 * It resolves even if the clock behind it never moves (a test may swap `now` for
 * a fake and leave the real timers running): a serial hand-off must not hang.
 */
function sleep(ms, setTimeoutFn) {
  const timer = setTimeoutFn || ((fn, delay) => setTimeout(fn, delay));
  return new Promise((resolve) => timer(resolve, ms));
}

/** Remove every child: the fake DOM used by node --test has no replaceChildren. */
function clearNode(el) {
  while (el.childNodes.length) el.removeChild(el.childNodes[0]);
}

/**
 * Hand one ticket to the browser's own download machinery.
 *
 * A same-origin `<a download>` click sends the session and the same-origin
 * cookies the ticket route expects, carries no bearer header this page would
 * have to keep, and opens no URL the server supplied. The href is built here
 * from a fixed path and an encoded ticket, so nothing else can steer it.
 */
function openNativeHandoff(ticket, filename, options) {
  const link = document.createElement('a');
  const query = '?t=' + encodeURIComponent(String(ticket))
    + (options && options.forceOctet === true ? '&octet=1' : '');
  link.href = DOWNLOAD_TICKET_PATH + query;
  link.rel = 'noreferrer';
  link.download = String(filename || 'download');
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** A target the page must stop buffering: the browser can still save it. */
function tooLarge() {
  const error = new Error('文件超过在线下载上限，请使用浏览器自带的“另存为”直接下载。');
  error.name = 'DownloadTooLargeError';
  error.code = 'DOWNLOAD_TOO_LARGE';
  return error;
}

/**
 * Whether a node's own size says it cannot fit PRIVATE_BLOB_LIMIT.
 *
 * Only a real, non-negative number counts. A missing or unusable `size` is
 * "unknown", never "small": the unknown path is safe for either, the small path
 * is only honest with a number to compare.
 */
function knownOversize(size) {
  return typeof size === 'number' && Number.isFinite(size) && size > PRIVATE_BLOB_LIMIT;
}

/** True when the node's own size is a number the page can trust and compare. */
function knownSize(size) {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0;
}

/** Show or hide an element without relying on toggleAttribute. */
function setHidden(el, hidden) {
  if (hidden) el.setAttribute('hidden', 'hidden');
  else el.removeAttribute('hidden');
}

/** The state word a task leads with. */
const DOWNLOAD_STATE_LABEL = Object.freeze({
  queued: '排队中',
  packaging: '正在打包',
  waiting: '准备保存',
  starting: '准备下载',
  transferring: '正在传输',
  saving: '正在交给浏览器保存',
  done: '已交给浏览器保存',
  failed: '下载失败',
  canceled: '已取消',
});

/** Marks a malformed field in a packaging event (a value the server may not send). */
const INVALID = Symbol('invalid');

/**
 * One numeric field of a packaging event.
 *
 * Missing/null is "unknown"; anything that is not a finite, non-negative number
 * (entry counts must also be whole) invalidates the whole event. Numbers are
 * not coerced from strings: an event the page cannot trust is not shown.
 */
function eventCount(value, integer) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return INVALID;
  if (integer && !Number.isInteger(value)) return INVALID;
  return value;
}

/**
 * The trusted part of a packaging progress event, or null.
 *
 * `{ entriesCompleted, entriesTotal, bytesCompleted, bytesTotal }`: entry counts
 * are whole numbers, byte counts are finite non-negative numbers, and at least
 * one of them has to be present. A completed value above its total is not
 * rejected (a server may count differently) but the ratio is clamped by the
 * caller, exactly like transfer bytes.
 */
function normalizePackagingProgress(event) {
  if (!event || typeof event !== 'object') return null;
  const entriesCompleted = eventCount(event.entriesCompleted, true);
  const entriesTotal = eventCount(event.entriesTotal, true);
  const bytesCompleted = eventCount(event.bytesCompleted, false);
  const bytesTotal = eventCount(event.bytesTotal, false);
  if ([entriesCompleted, entriesTotal, bytesCompleted, bytesTotal].includes(INVALID)) return null;
  if (entriesCompleted === null && entriesTotal === null && bytesCompleted === null && bytesTotal === null) return null;
  return { entriesCompleted, entriesTotal, bytesCompleted, bytesTotal };
}

/**
 * The frozen snapshot kept on the task: the validated event without the fields
 * the server left out, so `task.packagingProgress` reads like the event itself
 * and a later mutation of the caller's object cannot rewrite painted numbers.
 */
function packagingSnapshot(validated) {
  const snapshot = {};
  for (const key of ['entriesCompleted', 'entriesTotal', 'bytesCompleted', 'bytesTotal']) {
    if (validated[key] !== null) snapshot[key] = validated[key];
  }
  return Object.freeze(snapshot);
}

/**
 * What packaging can honestly say, plus the ratio it implies.
 *
 * The ratio comes from content bytes when the server gave a nonzero byte total,
 * and from processed entries otherwise (an archive with no byte total yet, or a
 * zero-byte one). With neither, `percent` is null and the caller falls back to
 * the indeterminate bar: a packer that never reports stays as unknown as before.
 */
function packagingStatus(progress) {
  const event = normalizePackagingProgress(progress);
  if (!event) return null;
  const { entriesCompleted, entriesTotal, bytesCompleted, bytesTotal } = event;
  const parts = [];
  let percent = null;
  const entriesKnown = entriesTotal !== null && entriesTotal > 0;
  // A server that counts one more entry than it announced must not print
  // "21/20", and the ratio is clamped exactly like transfer bytes.
  const entriesDone = entriesKnown && entriesCompleted !== null
    ? Math.min(entriesCompleted, entriesTotal)
    : entriesCompleted;

  if (bytesTotal !== null && bytesTotal > 0 && bytesCompleted !== null) {
    percent = Math.min(1, bytesCompleted / bytesTotal);
  } else if (entriesKnown && entriesCompleted !== null) {
    percent = Math.min(1, entriesCompleted / entriesTotal);
  }
  if (percent !== null) parts.push(Math.round(percent * 100) + '%');

  // Content bytes as the server counted them: X / Y, or just Y when it has not
  // reported a completed figure yet. "已处理 X" never pretends to be a total.
  if (bytesTotal !== null) {
    parts.push(bytesCompleted !== null
      ? bytes(bytesCompleted) + ' / ' + bytes(bytesTotal)
      : '内容共 ' + bytes(bytesTotal));
  } else if (bytesCompleted !== null && bytesCompleted > 0) {
    parts.push('已处理 ' + bytes(bytesCompleted));
  }

  if (entriesKnown) {
    parts.push(entriesDone === null
      ? '共 ' + entriesTotal + ' 项'
      : '已处理 ' + entriesDone + '/' + entriesTotal + ' 项');
  } else if (entriesCompleted !== null && entriesCompleted > 0) {
    parts.push('已处理 ' + entriesCompleted + ' 项');
  }

  if (!parts.length) return null;
  return { detail: '打包中 · ' + parts.join(' · '), percent };
}

/**
 * The one honest sentence about a task, plus the bar ratio it implies.
 *
 * `percent` is null whenever the task did not give a trustworthy total: packaging
 * without a progress event, a chunked/compressed response, or an unknown-length
 * stream. The UI then shows an indeterminate bar and the bytes received, never a
 * guessed 0% that would sit at "almost done" for a whole minute.
 *
 * Returns { label, detail, percent }.
 */
export function downloadStatus(task) {
  const t = task || {};
  const state = String(t.state || 'starting');
  const label = DOWNLOAD_STATE_LABEL[state] || '准备下载';
  const received = Math.max(0, Number(t.received) || 0);
  const total = Number.isFinite(t.total) && t.total >= 0 ? Number(t.total) : null;
  const speed = Number(t.speed) > 0 ? formatSpeed(t.speed) : '';

  if (state === 'queued') {
    // A queued task has not sent a request yet: nothing has moved, and a queued
    // archive has not started packaging either. Never a guessed percentage.
    return { label, detail: '等待其他下载完成 · 可以取消', percent: null };
  }
  if (state === 'packaging') {
    const pack = packagingStatus(t.packagingProgress);
    if (pack) return { label, detail: pack.detail, percent: pack.percent };
    return { label, detail: '打包中 · 总量未知 · 打包完成后开始下载', percent: null };
  }
  if (state === 'waiting') {
    // Nothing moved yet: the caller's own sentence (a server-side pack, a disk
    // picker) is the only honest detail. Never a guessed percentage.
    return { label, detail: t.waitingDetail || '正在准备下载…', percent: null };
  }
  if (state === 'starting') return { label, detail: '正在连接…', percent: null };
  if (state === 'transferring') {
    if (total === 0) {
      // An empty file has a trusted total of zero and is complete on arrival.
      return { label, detail: bytes(0), percent: 1 };
    }
    if (total !== null) {
      const ratio = Math.min(1, received / total);
      const parts = [Math.round(ratio * 100) + '%', bytes(received) + ' / ' + bytes(total)];
      if (speed) parts.push(speed);
      return { label, detail: parts.join(' · '), percent: ratio };
    }
    return { label, detail: ['已收 ' + bytes(received), speed].filter(Boolean).join(' · '), percent: null };
  }
  if (state === 'saving') {
    // Every byte has arrived; the page is handing the blob to the browser's own
    // download machinery. `total: 0` means an empty file, which is still 100%.
    const percent = total === null ? null : 1;
    return { label, detail: total !== null ? bytes(total) : '已收 ' + bytes(received), percent };
  }
  if (state === 'done') {
    // The browser owns the bytes now. It reports no numbers back to this page,
    // so the row says where to look and never invents a percentage: no synthetic
    // total, no "已保存到磁盘" — that claim belongs to a real disk save.
    if (t.nativeHandoff) {
      return { label: '已交给浏览器', detail: '在浏览器下载列表查看进度', percent: null };
    }
    // A streamed save already wrote the file: "交给浏览器保存" would be a lie.
    return {
      label: t.savedToDisk ? '已保存到磁盘' : label,
      detail: bytes(received) || '已完成',
      percent: 1,
    };
  }
  if (state === 'failed') {
    return { label, detail: t.message || '下载失败，可以重试。', percent: total ? Math.min(1, received / total) : null };
  }
  if (state === 'canceled') {
    return { label, detail: received > 0 ? '已收 ' + bytes(received) + ' · 可以重试' : '可以重试', percent: null };
  }
  return { label, detail: '', percent: null };
}

/**
 * One download center. `options` exists for tests: transport and the final save
 * are injectable, and the DOM is only built when entry()/open() ask for it.
 *
 * `options.panelId` names the panel element. The drive keeps the default id, so
 * every existing entry point is unchanged; a second center on the same document
 * (the anonymous share page) passes its own id so two panels never share one.
 *
 * `options.limit` caps how many tasks actually move bytes at once. A center
 * without one (the public share center, which must keep a save picker inside the
 * click's user activation) stays unlimited and starts every task synchronously.
 * Over the limit a task waits in the FIFO in state 'queued', where it holds no
 * controller, sends no request and can still be canceled. `setLimit(n)` drains
 * the queue immediately when raised; lowering it never aborts a live transfer,
 * the excess simply keeps running and the queue waits for a free slot.
 *
 * `options.saveIntervalMs` spaces Blob hand-offs to the browser: two saveBlob
 * calls are at least that far apart. Only the delivery is serialized — network
 * concurrency still follows `limit` — and a cancel that lands during the wait
 * resolves the task canceled without ever saving.
 *
 * `options.privateLargeDownloads` is the signed-in behavior switch, off for every
 * other caller (the anonymous share page and every test build their own rules).
 * When it is on, no attempt may buffer more than PRIVATE_BLOB_LIMIT:
 *
 *   - a file known to fit still goes through fetchBlob, with that cap enforced
 *     both on Content-Length and on the counted bytes;
 *   - a caller that already opened a disk picker for a known-large file passes
 *     `spec.pickFile()`, and its bytes are streamed straight to that handle;
 *   - everything else large or unknown (a batch, a ZIP, a browser without the
 *     picker) is handed to the browser through a one-shot same-origin ticket, so
 *     the page never sees the bytes at all.
 */
export function createDownloadCenter(options) {
  const opts = options || {};
  const panelId = String(opts.panelId || 'downloads-panel');
  const privateLargeDownloads = opts.privateLargeDownloads === true;
  const preferNativeDownloads = opts.preferNativeDownloads === true;
  let limit = normalizeLimit(opts.limit);
  const saveIntervalMs = normalizeInterval(opts.saveIntervalMs);
  const deps = {
    fetchBlob: opts.fetchBlob || fetchBlob,
    saveBlob: opts.saveBlob || saveBlob,
    saveDownloadStream: opts.saveDownloadStream || saveDownloadStream,
    contentUrl: opts.contentUrl || contentUrl,
    archiveDownloadUrl: opts.archiveDownloadUrl || archiveDownloadUrl,
    request: opts.request || request,
    openHandoff: opts.openHandoff || openNativeHandoff,
    now: opts.now || (() => Date.now()),
    setTimeout: opts.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: opts.clearTimeout || ((handle) => clearTimeout(handle)),
    makeAbortController: opts.makeAbortController || (() => new AbortController()),
  };

  /**
   * The 传输设置 opener, when this center was given one.
   *
   * Only the private center gets this verb (through configureDownloadSettings()).
   * The anonymous share page builds its own center without it, so a public
   * visitor is never offered a setting that would only apply to this browser.
   * The gear is therefore conditional: no function, no control at all.
   */
  let onOpenSettings = typeof opts.onOpenSettings === 'function' ? opts.onOpenSettings : null;
  /** The header this center's gear belongs in, once the panel exists. */
  let headEl = null;

  const tasks = [];
  const rows = new Map();
  /** FIFO of Blob hand-offs waiting for the save interval (oldest first). */
  const saveQueue = [];
  let saveDraining = false;
  let panel = null;
  let listEl = null;
  let summaryEl = null;
  let clearBtn = null;
  /** The optional 传输设置 control, kept so the verb can be installed later. */
  let settingsBtn = null;
  let entryState = null;
  let panelOpen = false;
  let setDirty = true;
  let paintTimer = 0;
  let lastPaintAt = 0;
  let escapeBound = false;
  let destroyed = false;
  /** Highest serial number handed out: gives every queued task a FIFO place. */
  let nextSeq = 0;
  /** Highest serial number that owns a running slot. */
  let runningSeq = 0;
  /** True while a pump loop decides which tasks start (see pump()). */
  let pumping = false;
  /** Serial number of the last Blob hand-off, and when it started (ms). */
  let lastSaveAt = 0;
  /** Release for focus.js while the panel is open; null while it is closed. */
  let releasePopup = null;

  /* ── task lifecycle ───────────────────────────────────────────── */

  function start(spec) {
    const seq = ++nextSeq;
    const task = {
      id: 'dl-' + deps.now().toString(36) + '-' + (++counter),
      name: String(spec.name || '下载'),
      kind: spec.kind === 'archive' ? 'archive' : 'file',
      // A caller-supplied transfer may have to prepare something before it can
      // move bytes; say so instead of "connecting" to a URL that is not fetched.
      // Painted 'starting', then immediately the queue decides: 'queued' (waiting
      // for a slot, no request yet) or this first state with a slot in hand.
      state: spec.prepare ? 'packaging' : (typeof spec.transfer === 'function' ? 'waiting' : 'starting'),
      phase: spec.prepare ? 'packaging' : 'transfer',
      received: 0,
      total: null,
      speed: 0,
      error: null,
      message: '',
      carrier: null,
      /** Last validated packaging event ({entriesCompleted, ...}) or null. */
      packagingProgress: null,
      /** The sentence a caller-owned transfer shows before its first byte. */
      waitingDetail: typeof spec.waitingDetail === 'string' ? spec.waitingDetail : '',
      /** True once an attempt saved its bytes itself (not through the browser). */
      savedToDisk: false,
      /** True once this attempt handed the target to the browser by ticket. */
      nativeHandoff: false,
      settled: false,
      /** Set once reset()/destroy() forgot this task: it can never retry. */
      dropped: false,
      /** True once this attempt owns a concurrency slot. */
      running: false,
      /** FIFO position, never reused: a retry goes to the back of the queue. */
      seq: 0,
      spec,
      controller: null,
      promise: null,
      cancel() {
        // A queued task has not started: settle it now, with no request and no
        // controller, exactly like a cancel of a live attempt.
        if (task.settled) return false;
        if (!task.running) {
          settle(task);
          return true;
        }
        // A packaging request has no bytes to stop, but aborting its signal is
        // still what tells the artifact route to give up.
        if (task.controller) task.controller.abort();
        return true;
      },
      retry() {
        // Only a settled task retries, and only through the live center: a handle
        // held across reset()/destroy() — or a row the history cap already
        // dropped — must not resurrect an attempt.
        if (!task.settled || destroyed || task.dropped || !tasks.includes(task)) return task;
        // A done browser hand-off is the one settled success the user may ask
        // for again from the same row: the page never held those bytes, so a
        // fresh ticket is a new download rather than a second save of the same
        // file. A real disk save or a Blob save did land, and is never restarted.
        const restartable = task.state === 'done' && task.nativeHandoff;
        if (task.state !== 'failed' && task.state !== 'canceled' && !restartable) return task;
        // A temporary carrier past its expiry can never be fetched again: drop
        // it before this attempt starts so it packages exactly once instead of
        // spending a round trip to be told the registry no longer has it. A
        // legacy carrier is a real node with no expiry, and is never touched.
        // A carrier that is still alive is kept and only its ticket is minted
        // again, so a native retry neither repackages nor drops the bytes.
        if (spec.prepare && isTemporaryCarrier(task.carrier) && carrierExpired(task.carrier, deps.now())) {
          task.carrier = null;
        }
        // A caller-owned picker re-opens its save dialog HERE, synchronously and
        // before begin(): the retry may have to queue, and a queue turn would
        // spend the click's user activation long before the picker could open.
        if (typeof spec.prepareRetry === 'function') spec.prepareRetry();
        begin(task);
        return task;
      },
    };
    // Keep the list bounded: a page open for a week must not accumulate history
    // the user cannot clear. Failed and active tasks are never dropped; below the
    // cap nothing is touched, so a history block of 12 stays visible until the
    // 13th begins (an old instance's long list is untouched until it grows).
    // begin() trims the oldest success before this one can finish, so a batch
    // enqueued in one go stays bounded too, not just one new file at a time.
    tasks.push(task);
    begin(task);
    // A batch opens the panel once (its first file) and then leaves it alone:
    // re-opening a panel the user closed once per file would be a fight.
    if (spec.reveal !== false) reveal();
    const handle = {
      task,
      cancel: () => task.cancel(),
      retry: () => { task.retry(); return handle; },
    };
    // A getter, not a snapshot: retry() replaces the task's promise, and a caller
    // that awaits `done` after pressing 重试 must wait for the new attempt.
    Object.defineProperty(handle, 'done', { get: () => task.promise, enumerable: true });
    return handle;
  }

  /**
   * Every started task is settled exactly once per attempt.
   *
   * A task that never got a slot has no attempt to stop: it is canceled here,
   * immediately, with the same result shape a live cancel produces, so a caller
   * awaiting `done` is never left hanging and no request was ever sent.
   */
  function settle(task) {
    task.settled = true;
    task.state = 'canceled';
    task.error = null;
    task.message = '';
    task.speed = 0;
    task.running = false;
    task.seq = 0;
    task.controller = null;
    publish(true);
    const result = {
      state: 'canceled', phase: task.phase, error: null, message: '',
      carrier: task.carrier, task,
    };
    // Resolve the attempt's deferred if begin() created one (a canceled live
    // attempt settles through this same function); otherwise the direct result
    // promise is the handle's `done`.
    if (typeof task.resolveAttempt === 'function') task.resolveAttempt(result);
    else task.promise = Promise.resolve(result);
    return result;
  }

  /** How many done entries may stay in the list. */
  const HISTORY_LIMIT = 12;

  function doneCount() {
    let count = 0;
    for (const task of tasks) if (task.settled && task.state === 'done') count += 1;
    return count;
  }

  function dropOldestDone() {
    const oldest = tasks.find((item) => item.settled && item.state === 'done');
    if (!oldest) return false;
    tasks.splice(tasks.indexOf(oldest), 1);
    rows.delete(oldest.id);
    setDirty = true;
    return true;
  }

  /** Claim a slot for a queued task, in FIFO order. */
  function run(task) {
    task.running = true;
    task.seq = ++runningSeq;
    task.settled = false;
    const resolveAttempt = task.resolveAttempt;
    // The attempt owns this task's promise; resolving through the deferred set in
    // begin() keeps a caller who already captured `handle.done` waiting on the
    // attempt it was handed, even if a retry replaces the task's promise later.
    execute(task).then((result) => {
      if (typeof resolveAttempt === 'function') resolveAttempt(result);
    }, () => {
      if (typeof resolveAttempt === 'function') {
        resolveAttempt({
          state: task.state, phase: task.phase, error: task.error, message: task.message,
          carrier: task.carrier, task,
        });
      }
    });
    publish(true);
  }

  /**
   * Give a settled task a fresh attempt: reset the attempt-local row state,
   * re-queue it and let the pump decide whether it starts now or waits.
   */
  function begin(task) {
    const spec = task.spec;
    task.error = null;
    task.message = '';
    task.received = 0;
    task.total = null;
    task.speed = 0;
    // The disk save flag belongs to one attempt: a failed streamed save retried
    // through a Blob must not still claim "已保存到磁盘".
    task.savedToDisk = false;
    // A browser hand-off is per attempt too: a retry that buffers must not still
    // paint "已交给浏览器" with no number behind it.
    task.nativeHandoff = false;
    // A caller-owned transfer may have something to finish before its first
    // byte (a server-side pack, a disk picker); say so in its own words.
    task.waitingDetail = typeof spec.waitingDetail === 'string' ? spec.waitingDetail : '';
    // A retry is a new attempt: last attempt's packaging numbers must not be
    // painted over the new one before it reports anything of its own.
    task.packagingProgress = null;
    task.controller = null;
    task.running = false;
    task.seq = ++nextSeq;
    task.settled = false;
    // One deferred per attempt: `handle.done` is readable while the task is still
    // queued (promise not yet linked to a running execute) and always settles.
    task.promise = new Promise((resolve) => { task.resolveAttempt = resolve; });
    // A queued task says so, and shows no percentage: nothing was requested.
    task.state = 'queued';
    task.phase = spec.prepare ? 'packaging' : 'transfer';
    // No limit (the shared/public center) keeps its synchronous contract: the
    // transfer starts inside start()/retry(), before the caller gets the handle.
    if (limit === null) {
      run(task);
      return;
    }
    publish(true);
    pump();
  }

  /**
   * Run as many queued tasks as the live limit allows.
   *
   * Lowering the limit never aborts anything: tasks already running keep their
   * slot and the queue waits for one to settle. Raising it calls pump() through
   * setLimit(), so the freed slots are used at once instead of waiting for the
   * next completion.
   */
  function pump() {
    // A run() that fails synchronously calls back into pump() through stop().
    // Re-entering there would walk the queue from a second, older snapshot while
    // this loop is still deciding; the guard lets the one live loop do the work.
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        if (limit !== null && tasks.filter((item) => item.running).length >= limit) return;
        // Always pick the smallest queued seq from the CURRENT task list. A
        // snapshot taken before the last run() may already be stale — a task in
        // it can be settled or retried — and starting it again would double-run
        // an attempt. A retry takes a fresh, higher seq, so it lands at the back.
        let next = null;
        for (const task of tasks) {
          if (task.settled || task.running || !(task.seq > 0)) continue;
          if (!next || task.seq < next.seq) next = task;
        }
        if (!next) return;
        run(next);
      }
    } finally {
      pumping = false;
    }
  }

  /** One attempt. Its slot is released on every exit path, success or failure. */
  async function execute(task) {
    const spec = task.spec;
    task.settled = false;
    const controller = deps.makeAbortController();
    task.controller = controller;
    const signal = controller.signal;
    let lastAt = deps.now();
    let lastReceived = 0;

    const stop = (error) => {
      task.settled = true;
      if (isAbort(error) || signal.aborted) {
        task.state = 'canceled';
        task.error = null;
        task.message = '';
      } else {
        task.state = 'failed';
        task.error = error || new Error('下载失败，请重试。');
        task.message = messageOf(error);
      }
      task.speed = 0;
      // Even an exit nobody asked for hands the slot back, so one failure cannot
      // idle the rest of the queue.
      task.running = false;
      task.seq = 0;
      publish(true);
      pump();
      return {
        state: task.state, phase: task.phase, error: task.error, message: task.message,
        carrier: task.carrier, task,
      };
    };

    const progress = (loaded, total) => {
      // A late chunk from an abandoned attempt must not paint over the retry
      // that replaced it.
      if (signal.aborted || task.settled || task.controller !== controller) return;
      task.received = Math.max(0, Number(loaded) || 0);
      task.total = Number.isFinite(total) && total >= 0 ? Number(total) : null;
      const now = deps.now();
      const elapsed = now - lastAt;
      // Speed from real deltas, lightly smoothed: a single chunk burst should
      // not print "400 MB/s" and then "2 KB/s" a frame later.
      if (elapsed >= 250) {
        const delta = task.received - lastReceived;
        if (delta > 0) {
          const instant = delta / (elapsed / 1000);
          task.speed = task.speed > 0 ? task.speed * 0.6 + instant * 0.4 : instant;
        }
        lastAt = now;
        lastReceived = task.received;
      }
      if (task.state !== 'transferring') {
        task.state = 'transferring';
        task.phase = 'transfer';
      }
      publish(false);
    };

    /**
     * Packaging progress from the artifact route.
     *
     * The event is validated before it is kept, and it is only kept while THIS
     * attempt is still packaging with THIS controller: a late event from a
     * canceled or already-finished build must not overwrite the live row or
     * paint a stale percentage over a retry that started afterwards.
     */
    const packaging = (event) => {
      if (signal.aborted || task.settled || task.controller !== controller) return;
      if (task.state !== 'packaging') return;
      const validated = normalizePackagingProgress(event);
      if (!validated) return;
      task.packagingProgress = packagingSnapshot(validated);
      publish(false);
    };

    /**
     * Forget a temporary carrier the registry no longer has.
     *
     * Called from every exit that can be told so — a fetch, and the ticket mint
     * a native hand-off performs — so the next user retry packages it again
     * instead of spending a round trip on a handle that is already gone. A
     * cancel, an ordinary failure and a legacy carrier node are all untouched:
     * their bytes are still there to reuse.
     */
    const dropUnavailableCarrier = (target, error) => {
      if (isTemporaryCarrier(target) && error && error.code === 'ARCHIVE_DOWNLOAD_UNAVAILABLE') {
        task.carrier = null;
      }
    };

    /**
     * Give one target to the browser through a one-shot same-origin ticket.
     *
     * Used for every target this page must not buffer: a known-large file whose
     * picker is unavailable, and any unknown-size file or ZIP. The page never
     * sees the bytes — it mints a ticket, clicks a same-origin anchor, and the
     * browser downloads. `afterFetch` says the ticket replaces a Blob attempt
     * that crossed the cap, so the row was already painting real bytes and has
     * to drop them: the browser's numbers are not ours to show.
     *
     * Order matters: the ticket is minted first and the serial save gate is
     * awaited after it, immediately before the click, so the anchors themselves
     * stay `saveIntervalMs` apart even when the mint's latency differs. A cancel
     * is checked after the mint and again after the gate: no late hand-off, and
     * no browser request for a ticket nobody asked for anymore.
     */
    async function deliverNative(target, afterFetch) {
      task.phase = 'deliver';
      // The page holds no bytes of this target: every remaining step (minting a
      // ticket, waiting for the delivery slot) moves nothing here, so the row is
      // in 'waiting' with its own sentence from the mint through the gate. No
      // 'saving' and no guessed percentage over work the browser will do.
      task.state = 'waiting';
      task.waitingDetail = '正在交给浏览器…';
      task.total = null;
      // A Blob attempt that crossed the cap already painted real bytes; those
      // bytes are abandoned with it, so the waiting row starts again from zero.
      if (afterFetch) task.received = 0;
      publish(true);

      // The mint comes first, then the same serial delivery gate a Blob save
      // waits behind: the gate spaces the anchor clicks themselves, which a
      // mint of unpredictable latency before it would not.
      // Only the target's own kind and id: no bearer header is ever put on the
      // anchor, and no server-supplied URL is ever opened.
      const payload = await deps.request('/download-ticket', {
        method: 'POST',
        body: { kind: isTemporaryCarrier(target) ? 'archive' : 'file', id: target.id },
        signal,
      });
      const ticket = payload && payload.ticket;
      if (!ticket) throw new Error('服务器没有返回下载凭据。');
      // A cancel or a new attempt that landed during the mint must not go on to
      // wait for a slot: there is nothing left to hand over.
      if (signal.aborted) throw abortError();
      if (destroyed || task.settled || task.controller !== controller) throw abortError();
      await waitForSaveSlot(task, controller, signal);
      // The gate rejects on abort, but a settle can also land without it between
      // the mint and the click: no ticket is ever opened for a dead attempt.
      if (signal.aborted) throw abortError();
      if (destroyed || task.settled || task.controller !== controller) throw abortError();

      const filename = spec.filename || (target && target.name) || task.name;
      // A synchronous click is the hand-off: from here the browser owns the
      // download, so the slot is released at once and no further byte is asked
      // for on this page. No onDelivered runs: a temporary ZIP belongs to the
      // server's own TTL, not to this task's cleanup.
      if (preferNativeDownloads) deps.openHandoff(String(ticket), filename, { forceOctet: true });
      else deps.openHandoff(String(ticket), filename);
      task.nativeHandoff = true;
      task.savedToDisk = false;
      task.speed = 0;
      task.state = 'done';
      return finish(task, () => ({
        state: 'done', error: null, message: '', carrier: task.carrier, task,
      }));
    }

    try {
      if (spec.prepare && !task.carrier) {
        task.state = 'packaging';
        task.phase = 'packaging';
        task.total = null;
        task.packagingProgress = null;
        publish(true);
        const carrier = await spec.prepare({ signal, onProgress: packaging });
        if (!carrier || !carrier.id) throw new Error('服务器没有返回压缩包。');
        // Record the carrier BEFORE looking at the signal: a cancel that landed
        // while the archive was being built still created it on the server, and
        // the task has to know that node exists so a retry can reuse it and the
        // caller can say "your archive is still in the list".
        task.carrier = carrier;
        task.name = String(carrier.name || task.name);
        if (signal.aborted) throw abortError();
      }

      if (signal.aborted) throw abortError();
      task.phase = 'transfer';
      // A caller that owns the bytes says so before anything is fetched: the row
      // shows its own sentence, never a guessed percentage over unknown work.
      task.state = typeof spec.transfer === 'function' ? 'waiting' : 'starting';
      publish(true);

      if (typeof spec.transfer === 'function') {
        // The transfer writes the file itself (a disk picker, a server-side pack)
        // and resolves once its bytes are saved to disk. It is called with no
        // await in between, so a picker still holds the click's user activation.
        const saved = await spec.transfer({ signal, onProgress: progress });
        if (signal.aborted) throw abortError();
        let size = saved && Number.isFinite(saved.size) ? Number(saved.size) : null;
        if (size === null && saved && spec.url
          && (typeof saved.createWritable === 'function' || saved.kind === 'file')) {
          // A transfer may answer with the file handle itself instead of saving:
          // stream the bytes into it here, still never through a Blob.
          const written = await deps.saveDownloadStream(String(spec.url), saved, {
            auth: spec.auth !== false,
            signal,
            onProgress: progress,
          });
          if (signal.aborted) throw abortError();
          size = written && Number.isFinite(written.size) ? Number(written.size) : task.received;
        }
        if (size === null) size = task.total;
        task.savedToDisk = true;
        task.speed = 0;
        task.state = 'done';
        if (size !== null) task.total = size;
        task.received = task.total !== null ? task.total : task.received;
        return finish(task, () => {
          // Same release contract as a fetched delivery: the caller's cleanup runs
          // only after the save really happened, off the task's own promise.
          if (typeof spec.onDelivered === 'function') {
            Promise.resolve().then(() => spec.onDelivered(task.carrier)).catch(() => {});
          }
          return { state: 'done', error: null, message: '', carrier: task.carrier, task };
        });
      }

      const target = task.carrier || spec.node;
      // A direct URL needs no node: the share page builds its own /shared/…
      // route. The private session keeps reading a node's content route, and a
      // temporary carrier its own archive route.
      let url;
      let direct = false;
      if (target && target.id) {
        // A temporary carrier is only reachable through its own route; every
        // server-supplied URL is ignored, so the page never fetches a full URL it
        // was handed. A legacy carrier node keeps reading its content route.
        url = isTemporaryCarrier(target)
          ? deps.archiveDownloadUrl(target.id)
          : deps.contentUrl(target.id, { download: true });
      } else if (spec.url) {
        url = String(spec.url);
        direct = true;
      } else {
        throw new Error('找不到要下载的文件。');
      }
      // The private session's call shape is untouched: its options carry exactly
      // the signal and listener they always did, unless the private-large switch
      // makes the same route bounded (see below). A caller-built URL is the
      // anonymous path, so it passes its auth intent and optional limit.
      const fetchOptions = { signal, onProgress: progress };
      if (direct) {
        // Public share bytes never carry the drive session's bearer token.
        fetchOptions.auth = spec.auth !== false;
        if (spec.maxBytes !== undefined) fetchOptions.maxBytes = spec.maxBytes;
      }

      // Only the signed-in center, only for its own node/carrier routes. A direct
      // URL is the anonymous share path and keeps its own maxBytes rule.
      const bounded = privateLargeDownloads && !direct;
      const forceNative = bounded && preferNativeDownloads;
      const targetSize = target && target.size;
      const knownLarge = bounded && knownOversize(targetSize);
      const unknownSize = bounded && !knownSize(targetSize);

      // A large single file whose picker the caller already opened on the click:
      // its bytes go straight into that handle and never touch a Blob.
      const pick = knownLarge && typeof spec.pickFile === 'function' ? spec.pickFile : null;
      if (pick) {
        task.state = 'waiting';
        task.waitingDetail = '正在保存到磁盘…';
        task.total = knownSize(targetSize) ? Number(targetSize) : null;
        publish(true);
        // Called with no await before it, exactly like the `transfer` contract,
        // so a picker that still has to open keeps the click's user activation.
        const handle = await pick();
        if (signal.aborted) throw abortError();
        // A picker that resolved without a file is a declined dialog, not a
        // crash: the task settles canceled and stays retriable.
        if (!handle) throw abortError();
        task.state = 'transferring';
        task.phase = 'transfer';
        const written = await deps.saveDownloadStream(url, handle, { signal, onProgress: progress });
        if (signal.aborted) throw abortError();
        const size = written && Number.isFinite(written.size) ? Number(written.size) : task.received;
        task.savedToDisk = true;
        task.speed = 0;
        task.state = 'done';
        if (size !== null) task.total = size;
        task.received = task.total !== null ? task.total : task.received;
        return finish(task, () => {
          if (typeof spec.onDelivered === 'function') {
            Promise.resolve().then(() => spec.onDelivered(task.carrier)).catch(() => {});
          }
          return { state: 'done', error: null, message: '', carrier: task.carrier, task };
        });
      }

      // A known-large, unknown-size, or native-preferred (iOS/iPadOS) private
      // target is handed to the browser before any byte is fetched: buffering
      // or clicking a Blob URL on iPadOS WebKit can open PDFs inline in the
      // current tab and interrupt every other download.
      if (knownLarge || unknownSize || forceNative) return await deliverNative(target, false);

      if (bounded) fetchOptions.maxBytes = PRIVATE_BLOB_LIMIT;
      let blob;
      try {
        blob = await deps.fetchBlob(url, fetchOptions);
      } catch (error) {
        // A target that outgrew its declared size — or one whose size was
        // unknown but arrived over the line — is not an ordinary transfer
        // failure: the browser can still save it. Hand it off through the same
        // ticket route, on the same terms as a known-large target.
        if (bounded && error && error.code === 'DOWNLOAD_TOO_LARGE') {
          try {
            return await deliverNative(target, true);
          } catch (handoffError) {
            // The ticket mint can answer ARCHIVE_DOWNLOAD_UNAVAILABLE before the
            // hand-off ever happens; that is still "the registry lost these
            // bytes", so the carrier is forgotten on this path too instead of
            // falling through to the outer catch with a dead handle.
            dropUnavailableCarrier(target, handoffError);
            throw handoffError;
          }
        }
        // The registry no longer has these bytes. Forget the carrier so the next
        // user retry builds it once more; a cancel and an ordinary transfer
        // failure both keep it, so those retries still reuse what exists.
        dropUnavailableCarrier(target, error);
        throw error;
      }
      if (signal.aborted) throw abortError();

      task.phase = 'deliver';
      task.state = 'saving';
      if (blob && Number.isFinite(blob.size)) task.received = Math.max(task.received, blob.size);
      publish(true);
      // The serial hand-off gives two saveBlob calls the configured spacing. The
      // cancel check is not paranoia: a user who cancels during the wait must not
      // still be handed the file, even though its bytes already arrived.
      await waitForSaveSlot(task, controller, signal);
      // A spec may name the file it wants saved; the private session keeps
      // using the node name, exactly as before.
      await deps.saveBlob(blob, spec.filename || (target && target.name) || task.name);

      task.state = 'done';
      if (blob && Number.isFinite(blob.size)) task.total = blob.size;
      task.received = task.total !== null ? task.total : task.received;
      task.speed = 0;
      return finish(task, () => {
        // Cleanup is the caller's business and this attempt already succeeded: run
        // it in a microtask so a throwing or slow release cannot fail the task.
        if (typeof spec.onDelivered === 'function') {
          Promise.resolve().then(() => spec.onDelivered(task.carrier)).catch(() => {});
        }
        return { state: 'done', error: null, message: '', carrier: task.carrier, task };
      });
    } catch (error) {
      // Every exit passes here: a ticket mint that reports the registry lost a
      // temporary carrier (the native path this attempt just took) has to forget
      // it exactly like the fetch path does, so the next retry packages again.
      dropUnavailableCarrier(task.carrier || spec.node, error);
      return stop(error);
    }
  }

  /**
   * Mark one attempt done, release its slot and bound the history.
   *
   * Every success goes through here, so `running` is false the moment a caller
   * awaits `done` and pump() can start the next queued file.
   */
  function finish(task, result) {
    task.settled = true;
    task.running = false;
    task.seq = 0;
    // This success is kept at the cost of the oldest one, so the list never grows
    // past the cap even when a batch was enqueued in one go.
    while (doneCount() > HISTORY_LIMIT && dropOldestDone());
    publish(true);
    pump();
    return result();
  }

  /**
   * Wait until two hand-offs to the browser are at least `saveIntervalMs` apart.
   *
   * Both deliveries pass here — a Blob save and a native ticket click — and a
   * native attempt awaits it after its ticket is minted, so what is spaced is
   * the click (and the saveBlob call), not the request that came before it.
   *
   * A strict FIFO of waiters, drained by one loop: a later arrival can never
   * overtake an earlier one, and the spacing is measured from the moment the
   * previous waiter was released (the very start of its saveBlob). A cancel
   * during the wait removes the waiter and rejects it with AbortError, so the
   * bytes are never handed to the browser. A caller's own disk save never
   * reaches this path: it holds no Blob to deliver.
   */
  function waitForSaveSlot(task, controller, signal) {
    if (!saveIntervalMs) return Promise.resolve();
    const gate = { task, controller, signal };
    gate.alive = () => !destroyed && !signal.aborted && !task.settled && task.controller === controller;
    const done = new Promise((resolve, reject) => { gate.resolve = resolve; gate.reject = reject; });
    const onAbort = () => {
      const index = saveQueue.indexOf(gate);
      if (index >= 0) saveQueue.splice(index, 1);
      gate.reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    saveQueue.push(gate);
    drainSaveQueue();
    return done.finally(() => signal.removeEventListener('abort', onAbort));
  }

  async function drainSaveQueue() {
    if (saveDraining) return;
    saveDraining = true;
    try {
      while (saveQueue.length) {
        const gate = saveQueue[0];
        if (!gate.alive()) {
          saveQueue.shift();
          gate.reject(abortError());
          continue;
        }
        const wait = Math.max(0, lastSaveAt + saveIntervalMs - deps.now());
        if (wait > 0) {
          const before = deps.now();
          await sleep(wait, deps.setTimeout);
          // A clock that does not move (a test stub) must not spin forever: the
          // wait was served, so this delivery is allowed to go ahead.
          if (deps.now() > before) continue;
        }
        saveQueue.shift();
        lastSaveAt = deps.now();
        gate.resolve();
      }
    } finally {
      saveDraining = false;
    }
  }

  /* ── painting ─────────────────────────────────────────────────── */

  function publish(immediate) {
    if (!entryState && !panel) return;
    const now = deps.now();
    if (!immediate && now - lastPaintAt < 100) {
      if (!paintTimer) {
        paintTimer = deps.setTimeout(() => { paintTimer = 0; paint(); }, 120);
        if (paintTimer && typeof paintTimer.unref === 'function') paintTimer.unref();
      }
      return;
    }
    lastPaintAt = now;
    paint();
  }

  /** Drop a throttled repaint that has not run: it would outlive its center. */
  function cancelPaint() {
    if (!paintTimer) return;
    try { deps.clearTimeout(paintTimer); } catch { /* already fired */ }
    paintTimer = 0;
  }

  function paint() {
    paintEntry();
    if (panel && panelOpen) paintPanel();
  }

  function liveTasks() {
    return tasks.filter((task) => !task.settled);
  }

  /** Settled tasks by outcome. Canceled is its own count, never a failure. */
  function counted() {
    const counts = { done: 0, failed: 0, canceled: 0 };
    for (const task of tasks) {
      if (task.state === 'done') counts.done += 1;
      else if (task.state === 'failed') counts.failed += 1;
      else if (task.state === 'canceled') counts.canceled += 1;
    }
    return counts;
  }

  function paintEntry() {
    if (!entryState) return;
    const live = liveTasks();
    const { failed, canceled } = counted();
    // A canceled task is finished but still retriable from the panel, so the
    // entry keeps counting it: without that, canceling the last download made
    // the only way back look like there was nothing left on the page.
    // A queued task counts as live: it is on its way and cancellable from the
    // panel, and hiding it from the badge would make a stalled batch invisible.
    const badge = live.length || failed + canceled;
    if (badge) {
      entryState.count.textContent = String(badge);
      entryState.count.removeAttribute('hidden');
    } else {
      entryState.count.textContent = '';
      entryState.count.setAttribute('hidden', 'hidden');
    }
    entryState.count.classList.toggle('is-error', !live.length && failed > 0);
    entryState.button.classList.toggle('is-active', live.length > 0);
    entryState.button.classList.toggle('has-error', !live.length && failed > 0);
    entryState.button.setAttribute('aria-expanded', panelOpen ? 'true' : 'false');
    const label = !badge
      ? '下载任务'
      : (live.length
        ? '下载任务：' + live.length + ' 个进行中'
        : failed
          ? '下载任务：' + failed + ' 个失败'
          : '下载任务：' + canceled + ' 个已取消');
    entryState.button.setAttribute('aria-label', label);
    entryState.button.setAttribute('title', label);

    if (!live.length) {
      entryState.bar.setAttribute('hidden', 'hidden');
      return;
    }
    entryState.bar.removeAttribute('hidden');
    let ratio = null;
    let unknown = false;
    for (const task of live) {
      if (task.state === 'transferring' || task.state === 'starting' || task.state === 'saving') {
        if (task.total && task.total > 0) ratio = Math.max(ratio || 0, Math.min(1, task.received / task.total));
        else unknown = true;
      } else if (task.state === 'packaging') {
        // Packaging counts toward the hairline only with a real number from the
        // server; without one the whole bar stays indeterminate, as before.
        const pack = packagingStatus(task.packagingProgress);
        if (pack && pack.percent !== null) ratio = Math.max(ratio || 0, pack.percent);
        else unknown = true;
      } else {
        unknown = true;
      }
    }
    entryState.bar.classList.toggle('is-indeterminate', unknown);
    if (!unknown) entryState.barFill.style.transform = 'scaleX(' + (ratio || 0).toFixed(3) + ')';
  }

  function paintPanel() {
    if (!panel || !listEl) return;
    summaryEl.textContent = panelSummary();
    if (setDirty) {
      // Rows are keyed by task id, so a rebuild is only needed when the ORDER
      // changed (a task was pruned). Appending a new task keeps every existing
      // button where the user's focus already is.
      clearNode(listEl);
      rows.clear();
      setDirty = false;
    }
    if (!tasks.length) {
      if (!listEl.querySelector('.dl-empty')) {
        clearNode(listEl);
        listEl.appendChild(h('div', { class: 'dl-empty', text: '暂无下载任务。' }));
      }
      return;
    }
    if (listEl.querySelector('.dl-empty')) clearNode(listEl);
    for (const task of tasks) {
      const row = rowFor(task);
      paintRow(row, task);
      if (row.el.parentNode !== listEl) listEl.appendChild(row.el);
    }
  }

  function panelSummary() {
    const live = liveTasks();
    const { done, failed, canceled } = counted();
    if (live.length) {
      const queued = live.filter((task) => task.state === 'queued').length;
      const packaging = live.filter((task) => task.state === 'packaging').length;
      const rest = live.length - queued - packaging;
      const parts = [];
      if (packaging) parts.push(packaging + ' 个正在打包');
      if (rest) parts.push(rest + ' 个进行中');
      if (queued) parts.push(queued + ' 个排队中');
      if (canceled) parts.push(canceled + ' 个已取消');
      return parts.join(' · ');
    }
    if (failed) {
      // A canceled task is retriable too, so it is named next to the failures but
      // never as one: "2 个失败，1 个已取消，可以重试" is the honest sentence.
      return failed + ' 个失败' + (canceled ? '，' + canceled + ' 个已取消' : '') + '，可以重试';
    }
    if (canceled) {
      // The cancel state is reachable with zero bytes moved: saying "已全部交给
      // 浏览器保存" over a list of canceled rows told the user the opposite of
      // what happened on screen.
      return done
        ? done + ' 个已保存，' + canceled + ' 个已取消'
        : canceled + ' 个已取消，可以重试';
    }
    if (!tasks.length) return '暂无下载';
    // A streamed save wrote its own file; only the Blob path handed bytes to the
    // browser's own download machinery.
    let saved = 0;
    for (const task of tasks) if (task.savedToDisk) saved += 1;
    if (saved === 0) return '已全部交给浏览器保存';
    return saved === tasks.length ? '已全部保存到磁盘' : saved + ' 个已保存到磁盘';
  }

  function rowFor(task) {
    let row = rows.get(task.id);
    if (row) return row;
    const nameEl = h('span', { class: 'dl-name' });
    const stateEl = h('span', { class: 'dl-state' });
    const barFill = h('i', { style: { transform: 'scaleX(0)' } });
    const bar = h('div', {
      class: 'dl-bar',
      attrs: { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': '下载进度' },
    }, barFill);
    const metaEl = h('div', { class: 'dl-meta' });
    const cancelBtn = h('button', {
      class: 'icon-btn',
      attrs: { type: 'button', title: '取消下载' },
      html: icon('x', 13),
      on: { click: () => task.cancel() },
    });
    const retryBtn = h('button', {
      class: 'icon-btn',
      attrs: { type: 'button', title: '重试下载' },
      html: icon('refresh', 13),
      on: { click: () => task.retry() },
    });
    const actions = h('div', { class: 'dl-actions' }, cancelBtn, retryBtn);
    const el = h('div', {
      class: 'dl-item',
      dataset: { id: task.id, state: task.state },
      attrs: { role: 'listitem' },
    },
      h('div', { class: 'dl-copy' },
        h('div', { class: 'dl-line' }, nameEl, stateEl),
        bar,
        metaEl,
      ),
      actions,
    );
    row = { el, nameEl, stateEl, bar, barFill, metaEl, cancelBtn, retryBtn };
    rows.set(task.id, row);
    return row;
  }

  function paintRow(row, task) {
    const status = downloadStatus(task);
    row.el.dataset.state = task.state;
    row.nameEl.textContent = task.name;
    row.stateEl.textContent = status.label;
    row.metaEl.textContent = status.detail;
    // A done browser hand-off has no numbers of its own: the bytes — and their
    // progress — belong to the browser's own download list now. The row keeps
    // its text and hides the bar outright instead of leaving an empty slot with
    // an inferred percentage or a sweeping spinner over work this page cannot see.
    setHidden(row.bar, Boolean(task.nativeHandoff));
    row.cancelBtn.setAttribute('aria-label', '取消下载 ' + task.name);
    // A done hand-off can be asked for again from this same row; it is named
    // "重新下载" because those bytes left the page and are fetched afresh, while
    // a failed or canceled attempt keeps 重试. A real save (disk or Blob) is
    // never restarted, so it offers no action at all.
    const again = task.state === 'done' && Boolean(task.nativeHandoff);
    row.retryBtn.setAttribute('aria-label', (again ? '重新下载 ' : '重试下载 ') + task.name);
    row.retryBtn.setAttribute('title', again ? '重新下载' : '重试下载');
    setHidden(row.cancelBtn, task.settled);
    setHidden(row.retryBtn, !(task.state === 'failed' || task.state === 'canceled' || again));

    const percent = status.percent;
    const indeterminate = percent === null
      && (task.state === 'queued' || task.state === 'waiting' || task.state === 'packaging' || task.state === 'starting'
        || task.state === 'transferring' || task.state === 'saving');
    row.bar.classList.toggle('is-indeterminate', indeterminate);
    row.bar.setAttribute('aria-valuetext', status.label + ' ' + status.detail);
    if (percent === null) row.bar.removeAttribute('aria-valuenow');
    else row.bar.setAttribute('aria-valuenow', String(Math.round(percent * 100)));
    if (!indeterminate) row.barFill.style.transform = 'scaleX(' + (percent === null ? 0 : percent).toFixed(3) + ')';
  }

  /* ── panel + entry chrome ─────────────────────────────────────── */

  /**
   * Place `node` immediately before `ref` inside `container`.
   *
   * Used only when the verb arrives after the panel was already built (the boot
   * path passes the gear as a positional child instead). A real DOM has
   * insertBefore; the lightweight test DOM does not, so the fallback rebuilds the
   * order rather than appending — which would put the gear after 关闭下载面板.
   */
  function placeBefore(container, node, ref) {
    if (typeof container.insertBefore === 'function') { container.insertBefore(node, ref); return; }
    if (!ref || !ref.parentNode) { container.appendChild(node); return; }
    const kids = Array.from(container.childNodes);
    for (const kid of kids) container.removeChild(kid);
    for (const kid of kids) {
      if (kid === ref) container.appendChild(node);
      container.appendChild(kid);
    }
  }

  /**
   * Make the header's gear match whether this center has a 传输设置 verb.
   *
   * A configured center builds it once, in place, before 清空已完成. Without a
   * verb it is not present at all: createDownloadCenter() alone builds no such
   * control. A late install on an already-built header is placed the same way.
   */
  function syncSettingsButton() {
    if (!headEl || settingsBtn) return;
    if (typeof onOpenSettings !== 'function') return;
    settingsBtn = h('button', {
      class: 'icon-btn',
      attrs: { type: 'button', 'aria-label': '传输设置', title: '传输设置' },
      html: icon('harddrive', 13),
      on: { click: () => { if (typeof onOpenSettings === 'function') onOpenSettings(); } },
    });
    if (clearBtn) placeBefore(headEl, settingsBtn, clearBtn);
    else headEl.appendChild(settingsBtn);
  }

  /**
   * Install (or clear) the 传输设置 opener on this center.
   *
   * The shell is what owns the dialog, so it hands the verb down rather than
   * this module importing the account menu's code. Passing null removes the
   * control again — a signed-out page must not keep offering to save settings
   * for nobody.
   */
  function installSettingsHandler(handler) {
    onOpenSettings = typeof handler === 'function' ? handler : null;
    if (onOpenSettings) syncSettingsButton();
    else if (settingsBtn) {
      if (settingsBtn.parentNode) settingsBtn.parentNode.removeChild(settingsBtn);
      settingsBtn = null;
    }
  }

  function ensurePanel() {
    // A destroyed center must not resurrect itself: a late reveal() from a task
    // that finished after destroy() would otherwise re-add the panel and its
    // Escape listener to a page this instance no longer owns.
    if (destroyed) return null;
    if (panel) return panel;
    listEl = h('div', { class: 'dl-list', attrs: { role: 'list' } });
    summaryEl = h('span', { class: 'dl-summary', attrs: { role: 'status', 'aria-live': 'polite' } });
    // Same control, same gear, as the upload queue's header: one shortcut to the
    // limits that decide how many of these rows may move at once. Built here,
    // before the header, so it can be passed in at its exact position (before
    // 清空已完成) instead of being moved afterwards; a center created without the
    // verb simply has no such node.
    settingsBtn = typeof onOpenSettings === 'function'
      ? h('button', {
        class: 'icon-btn',
        attrs: { type: 'button', 'aria-label': '传输设置', title: '传输设置' },
        html: icon('harddrive', 13),
        on: { click: () => { if (typeof onOpenSettings === 'function') onOpenSettings(); } },
      })
      : null;
    clearBtn = h('button', {
      class: 'icon-btn',
      attrs: { type: 'button', title: '清空已完成', 'aria-label': '清空已完成' },
      html: icon('trash', 13),
      on: { click: () => clearFinished() },
    });
    const closeBtn = h('button', {
      class: 'icon-btn',
      attrs: { type: 'button', title: '关闭下载面板', 'aria-label': '关闭下载面板' },
      html: icon('x', 14),
      on: { click: () => close() },
    });
    headEl = h('header', { class: 'dl-head' },
      raw(icon('download', 14)),
      h('b', { text: '下载' }),
      summaryEl,
      h('span', { class: 'push' }),
      settingsBtn,
      clearBtn,
      closeBtn,
    );
    panel = h('section', {
      class: 'downloads lg-glass lg-popover lg-squircle',
      attrs: { id: panelId, 'aria-label': '下载任务', hidden: 'hidden' },
    },
      headEl,
      listEl,
    );
    document.body.appendChild(panel);
    // The header is built without the gear; it is inserted before 清空已完成
    // only now that the element exists, and only for a configured center.
    syncSettingsButton();
    if (!escapeBound) {
      escapeBound = true;
      document.addEventListener('keydown', onEscape, true);
    }
    return panel;
  }

  /** Escape closes the panel before the shell treats it as "clear selection". */
  function onEscape(event) {
    if (!panelOpen || event.key !== 'Escape') return;
    // A dialog, menu or drawer on top of the page owns Escape first.
    if (document.querySelector('.dialog, .menu, .drawer')) return;
    event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    close();
  }

  function open() {
    if (!ensurePanel()) return;
    panelOpen = true;
    panel.removeAttribute('hidden');
    mountGlass(panel);
    // The panel is appended to <body>, like a menu, so a dialog or drawer on top
    // traps Tab without it. Registering while it is open puts its 清空/关闭 and
    // the per-task cancel/retry into that existing cycle; close() releases it
    // again, so a closed panel never holds a tab stop nobody can see.
    if (!releasePopup) releasePopup = registerPopup(panel);
    paintPanel();
    paintEntry();
  }

  function close() {
    if (!panel) return;
    panelOpen = false;
    unmountGlass(panel);
    panel.setAttribute('hidden', 'hidden');
    if (releasePopup) releasePopup();
    releasePopup = null;
    paintEntry();
  }

  function toggle() {
    if (panelOpen) close();
    else open();
  }

  function reveal() {
    // In the app the topbar has already asked for the entry, so a new download
    // opens the panel like Firefox's shelf. In a DOM-less test nothing happens.
    if (entryState && !panelOpen) open();
  }

  /**
   * Cancel and settle every task, queued first, then drop them all.
   *
   * A queued task has no request to abort, so it is settled directly — its
   * `done` still resolves canceled instead of waiting for a slot that will never
   * come. A running one is aborted through its own controller. Either way the
   * old task/handle objects are marked dropped, so a retry from a handle the
   * caller still holds cannot start an attempt in a center that already forgot
   * it.
   */
  function dropAllTasks() {
    for (const task of tasks) {
      task.dropped = true;
      if (!task.settled) task.cancel();
    }
    // A running attempt settles in its own abort handler; the list itself is
    // what the next session must not inherit, so it is emptied either way.
    tasks.length = 0;
    saveQueue.length = 0;
  }

  function clearFinished() {
    let removed = false;
    for (let index = tasks.length - 1; index >= 0; index -= 1) {
      const task = tasks[index];
      // A queued task is not finished: clearing the list must not silently
      // cancel work the user cannot see anymore without a row explaining it.
      if (task.settled && task.state !== 'failed' && !task.running) {
        rows.delete(task.id);
        tasks.splice(index, 1);
        removed = true;
      }
    }
    if (removed) {
      setDirty = true;
      publish(true);
    }
  }

  /**
   * Drop everything: used when the session ends.
   *
   * Task names are file names, so a signed-out page must not keep showing the
   * previous account's list. Active transfers are canceled first — they would
   * only fail against the new (absent) token anyway.
   */
  function reset() {
    dropAllTasks();
    rows.clear();
    setDirty = true;
    // Clearing tasks alone leaves the old .dl-item children (and their file
    // names) in the hidden panel DOM; the next session would inherit them if
    // the panel were reopened without a full rebuild.
    if (listEl) clearNode(listEl);
    if (summaryEl) summaryEl.textContent = '';
    close();
  }

  /**
   * The compact topbar control. A fresh element is returned on every shell
   * render; the center keeps one reference and repaints it in place.
   */
  function entry() {
    const button = h('button', {
      class: 'icon-btn dl-entry',
      attrs: { type: 'button', 'aria-controls': panelId },
      html: icon('download', 15),
      on: { click: () => toggle() },
    });
    const count = h('span', { class: 'dl-entry-count', attrs: { hidden: 'hidden' } });
    const barFill = h('i', { style: { transform: 'scaleX(0)' } });
    const bar = h('span', { class: 'dl-entry-bar', attrs: { hidden: 'hidden' } }, barFill);
    button.appendChild(count);
    button.appendChild(bar);
    entryState = { button, count, bar, barFill };
    // The panel is created once, hidden: aria-controls then points at a real
    // element from the first paint, and the first open has no build cost.
    ensurePanel();
    // No setDirty here: the shell re-renders the topbar on every local state
    // change, and rebuilding the open list each time would steal focus from the
    // retry button the user is standing on. Only a pruned task reorders rows.
    paintEntry();
    return button;
  }

  /**
   * Release this center completely: used by a page that owns a second center
   * (the public share route) and outlives it.
   *
   * Every task this center started is canceled through its own controller, so a
   * retry that lands afterwards can never be mistaken for the live one. The
   * panel leaves the document, its Escape listener is removed, a queued repaint
   * is cleared and the popup registration is released: nothing of this instance
   * keeps painting into a page it no longer belongs to.
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    dropAllTasks();
    rows.clear();
    cancelPaint();
    setDirty = true;
    entryState = null;
    panelOpen = false;
    if (releasePopup) {
      try { releasePopup(); } catch { /* registration is already gone */ }
      releasePopup = null;
    }
    if (escapeBound) {
      escapeBound = false;
      try { document.removeEventListener('keydown', onEscape, true); } catch { /* detached document */ }
    }
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    panel = null;
    listEl = null;
    summaryEl = null;
    headEl = null;
    clearBtn = null;
    settingsBtn = null;
  }

  return {
    start,
    entry,
    open,
    close,
    toggle,
    clearFinished,
    reset,
    destroy,
    tasks,
    /** Current concurrency limit: a number, or null for "no queue". */
    get limit() { return limit; },
    /**
     * Change the limit live. Raising it starts queued tasks immediately; lowering
     * it never aborts a running transfer — the excess finishes and only the queue
     * waits for a slot. null/0 restores the unlimited, synchronous path.
     */
    setLimit(next) {
      limit = normalizeLimit(next);
      if (limit === null) {
        for (const task of tasks) {
          if (!task.settled && !task.running && task.seq > 0) run(task);
        }
      } else {
        pump();
      }
      publish(true);
    },
    get openState() { return panelOpen; },
    /** The shell installs the 传输设置 verb here; null removes the control. */
    configureSettings: installSettingsHandler,
  };
}

/* One center for the page: every entry point (row menu, batch bar, preview,
   ZIP) shares the same list, so retrying one file never loses the others. */
let shared = null;
export function downloadCenter() {
  // The private center moves at most two files at once and hands one Blob to the
  // browser at a time, at least 260 ms apart: a batch of small files used to fire
  // a row of overlapping save prompts the browser could throttle or drop.
  // It is also the only center with the private-large rules: this is the
  // authenticated drive, so nothing above PRIVATE_BLOB_LIMIT may be buffered and
  // a large or unknown target is handed to the browser instead.
  if (!shared) {
    const ios = isIOSOrIPadOS();
    shared = createDownloadCenter({
      limit: 2,
      saveIntervalMs: ios ? 600 : 260,
      privateLargeDownloads: true,
      preferNativeDownloads: ios,
      // null until the shell configures it: the gear is simply absent then.
      onOpenSettings: settingsHandler,
    });
  }
  return shared;
}

/**
 * Hands the private center its 传输设置 opener.
 *
 * Called once at boot, BEFORE the first downloadCenter() call, so the control is
 * already visible when the first download builds the panel and no re-render is
 * needed. Kept as module state rather than a createDownloadCenter() option
 * because the center itself is a lazy singleton: every entry point reaches the
 * same instance, and only that one instance is meant to carry the control.
 *
 * createDownloadCenter(opts) called directly — which is what the anonymous share
 * page does — never installs this verb and therefore has no such control.
 */
let settingsHandler = null;

export function configureDownloadSettings(handler) {
  settingsHandler = typeof handler === 'function' ? handler : null;
  // Install on the existing instance when the shell has one by now (a test, or
  // a later boot step); a not-yet-built center picks the verb up on creation.
  if (shared && typeof shared.configureSettings === 'function') shared.configureSettings(settingsHandler);
  return settingsHandler;
}

/** The compact entry the global topbar mounts. */
export function downloadEntry() {
  return downloadCenter().entry();
}
