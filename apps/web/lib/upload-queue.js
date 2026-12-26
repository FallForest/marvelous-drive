/*
 * upload-queue.js — the uploader behind the queue panel.
 *
 * Three responsibilities, one instance per signed-in account:
 *   1. scheduling: every task (picked files, dropped files, folder plans) goes
 *      through one scheduler, so at most `limit` transfers run — the user's
 *      同时上传 setting, applied live through setLimit();
 *   2. 全部暂停 / 全部继续: pause soft-stops the running tasks and parks them,
 *      resume marks the parked rows queued again and restarts them from the
 *      resumable session — always through the one scheduler; a manual retry or
 *      继续 of a row this uploader owns re-enters it the same way, so it waits
 *      for a free slot (and for an old attempt that is still unwinding) instead
 *      of starting a transfer beside the live limit;
 *   3. history: the summary of every finished task (name, size, parentId,
 *      sessionId, state) is kept in localStorage under a per-account key. A
 *      refreshed page cannot rebuild a File object, so old entries are shown as
 *      history and unfinished ones only produce a "last time N uploads did not
 *      finish" notice — nothing here fakes progress.
 *
 * Lifecycle: an uploader belongs to one account. createUploader() owns a
 * lifetime AbortSignal that every task it creates inherits; retire() aborts it
 * synchronously, snapshots the unfinished old-account rows (queued included)
 * into that account's history key, closes the scheduler so no waiting row can
 * start, destroys the panel, and settles every outcomeOf waiter with an
 * interrupted AbortError. Retire is idempotent and the retired instance can
 * never issue a request again — the next account gets a new instance.
 */

import { request, putRaw } from './api.js';
import { createUploadTask, createUploadScheduler, UPLOAD_CONCURRENCY } from './upload.js';

const UPLOAD_HISTORY_KEY = 'mdrive-uploads';
/* Per-account key. The unscoped legacy key stays readable, unassigned: its rows
   predate accounts knowing who wrote them, so they are shown but never claimed
   by whichever account happens to sign in next. */
const UPLOAD_HISTORY_KEY_PREFIX = UPLOAD_HISTORY_KEY + ':';
const UPLOAD_HISTORY_LIMIT = 30;

/** The history key for one account, or null when there is no account. */
export function uploadHistoryKey(userId) {
  const id = userId === undefined || userId === null ? '' : String(userId);
  return id ? UPLOAD_HISTORY_KEY_PREFIX + id : null;
}

const TERMINAL = new Set(['done', 'error', 'canceled']);
const KNOWN_STATES = new Set(['queued', 'hashing', 'uploading', 'finalizing', 'paused', 'done', 'error', 'canceled']);

/** Is this stored entry a finished task (restorable as history)? */
function isFinishedState(state) {
  return TERMINAL.has(String(state || ''));
}

/**
 * One history record for a task. Pure: the caller owns persistence.
 * Only plain data — a File handle cannot survive a reload.
 */
export function summarizeTask(task) {
  const t = task || {};
  return {
    name: String(t.name || ''),
    size: Number(t.size) || 0,
    parentId: t.parentId || null,
    sessionId: t.sessionId || null,
    state: isFinishedState(t.state) ? t.state : 'interrupted',
    deduplicated: t.deduplicated === true,
    at: new Date().toISOString(),
  };
}

/** Drop anything malformed and keep the newest limit entries. Pure. */
export function sanitizeHistory(entries, limit) {
  const max = Number(limit) > 0 ? Number(limit) : UPLOAD_HISTORY_LIMIT;
  const list = Array.isArray(entries) ? entries : [];
  const clean = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim();
    if (!name) continue;
    const state = String(entry.state || '');
    if (!KNOWN_STATES.has(state) && state !== 'interrupted') continue;
    clean.push({
      name,
      size: Math.max(0, Number(entry.size) || 0),
      parentId: typeof entry.parentId === 'string' && entry.parentId ? entry.parentId : null,
      sessionId: typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : null,
      state,
      deduplicated: entry.deduplicated === true,
      at: typeof entry.at === 'string' ? entry.at : '',
    });
  }
  return clean.slice(-max);
}

/** Split stored entries into "show as history" and "was still running". Pure. */
export function splitHistory(entries) {
  const history = [];
  const interrupted = [];
  for (const entry of entries || []) {
    if (isFinishedState(entry && entry.state)) history.push(entry);
    else interrupted.push(entry);
  }
  return { history, interrupted };
}

function readStored(key) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStored(key, entries) {
  if (!key) return false;
  try {
    window.localStorage.setItem(key, JSON.stringify(entries));
    return true;
  } catch {
    return false; // private mode / quota: the queue still works, it just forgets
  }
}

/** An AbortError that says "the uploader was retired", not "the user canceled". */
function interruptedAbortError() {
  const error = new Error('上传已中断');
  error.name = 'AbortError';
  error.interrupted = true;
  return error;
}

/** An AbortError for a user canceling one folder plan, not an account sign-out. */
function canceledAbortError() {
  const error = new Error('已取消');
  error.name = 'AbortError';
  return error;
}

/**
 * Resolves with the task node, rejects when the task failed or was canceled.
 *
 * `waiters` (optional Set) receives the settle function, so retire() can settle
 * a pending folder-plan wait synchronously with an interrupted AbortError — the
 * plan uploads sequentially and must not hang when its account signs out. The
 * entry is removed again as soon as the wait settles either way.
 *
 * `abort` (optional) is the per-batch abort hook used by enqueueAndWait():
 *   signal: the plan's own AbortSignal (the UI's preparation signal);
 *   error(): the rejection value for this abort (interrupted vs. canceled);
 *   cancelRows(): runs only after the wait has been rejected, so the batch's
 *     cancellation cannot race the wait's own outcome;
 *   release(): drops the row from the caller's batch on settlement.
 * The listener exists only while this file is unfinished and is removed on
 * every settlement path (done, error, canceled, abort, retirement), so a
 * completed file keeps no listener on the plan's signal.
 */
function outcomeOf(task, waiters, abort) {
  if (task.state === 'done') return Promise.resolve(task.node);
  if (task.state === 'error' || task.state === 'canceled') {
    return Promise.reject(task.error || new Error(task.state === 'canceled' ? '已取消' : '上传失败'));
  }
  return new Promise((resolve, reject) => {
    let offState = () => {};
    let offAbort = () => {};
    let done = false;
    const settle = (error) => {
      if (done) return;
      done = true;
      if (waiters) waiters.delete(settle);
      try { offState(); } catch { /* ignore */ }
      try { offAbort(); } catch { /* ignore */ }
      if (abort && typeof abort.release === 'function') {
        try { abort.release(); } catch { /* ignore */ }
      }
      if (error) reject(error);
      else resolve(task.node);
    };
    if (waiters) waiters.add(settle);
    offState = task.on('state', (event) => {
      if (event.state === 'done') settle(null);
      else if (event.state === 'error') settle(task.error || new Error('上传失败'));
      else if (event.state === 'canceled') settle(task.error || new Error('已取消'));
    });
    if (abort && abort.signal && typeof abort.signal.addEventListener === 'function') {
      const onAbort = () => {
        let error = null;
        // Snapshot before settling: settle() releases this row from the batch.
        let rows = null;
        try {
          rows = typeof abort.cancelRows === 'function' ? abort.rows() : null;
        } catch { rows = null; }
        try {
          error = typeof abort.error === 'function' ? abort.error() : canceledAbortError();
        } catch (thrown) {
          error = thrown;
        }
        // Reject the wait first, then cancel the rows: a row's own cancel
        // emits a canceled state that must not be mistaken for this wait's
        // outcome, and no half-dispatched abort may leave the plan hanging.
        settle(error || canceledAbortError());
        try {
          if (typeof abort.cancelRows === 'function') abort.cancelRows(rows || []);
        } catch { /* the wait is already settled; never leave it hanging */ }
      };
      if (abort.signal.aborted) {
        onAbort();
        return;
      }
      abort.signal.addEventListener('abort', onAbort, { once: true });
      offAbort = () => abort.signal.removeEventListener('abort', onAbort);
    }
  });
}

/**
 * options: { queue, api, userId, limit }
 *   queue: the panel from createQueuePanel(); optional, the uploader works
 *          headless (that is what the tests use).
 *   userId: the account this uploader was created for. It scopes the stored
 *          history and is exposed publicly so the shell can refuse to use an
 *          uploader that belongs to another account.
 */
export function createUploader(options) {
  const opts = options || {};
  const queue = opts.queue || null;
  const injected = opts.api || { request, putRaw };
  const userId = opts.userId === undefined || opts.userId === null ? null : String(opts.userId);
  // A headless uploader with no account keeps the legacy unscoped key: that is
  // the one historical behaviour worth preserving (tests and the old shell).
  // A signed-in uploader writes only its own key.
  const historyKey = uploadHistoryKey(userId) || UPLOAD_HISTORY_KEY;
  // The lifetime of this uploader. Every task created here inherits it through
  // createUploadTask(), and retire() fires it before anything else, so a
  // sign-out stops hashing, chunk PUTs, finalize POSTs and the dedup probe
  // synchronously — no request can be issued by this instance afterwards.
  const lifetime = new AbortController();
  /**
   * The client this uploader hands to its tasks.
   *
   * Every call is refused once retired, and it passes on the signal its caller
   * supplied, falling back to this instance's lifetime signal when there is
   * none. It deliberately does *not* compose the two here: the only internal
   * callers that can race a retirement already pass a signal — a task attempt
   * passes the combined attempt/lifetime signal, and claimSessions and the
   * resume DELETE pass the lifetime signal itself — so composing again would
   * be a second, redundant subscription, and with the listener fallback of
   * composeSignals() a leak: that copy has no owner to dispose it, and it holds
   * the request (and its File/onProgress) on the account's long-lived signal.
   * The per-task `retired` guard plus the task's own lifetime-composed attempt
   * signal keep a sign-out from issuing a request under the wrong account.
   */
  const client = {
    request(path, requestOptions) {
      if (retired) return Promise.reject(interruptedAbortError());
      if (typeof injected.request !== 'function') return Promise.reject(new Error('no request client'));
      const requestOpts = { ...(requestOptions || {}) };
      requestOpts.signal = requestOpts.signal ?? lifetime.signal;
      return injected.request(path, requestOpts);
    },
    putRaw(path, blob, requestOptions) {
      if (retired) return Promise.reject(interruptedAbortError());
      if (typeof injected.putRaw !== 'function') return Promise.reject(new Error('no upload client'));
      const requestOpts = { ...(requestOptions || {}) };
      requestOpts.signal = requestOpts.signal ?? lifetime.signal;
      return injected.putRaw(path, blob, requestOpts);
    },
  };
  const scheduler = createUploadScheduler({
    limit: Math.max(1, Math.floor(Number(opts.limit) || UPLOAD_CONCURRENCY)),
    start: (task) => (task && typeof task.start === 'function' ? task.start() : Promise.resolve()),
  });
  let finished = [];
  let interrupted = 0;
  let retired = false;
  // outcomeOf waiters of folder plans, settled synchronously by retire().
  const planWaiters = new Set();
  // Tasks this uploader still has unfinished. A finished row is summarized into
  // history and then dropped from this set: keeping every completed task here
  // would retain its File, its emitter and its whole graph until the account
  // signed out. Rows are added when registered (they are queued at that point),
  // added again when a state event puts them back in flight (a retry or 继续),
  // and deleted the moment they reach a terminal state. retire() and
  // markInterrupted() snapshot this set together with the scheduler's active
  // rows, and an old add/enqueue after retirement is refused separately.
  const tasks = new Set();
  let disposedQueue = false;

  function persist() {
    writeStored(historyKey, sanitizeHistory(finished, UPLOAD_HISTORY_LIMIT));
  }

  function remember(task) {
    if (!task) return;
    finished = sanitizeHistory(finished.concat([summarizeTask(task)]), UPLOAD_HISTORY_LIMIT);
    persist();
  }

  /**
   * Register with the panel, record terminal states, and track liveness.
   *
   * The set only ever holds unfinished rows: registering adds the row (it is
   * queued when it arrives), a nonterminal state event from a later retry/继续
   * adds it back, and a terminal event removes it after being summarized. That
   * is what keeps a completed task from being retained by the uploader.
   *
   * A retired uploader registers nothing: its panel is destroyed and a late
   * terminal event of an old-account row must never be persisted again (the
   * interrupted snapshot taken by retire() is the final word).
   */
  function register(task) {
    if (!task || retired) return task;
    tasks.add(task);
    if (queue) queue.track(task);
    task.on('state', (event) => {
      if (retired) return;
      if (isFinishedState(event.state)) {
        // Summarize first, then release the row: history keeps plain data, and
        // the task object (plus its File) becomes collectable as soon as the UI
        // drops it.
        if (!event.interrupted) remember(task);
        tasks.delete(task);
        return;
      }
      tasks.add(task);
    });
    return task;
  }

  /** Create one task owned by this uploader (lifetime signal + client). */
  function makeTask(spec) {
    // Not registered here: add()/enqueueAll() register it exactly once, after
    // the decision to adopt it. Registering in both places subscribed the state
    // listener twice and remembered every finished row twice.
    return createUploadTask({ ...spec, api: client, signal: lifetime.signal });
  }

  /**
   * Adopt a task that already exists (its own emitter stays in charge).
   *
   * After retirement this is a no-op for scheduling purposes but still marks
   * the row interrupted, so an old add() cannot enqueue anything under the next
   * account's bearer.
   */
  function add(task) {
    if (retired) {
      if (task && typeof task.retire === 'function') task.retire();
      else if (task && task.state !== 'done' && task.state !== 'canceled') task.state = 'canceled';
      return task;
    }
    register(task);
    // From here on the row belongs to the shared scheduler: its retry()/resume()
    // re-enter through it instead of starting a transfer beside the limit.
    scheduler.add(task);
    return task;
  }

  /**
   * Manual retry of a row this uploader owns. Marks it queued and puts it back
   * through the one scheduler (waiting for a free slot, and for an old attempt
   * that is still unwinding); returns false for a row it does not own, which
   * the raw task then starts itself.
   */
  function retry(task) {
    if (retired) return false;
    return scheduler.requeue(task);
  }

  /** Manual resume of a paused row: same re-entry as retry(), never a direct start. */
  function resume(task) {
    if (retired) return false;
    return scheduler.requeue(task);
  }

  /** Create a task for one file and queue it. */
  function enqueue(file, parentId, conflict, conditions = {}) {
    if (retired) return null;
    return add(makeTask({
      ...conditions,
      file,
      parentId: parentId === undefined ? null : parentId,
      onConflict: conflict || null,
    }));
  }

  function enqueueAll(files, parentId, conflict, conditions = {}) {
    if (retired) return [];
    const created = [];
    for (const file of Array.from(files || [])) {
      if (!file) continue;
      created.push(makeTask({
        ...conditions,
        file,
        parentId: parentId === undefined ? null : parentId,
        onConflict: conflict || null,
      }));
    }
    for (const task of created) register(task);
    scheduler.addAll(created);
    return created;
  }

  /**
   * Queue a file into an existing server session.
   *
   * The task starts with the session id already set, so it skips the dedup
   * probe and asks the server which chunks it still needs. `uploaded` is
   * pre-seeded with the bytes the server already holds, so the row opens at the
   * real percentage instead of 0%.
   */
  function enqueueResume(file, session, parentId, hash = '') {
    if (retired) return null;
    const task = add(makeTask({
      file,
      parentId: parentId === undefined ? null : parentId,
      sessionId: session.id,
      hash,
      onConflict: session.onConflict || null,
      expectedVersion: session.expectedVersion,
      expectedNodeId: session.expectedNodeId,
    }));
    const already = session.receivedChunks ? session.receivedChunks : [];
    const chunkSize = Number(session.chunkSize) || 0;
    const size = Number(session.size) || file.size;
    let bytes = 0;
    for (const index of already) {
      const start = index * chunkSize;
      if (chunkSize && start < size) bytes += Math.min(size, start + chunkSize) - start;
    }
    if (bytes > 0 && task) {
      task.uploaded = bytes;
      task.progress = size > 0 ? Math.min(1, bytes / size) : 0;
    }
    return task;
  }

  /**
   * Removes the `可继续` row once the user has claimed its session.
   *
   * The queue keeps a placeholder per live session so a resume is one click;
   * as soon as the real task exists the placeholder would be a second row for
   * the same bytes.
   */
  function claimSessionRow(sessionId) {
    if (retired) return;
    if (queue && typeof queue.dropResumable === 'function') queue.dropResumable(sessionId);
  }

  /**
   * Queue one file and wait for it — the folder plan uploads sequentially.
   *
   * The optional fifth argument is the batch's own preparation signal (the
   * UI's 取消准备). Two rules:
   *   - an already aborted signal means the plan was called off before this
   *     file existed, so nothing is enqueued at all;
   *   - an abort while the file is unfinished cancels exactly this batch's
   *     rows — never another folder plan, a loose file, or a finished row —
   *     drops their scheduler pending/parked waiting entry, and rejects the
   *     wait with an AbortError.
   *
   * Retirement is not a user cancel. retire() marks the uploader retired
   * before aborting its lifetime, and this path must not call task.cancel():
   * its cleanup DELETE would destroy the old account's resumable chunks. The
   * retired/lifetime guard leaves those rows to the existing soft retirement,
   * which keeps their sessions for a resume after signing in again.
   */
  async function enqueueAndWait(file, parentId, conflict, conditions, signal) {
    if (retired) throw interruptedAbortError();
    if (signal && signal.aborted) throw canceledAbortError();
    const task = enqueue(file, parentId, conflict, conditions);
    if (!task) throw interruptedAbortError();
    // This call's unfinished rows. Every settlement path (done, error,
    // canceled, abort, retirement) goes through outcomeOf()'s settle, which
    // removes the signal listener and drops the task from this set — so a
    // completed file keeps no cancel listener and an abort can only reach rows
    // that are still this batch's business.
    const batch = new Set([task]);
    const accountGone = () => retired || lifetime.signal.aborted;
    const abort = {
      signal,
      error: () => (accountGone() ? interruptedAbortError() : canceledAbortError()),
      release: () => batch.delete(task),
      // The unfinished rows at the moment the signal fired (outcomeOf() takes
      // this snapshot before it settles, because settling releases this row).
      rows: () => Array.from(batch),
      cancelRows: (snapshot) => {
        // A user abort of one folder plan must touch only that plan. Rows that
        // finished meanwhile already removed themselves from the batch, and a
        // retired uploader (or an aborted lifetime) leaves its rows to the soft
        // retirement: retire() marks retired before lifetime.abort, so calling
        // task.cancel() here would send a cleanup DELETE that destroys the old
        // account's resumable chunks.
        if (accountGone()) return;
        const rows = Array.isArray(snapshot) ? snapshot : Array.from(batch);
        batch.clear();
        for (const row of rows) {
          if (!row) continue;
          try {
            if (typeof row.cancel === 'function') row.cancel();
          } catch { /* one bad row must not stop the rest of the batch */ }
          // Remove only this row's scheduler entry. Its active attempt keeps
          // its slot until it unwinds, and remove() does not pump: the rest of
          // the batch may not have been canceled yet.
          try { scheduler.remove(row); } catch { /* ignore */ }
        }
      },
    };
    return outcomeOf(task, planWaiters, abort);
  }

  /**
   * Reads the stored history once at boot, then asks the server which sessions
   * are still alive.
   *
   * This used to stop at history: a page that closed mid-upload showed "上次有
   * N 个上传未完成" and the N entries were deleted. The session, however, lives
   * for another 24 h with every chunk on disk — the client was throwing away a
   * resumable upload it only had to claim. Now the interrupt is counted, the
   * finished rows come back as history, and every live session becomes a row
   * that can actually be resumed.
   *
   * Returns the number of uploads that were cut off by the reload.
   */
  function restore() {
    if (retired) return 0;
    const stored = sanitizeHistory(readStored(historyKey), UPLOAD_HISTORY_LIMIT);
    const split = splitHistory(stored);
    finished = split.history;
    interrupted = split.interrupted.length;
    persist();
    if (queue && typeof queue.trackHistory === 'function') queue.trackHistory(finished);
    return interrupted;
  }

  /**
   * Claims this account's live upload sessions and shows them as resumable.
   *
   * `resolve` maps a server session to a local record (a stored file handle);
   * the caller supplies it because only the page knows about IndexedDB and the
   * picker. A session with no resolver still gets a row — resuming it then goes
   * through the file picker.
   *
   * The retired check runs both before the request and again after the
   * response: a sign-out that lands while GET /uploads/sessions is in flight
   * must not paint the previous account's sessions into the next account's
   * panel, invoke match(), or surface any callback.
   */
  async function claimSessions(options) {
    const opts = options || {};
    if (retired) return { claimed: 0 };
    if (!queue || typeof queue.trackResumable !== 'function') return { claimed: 0 };
    if (typeof client.request !== 'function') return { claimed: 0 };
    let payload;
    try {
      payload = await client.request('/uploads/sessions', { signal: lifetime.signal, timeoutMs: 20_000 });
    } catch {
      return { claimed: 0 }; // an old server, an offline tab: nothing to claim
    }
    // Same rule after the await: the uploader may have been retired while the
    // request was in flight, in which case this response belongs to nobody.
    if (retired) return { claimed: 0 };
    const sessions = (payload && (payload.uploads || payload.sessions)) || [];
    if (!Array.isArray(sessions) || !sessions.length) return { claimed: 0 };
    const matched = typeof opts.match === 'function' ? opts.match(sessions) : [];
    if (retired) return { claimed: 0 };
    // Every live session is worth a row, matched or not: without a stored handle
    // resuming asks for the file again, which is still infinitely better than
    // re-uploading bytes the server already has.
    const claimedIds = new Set(matched.map((item) => item.session && item.session.id));
    for (const session of sessions) {
      if (!session || !session.id || claimedIds.has(session.id)) continue;
      matched.push({ session, record: null });
    }
    for (const item of matched) {
      if (retired) break;
      queue.trackResumable({
        session: item.session,
        ratio: typeof opts.ratio === 'function' ? opts.ratio(item.session) : 0,
        label: item.label,
        onResume: () => {
          if (retired) return;
          return typeof opts.onResume === 'function' ? opts.onResume(item) : undefined;
        },
        onDiscard: () => {
          if (retired) return;
          client.request('/uploads/sessions/' + encodeURIComponent(item.session.id), {
            method: 'DELETE',
            signal: lifetime.signal,
          }).catch(() => {});
          queue.dropResumable(item.session.id);
        },
      });
    }
    return { claimed: retired ? 0 : matched.length };
  }

  return {
    /** The account this uploader belongs to, normalized to a string or null. */
    userId,
    /** The lifetime of this uploader: always a signal, aborted by retire(). */
    signal: lifetime.signal,
    /** True once retire() has run; a retired uploader can never start again. */
    get retired() { return retired; },
    /** The live slot count of the one shared scheduler. */
    get limit() { return scheduler.limit; },
    /**
     * Applies a new upload concurrency to the shared scheduler.
     *
     * Every path (loose files, drops, folder plans) queues into this one
     * scheduler, so the change reaches transfers that are already running: a
     * raised limit starts the files that are waiting right now, and a lowered
     * one simply stops refilling slots until the running ones settle.
     */
    setLimit(value) {
      // After retirement the old account's number is neither applied nor
      // persisted: the next uploader starts from its own account's settings.
      if (retired) return scheduler.limit;
      return scheduler.setLimit(value);
    },
    get paused() { return scheduler.paused; },
    get hasActive() { return !retired && (scheduler.activeCount > 0 || scheduler.pendingCount > 0); },
    get interruptedCount() { return interrupted; },
    get history() { return finished.slice(); },
    /**
     * A folder walk that has not enqueued anything yet. Forwarded to the panel,
     * which owns the row; headless uploaders (the tests) get a no-op handle so
     * callers never have to branch on whether a panel exists.
     *
     * The third argument is the panel's option bag, forwarded verbatim:
     * `{ onCancel }` adds a 取消准备 control to the row. Without it the row
     * keeps its old, cancel-free shape — so a headless uploader must still
     * hand back a working `cancel()` that simply reports false.
     */
    beginPreparation(name, count, options) {
      if (!retired && queue && typeof queue.beginPreparation === 'function') return queue.beginPreparation(name, count, options);
      const noop = () => {};
      return {
        name: String(name || ''),
        update: noop,
        end: noop,
        cancel: () => false,
        get canceled() { return false; },
      };
    },
    add,
    enqueue,
    enqueueAll,
    enqueueAndWait,
    enqueueResume,
    claimSessionRow,
    retry,
    resume,
    restore,
    claimSessions,
    whenIdle: () => scheduler.whenIdle(),

    pauseAll() {
      if (retired) return;
      scheduler.pause();
      if (queue && typeof queue.setPaused === 'function') queue.setPaused(true);
      persist();
    },
    resumeAll() {
      if (retired) return;
      // resume() marks every parked row queued again before pumping them.
      scheduler.resume();
      if (queue && typeof queue.setPaused === 'function') queue.setPaused(false);
    },
    clearFinished() {
      if (retired) return;
      finished = [];
      persist();
      if (queue && typeof queue.clearFinished === 'function') queue.clearFinished();
    },
    /**
     * Called from pagehide: unfinished work is remembered as interrupted.
     *
     * Queued rows are included, not just the active ones: a file still waiting
     * for a slot when the tab closes is exactly as unfinished as a transferring
     * one, and dropping it silently made the "last time N uploads did not
     * finish" count understate the damage. The write goes to this account's own
     * key only.
     */
    markInterrupted() {
      if (retired) return 0;
      const live = [];
      const seen = new Set();
      const collect = (task) => {
        if (!task || seen.has(task)) return;
        seen.add(task);
        if (!isFinishedState(task.state)) live.push(summarizeTask(task));
      };
      for (const task of tasks) collect(task);
      for (const task of scheduler.activeTasks()) collect(task);
      if (!live.length) return 0;
      writeStored(historyKey, sanitizeHistory(finished.concat(live), UPLOAD_HISTORY_LIMIT));
      return live.length;
    },

    /**
     * Retire this uploader for good (sign-out, account switch, unauthorized).
     *
     * Synchronous where it matters:
     *   1. the unfinished rows (active, queued, parked, paused) are snapshotted
     *      as interrupted into this account's own history key, with their
     *      session ids, before any state is disturbed, so those server sessions
     *      can still be resumed later;
     *   2. the lifetime signal is aborted, canceling every in-flight hash and
     *      request and making any new one impossible;
     *   3. the scheduler is closed and every owned task retired, so a waiting
     *      row can never start and a late terminal event is ignored;
     *   4. every pending outcomeOf waiter (folder plans) is rejected with an
     *      interrupted AbortError instead of hanging;
     *   5. the panel is destroyed, removing the old account's rows and its
     *      launcher, so nothing of account A is left on screen for account B.
     *
     * No DELETE is sent: the resumable sessions are the progress this account
     * gets back on its next sign-in. Idempotent; returns the interrupted count
     * of the first call.
     */
    retire() {
      if (retired) return 0;
      retired = true;
      // Snapshot first: aborting the lifetime retires every owned row (their
      // state becomes an interrupted cancellation), and the record has to keep
      // the state the row really had — queued/paused/uploading — plus its
      // session id. This is still synchronous, before any await can resume.
      const snapshot = [];
      const seen = new Set();
      const collect = (task) => {
        if (!task || seen.has(task)) return;
        seen.add(task);
        if (!isFinishedState(task.state) && task.state !== 'canceled') snapshot.push(summarizeTask(task));
      };
      for (const task of tasks) collect(task);
      for (const task of scheduler.activeTasks()) collect(task);
      if (snapshot.length) {
        finished = sanitizeHistory(finished.concat(snapshot), UPLOAD_HISTORY_LIMIT);
        writeStored(historyKey, sanitizeHistory(finished, UPLOAD_HISTORY_LIMIT));
      }
      // Abort the lifetime before anything else can run: every in-flight hash
      // and request is canceled now, and no new request can be issued.
      lifetime.abort();
      // Close the scheduler and retire every row it knows about, including the
      // ones still waiting for a slot: nothing may start after this point. The
      // per-task retire() covers the finished rows held only by a panel (or by
      // the caller) and is what makes a held failed/canceled row refuse to
      // start after sign-out, even though it is not in any active set.
      scheduler.close();
      for (const task of Array.from(tasks)) {
        if (task && typeof task.retire === 'function') task.retire();
      }
      tasks.clear();
      // A folder plan waiting on a file must not hang: settle it as interrupted.
      const waiters = Array.from(planWaiters);
      planWaiters.clear();
      for (const settle of waiters) {
        try { settle(interruptedAbortError()); } catch { /* one bad waiter must not stop the rest */ }
      }
      if (!disposedQueue && queue && typeof queue.destroy === 'function') {
        disposedQueue = true;
        try { queue.destroy(); } catch { /* the panel is being torn down anyway */ }
      }
      return snapshot.length;
    },
  };
}
