/*
 * uploads.js — the client-side upload gestures.
 *
 * The transfer machinery (chunking, resume, dedupe, the shared scheduler whose
 * slot count is the user's 同时上传 setting) lives in upload.js and
 * upload-queue.js; folder trees in folder-upload.js. What lives here is the glue
 * app.js used to hold: the hidden file input, the "文件 / 文件夹" menu, and the
 * toasts around a batch.
 */

import { h, raw } from './dom.js';
import { request } from './api.js';
import { toast, openMenu, dialog } from './ui.js';
import { bytes, icon } from './format.js';
import { mountAllGlass } from '../ui/liquid-glass.js';
import { pickDirectoryPlan, prepareFolderFiles, uploadPlan } from './folder-upload.js';
import { sha256 } from './upload.js';
import { store, session } from './session.js';
import {
  fileFromHandle, forgetHandle, listHandles, matchSessions, receivedBytes,
  rememberHandle, resumeKey, resumeLabel,
} from './upload-resume.js';
import { runtime } from './runtime.js';

/**
 * How many files one folder plan may hand to the shared scheduler at once.
 *
 * The plan's own worker count is not the transfer limit — uploader.setLimit()
 * is, and it applies to the single scheduler every path shares. Planning six
 * files ahead is what keeps a raised limit effective for a folder that is
 * already running: the extra tasks are queued in the scheduler, so going from
 * 3 to 6 slots starts the next three immediately instead of waiting for the
 * plan to walk to them.
 */
const FOLDER_UPLOAD_SLOTS = 6;

/** The lazily created <input type=file>. One per page, kept for the session. */
export function pickFiles(uploader) {
  // The gesture belongs to the account it was started for: opening a picker
  // after a sign-out would remember handles into the next account.
  if (isRetired(uploader)) return;
  if (session.filePicker) {
    session.filePicker.click();
    return;
  }
  // The handle picker is preferred when the browser has it: the handle is the
  // only thing that survives a reload, which is what makes an interrupted
  // upload resumable instead of merely reported. Everything about it is
  // optional — a browser without it, or a permission the user declines, falls
  // through to the plain input below.
  if (typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function') {
    window.showOpenFilePicker({ multiple: true, mode: 'read' }).then(async (handles) => {
      if (isRetired(uploader)) return;
      const picked = [];
      for (const handle of handles || []) {
        // Check before every handle: the picker can return after a sign-out and
        // its getFile() can resolve after the account switched pages.
        if (isRetired(uploader)) return;
        try {
          const file = await handle.getFile();
          if (isRetired(uploader)) return;
          await rememberHandle(file, handle, undefined, uploader.userId);
          if (isRetired(uploader)) return;
          picked.push(file);
        } catch { /* a handle that cannot be read is simply skipped */ }
      }
      if (isRetired(uploader) || !picked.length) return;
      uploadFiles(uploader, picked);
    }).catch((error) => {
      if (error && error.name === 'AbortError') return; // the user cancelled
      if (isRetired(uploader)) return;
      openPlainPicker(uploader);
    });
    return;
  }
  openPlainPicker(uploader);
}

/** The fallback picker: no handles, so no cross-reload resume for these files. */
function openPlainPicker(uploader) {
  if (isRetired(uploader)) return;
  if (!session.filePicker) {
    // The listener closes over its own input, not the shared session slot: a
    // later account must never read files left on an older element, and the
    // value is cleared before any upload so the same file can be picked again.
    const input = h('input', {
      attrs: { type: 'file', multiple: 'multiple', style: 'position:fixed;left:-9999px;opacity:0', 'aria-hidden': 'true', tabindex: '-1' },
      on: { change: () => {
        const files = Array.from(input.files || []);
        input.value = '';
        if (isRetired(uploader)) return;
        if (files.length) uploadFiles(uploader, files);
      } },
    });
    session.filePicker = input;
    document.body.appendChild(input);
  }
  session.filePicker.click();
}

/**
 * The toolbar button opens a menu instead of the file dialog: a drive that can
 * only take loose files is not a drive. Both branches land in the same queue.
 */
export function pickUploadKind(uploader, anchor) {
  // The menu is a browser affordance of one account: an old closure must not
  // put a "上传文件夹" entry in front of the next account's session.
  if (isRetired(uploader)) return;
  openMenu({
    anchor,
    align: 'start',
    items: [
      { label: '上传文件', icon: 'file', onSelect: () => { if (!isRetired(uploader)) pickFiles(uploader); } },
      {
        label: '上传文件夹',
        icon: 'folder',
        onSelect: async () => {
          if (isRetired(uploader)) return;
          const target = currentParentId();
          if (target === undefined) return;
          if (isRetired(uploader)) return;
          // The picker is entered as a FACTORY, not as a resolved plan: nothing
          // is queued while the OS dialog is open, and the walk that follows
          // reports its own counts into the same preparation row.
          await uploadFolderPlan(uploader, ({ signal, onProgress }) => pickDirectoryPlan({ signal, onProgress }), target);
        },
      },
    ],
  });
}

/** The folder the upload lands in, or undefined when the route cannot take one. */
export function currentParentId() {
  const route = store.state.route;
  if (route.name !== 'drive') {
    toast('请先回到某个文件夹再上传。', { type: 'warning' });
    return undefined;
  }
  return route.folderId || null;
}

function activeSharedWorkspaceId() {
  const active = store.state.activeWorkspaceId || null;
  const own = store.state.user?.workspace?.id || null;
  return active && active !== own ? active : null;
}

/** The one cancellation shape every stage of a folder walk throws. */
function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function isAbort(error) {
  return !!(error && error.name === 'AbortError');
}

/**
 * The account lifetime signal of the uploader a gesture captured, or null.
 *
 * Every gesture here closes over the uploader it started with. That signal is
 * what makes the closure safe: once the account signs out (or switches), the
 * signal is aborted and no old continuation may write a request, a row, a toast
 * or a remembered handle into the new account.
 */
function accountSignal(uploader) {
  const signal = uploader && uploader.signal;
  return signal && typeof signal.addEventListener === 'function' ? signal : null;
}

/** True once the captured uploader was retired (sign-out or account switch). */
function isRetired(uploader) {
  return !!(uploader && (uploader.retired === true || (uploader.signal && uploader.signal.aborted)));
}

/**
 * One signal that aborts when the account dies or this gesture is cancelled.
 *
 * Native AbortSignal.any is used when present; the listener fallback keeps the
 * module working in an older browser or a test stub. Null is returned only when
 * there is nothing to listen to, which keeps the headless callers unchanged.
 */
function combineSignals(...signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    try { return AbortSignal.any(list); } catch { /* fall through to the listeners */ }
  }
  const combined = new AbortController();
  for (const signal of list) {
    if (signal.aborted) { combined.abort(); break; }
  }
  const stop = () => combined.abort();
  for (const signal of list) {
    if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', stop, { once: true });
  }
  return combined.signal;
}

/**
 * Repaints the shell after a walk, swallowing a failure: the caller is already
 * on the error or cancel path and must not be derailed by a refresh.
 */
async function refreshQuietly() {
  try { await runtime.refreshData(); } catch { /* the toast is the report */ }
}

/** "1.2 MB" of hashed bytes, or '' when there is nothing honest to show yet. */
function hashBytesLabel(hashed, total) {
  if (!(Number(total) > 0)) return '';
  return bytes(hashed) + ' / ' + bytes(total);
}

/**
 * Creates the folder skeleton first, then streams every file into it.
 *
 * `planOrFactory` is either a plan (`{ name, dirs, files }`) or a factory
 * `({ signal, onProgress }) => plan|null`. The factory shape exists because the
 * scan can outlive the picker: a directory walk reports `stage: 'scan'` counts
 * as it goes, so the row can name real numbers from the first folder instead of
 * appearing once the whole tree has been read. Nothing is queued while the OS
 * dialog is open — the factory is the thing that opens it.
 */
export async function uploadFolderPlan(uploader, planOrFactory, parentId) {
  if (isRetired(uploader)) return;
  try {
    return await mergeFolderPlan(uploader, planOrFactory, parentId);
  } catch (error) {
    // A retired account gets no report at all: the rows and the refresh belong
    // to a session that no longer exists, and the toast would surface in the
    // next account's page.
    if (isRetired(uploader)) return;
    if (isAbort(error)) {
      toast('已取消这次上传。', { type: 'info', timeout: 2400 });
      await refreshQuietly();
      return;
    }
    toast('文件夹检查未完成，请稍后重新上传。', { type: 'warning', detail: error.message });
    await refreshQuietly();
  }
}

/**
 * The preparation row for one batch, plus the cancel request that owns it.
 *
 * The row is created LAZILY: opening the OS folder picker must not put a task
 * in the queue, so the controller exists from the start but the row appears
 * only when there is something real to say (the first folder the scan reports,
 * or the plan once it resolves). Patches that arrive before that are buffered,
 * so the row opens already showing the true count instead of 0.
 *
 * Each batch gets its own AbortController: cancelling one folder walk must not
 * touch a transfer, a second walk or the scheduler. `cancelDialog` is how the
 * conflict question is dismissed when the row is cancelled while it is open —
 * without it the dialog would outlive the walk that asked the question and the
 * next answer would land on a batch that no longer exists.
 */
function openPreparation(uploader) {
  const controller = new AbortController();
  // The walk is cancelled by its own row OR by the account that started it. The
  // combined signal is what every request and stage listener receives, so a
  // sign-out stops the walk exactly like the row's cancel button does.
  const signal = combineSignals(controller.signal, accountSignal(uploader)) || controller.signal;
  let cancelDialog = null;
  let preparation = null;
  let entered = false;
  let pending = null;
  const onCancel = () => {
    // Take the dialog's close handle BEFORE aborting: the abort listener inside
    // the question settles it and clears the handle, so reading it afterwards
    // would find null and skip the close.
    const close = cancelDialog;
    cancelDialog = null;
    controller.abort();
    if (close) {
      try { close(); } catch { /* a dialog that is already gone */ }
    }
  };
  const noopRow = { update() {}, end() {}, cancel() { return false; } };
  const handle = {
    signal,
    get aborted() { return signal.aborted || controller.signal.aborted || isRetired(uploader); },
    /**
     * Creates the row on first use. `name`/`count` are only read the first time;
     * later calls keep the row's identity so a scan cannot rename the batch.
     */
    ensure(name, count) {
      // A walk that already finished never resurrects its row: the buffer is
      // dropped instead, so a late report cannot reopen a settled batch.
      if (entered) return null;
      if (handle.aborted) return null;
      if (preparation) return preparation;
      const label = String(name || '文件夹');
      const total = Math.max(0, Math.floor(Number(count) || 0));
      preparation = uploader && typeof uploader.beginPreparation === 'function'
        ? uploader.beginPreparation(label, total, { onCancel })
        : Object.assign({}, noopRow, { name: label, count: total });
      if (pending) {
        const patch = pending;
        pending = null;
        preparation.update(patch);
      }
      return preparation;
    },
    /** Registers the open conflict dialog so a cancel can close it. */
    setDialog(close) { cancelDialog = close; },
    clearDialog(close) { if (!close || cancelDialog === close) cancelDialog = null; },
    update(patch) {
      if (!patch || entered || handle.aborted) return;
      if (!preparation) {
        pending = Object.assign({}, pending || {}, patch);
        return;
      }
      preparation.update(patch);
    },
    /** The first real file owns the panel from here on: the row steps aside. */
    finish() {
      if (entered) return;
      entered = true;
      pending = null;
      if (preparation) preparation.end();
    },
  };
  return handle;
}

/**
 * Turns a stage report from uploadPlan/prepareFolderFiles/pickDirectoryPlan
 * into the row's sentence, count and honest progress.
 *
 * Only a real total becomes a percentage. A scan has none (no entry API reports
 * how many files are left), so it reports `progress: null` — the indeterminate
 * bar — while still showing the real N it has counted. Hashing reports both the
 * file count and the bytes actually read, because one 900 MB file would
 * otherwise sit at the same percentage for minutes.
 */
function presentProgress(state) {
  const patch = { detail: '', progress: null };
  if (!state) return patch;
  if (state.stage === 'scan') {
    const files = Math.max(0, Number(state.files) || 0);
    const dirs = Math.max(0, Number(state.dirs) || 0);
    patch.count = files;
    const where = state.name ? '正在读取“' + state.name + '”' : '正在读取所选文件夹';
    patch.detail = where + ' · 已找到 ' + files + ' 个文件、' + dirs + ' 个文件夹';
    patch.progress = null;
    return patch;
  }
  if (state.stage === 'layout') {
    const done = Math.max(0, Number(state.done) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    patch.detail = '核对目录 ' + done + '/' + total + ' · 只读检查，尚未创建文件夹';
    patch.progress = total ? Math.min(1, done / total) : null;
    return patch;
  }
  if (state.stage === 'directories') {
    const done = Math.max(0, Number(state.done) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    // Only missing folders are ever created, and only after the decision: this
    // is the mutating stage, unlike the read-only `layout` check above.
    patch.detail = '正在创建缺失目录 ' + done + '/' + total;
    patch.progress = total ? Math.min(1, done / total) : null;
    return patch;
  }
  if (state.stage === 'metadata') {
    const done = Math.max(0, Number(state.done) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    patch.detail = '正在核对 ' + done + '/' + total + ' 个目标目录中的同名文件';
    patch.progress = total ? Math.min(1, done / total) : null;
    return patch;
  }
  if (state.stage === 'file-metadata') {
    // Per-file exact lookups, unlike the directory pass above: this one counts
    // files that were really checked, so the percentage is honest as it moves.
    const done = Math.max(0, Number(state.done) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    patch.detail = '正在核对 ' + done + '/' + total + ' 个文件是否已在云端';
    patch.progress = total ? Math.min(1, done / total) : null;
    return patch;
  }
  if (state.stage === 'files') {
    const done = Math.max(0, Number(state.done) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    const hashed = Math.max(0, Number(state.hashedBytes) || 0);
    const hashTotal = Math.max(0, Number(state.hashTotalBytes) || 0);
    const byteText = hashBytesLabel(hashed, hashTotal);
    patch.detail = '正在校验文件内容 ' + done + '/' + total + (byteText ? ' · 已校验 ' + byteText : '');
    // Bytes are the finer, more honest measure — one 900 MB file would hold a
    // file-count bar at 0% for its whole read. With no byte total there is no
    // percentage to draw, so the row stays indeterminate.
    patch.progress = hashTotal > 0 ? Math.min(1, hashed / hashTotal) : null;
    return patch;
  }
  if (state.stage === 'transfer') {
    // The transfer stage counts FILES, not bytes: a per-file outcome is what the
    // row can promise honestly, so no byte claim is made here. `phase` is the
    // optional hint queue.js uses to keep this row in charge of the transfer.
    const done = Math.max(0, Number(state.done) || 0);
    const total = Math.max(0, Number(state.total) || 0);
    const uploaded = Math.max(0, Number(state.uploaded) || 0);
    const skipped = Math.max(0, Number(state.skipped) || 0);
    const failed = Math.max(0, Number(state.failed) || 0);
    patch.phase = 'transfer';
    patch.detail = '已处理 ' + done + '/' + total + ' · ' + uploaded + ' 个已上传 · ' + skipped + ' 个已跳过'
      + (failed ? ' · ' + failed + ' 个失败' : '');
    patch.progress = total ? Math.min(1, done / total) : null;
    return patch;
  }
  return patch;
}

/** The most lookups one merge-children request may carry. */
const LOOKUP_BATCH = 256;

/**
 * Uses one server folder's subtree manifest when — and only when — it can
 * replace the per-directory listings honestly.
 *
 * A folder merge that is about to reuse an existing root only needs to know
 * what is already below it. The manifest answers that in one request, empty
 * directories included. `complete: false` means the server refused to describe
 * the whole tree (it caps the walk), and a partial answer must never be used:
 * it reads as "these files are gone", so the caller keeps the targeted walk.
 * A shape that is not the documented one at all is the same answer.
 */
async function readMergeManifest(root, signal) {
  if (!root || root.kind !== 'folder' || !root.id) return null;
  const payload = await request('/nodes/' + encodeURIComponent(root.id) + '/merge-manifest', { signal, timeoutMs: 20_000 });
  if (!payload || payload.complete !== true || !Array.isArray(payload.nodes)) return null;
  return payload.nodes.filter((node) => node && node.id && node.kind);
}

/**
 * Why one lookup could not be answered by the exact-children route.
 *
 * A missing route (404/405) is the old-server answer and the ONLY network
 * failure that unlocks the per-directory listing fallback. Everything else — a
 * 500, a dead connection, an abort — is a failure of this merge, never proof
 * that nothing matches, so it propagates.
 */
function lookupUnsupported(error) {
  if (!error) return false;
  return error.status === 404 || error.status === 405;
}

/**
 * The POST body of one exact lookup: parent + name + kind, nothing else.
 * A null parentId is the drive root and is sent as-is by the server contract.
 */
function lookupBody(lookups) {
  return { lookups: lookups.map((lookup) => ({
    parentId: lookup.parentId || null,
    name: lookup.name,
    kind: lookup.kind,
  })) };
}

/** How many names one index of a directory bucket may hold before it is dropped. */
const LOCAL_INDEX_LIMIT = 200000;

/**
 * The one name normalization every lookup uses: trimmed, inner whitespace
 * collapsed. A request and its answer must be compared after this, never raw.
 */
function normalizeName(name) {
  return String(name === undefined || name === null ? '' : name).trim().replace(/\s+/g, ' ');
}

/** A stable Map key for an absent parent: the drive root. */
function bucketKey(parentId) {
  return parentId || 'root';
}

/**
 * name -> node for one bucket, built once and reused.
 *
 * Keyed by the bucket ARRAY (plus its length, so a push of a just-created folder
 * into an existing bucket invalidates it) in a WeakMap: a single manifest bucket
 * with thousands of names is indexed in one pass, not scanned once per lookup.
 * The key is `kind + '\u0000' + name`, so a file and a folder of the same name
 * stay distinct, and the first node in listing order wins — exactly what the
 * old `find` did.
 */
const localIndexes = new WeakMap();
function localIndex(bucket) {
  if (!Array.isArray(bucket)) return null;
  const cached = localIndexes.get(bucket);
  if (cached && cached.length === bucket.length) return cached.byKey;
  const byKey = new Map();
  let added = 0;
  for (const node of bucket) {
    if (!node || typeof node !== 'object' || typeof node.name !== 'string') continue;
    if (node.kind !== 'file' && node.kind !== 'folder') continue;
    const key = node.kind + '\u0000' + normalizeName(node.name);
    if (byKey.has(key)) continue;
    byKey.set(key, node);
    added += 1;
    // An unbounded cache of a pathological bucket is worse than a rescan: stop
    // before it can grow without limit, and let this lookup miss the tail.
    if (added > LOCAL_INDEX_LIMIT) break;
  }
  localIndexes.set(bucket, { length: bucket.length, byKey });
  return byKey;
}

/** The node one complete bucket already holds for kind+name, or null. */
function bucketNode(bucket, name, kind) {
  const byKey = localIndex(bucket);
  if (!byKey) return null;
  return byKey.get(kind + '\u0000' + normalizeName(name)) || null;
}

/**
 * Why one answer from the exact-children route is not the documented envelope.
 *
 * A non-array, a length that does not match the request, or an entry that is
 * neither null nor a well-formed compact node of the requested kind/name/parent
 * is a protocol failure. Such a payload must never be read as "these names are
 * absent": that would hide existing files, so the caller falls back to a safe
 * full listing for the batch and never asks the route again.
 */
function lookupMalformed(detail) {
  const error = new Error('同名查询返回的数据不完整：' + detail);
  error.code = 'MALFORMED_LOOKUP';
  return error;
}

/**
 * Turns one server `matches` array into per-lookup results, or throws.
 *
 * Position IS the alignment: `matches[i]` belongs to `lookups[i]`. A non-null
 * entry must carry a real id and agree with its request on kind, name and
 * parentId (after normalization) — anything else is an invalid envelope, not a
 * missing file. Fields beyond those four are trusted as-is.
 */
function alignMatches(lookups, matches) {
  if (!Array.isArray(matches)) throw lookupMalformed('matches 不是数组');
  if (matches.length !== lookups.length) {
    throw lookupMalformed('期望 ' + lookups.length + ' 项，实际 ' + matches.length + ' 项');
  }
  return lookups.map((lookup, index) => {
    const node = matches[index];
    if (node === null) return null;
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw lookupMalformed('第 ' + (index + 1) + ' 项不是节点');
    }
    if (node.id === undefined || node.id === null || node.id === '') {
      throw lookupMalformed('第 ' + (index + 1) + ' 项缺少 id');
    }
    if (node.kind !== lookup.kind) throw lookupMalformed('第 ' + (index + 1) + ' 项的 kind 不符');
    if (normalizeName(node.name) !== normalizeName(lookup.name)) {
      throw lookupMalformed('第 ' + (index + 1) + ' 项的 name 不符');
    }
    if (bucketKey(node.parentId) !== bucketKey(lookup.parentId)) {
      throw lookupMalformed('第 ' + (index + 1) + ' 项的 parentId 不符');
    }
    return node;
  });
}

/**
 * Indexes a manifest by parentId, so one lookup fills one directory bucket.
 *
 * Every folder in the manifest also gets a bucket of its own, even when it has
 * no children: an existing EMPTY folder must be found by the createFolder check,
 * not listed again. Files and folders land in their parent's bucket exactly as
 * the listing route would return them.
 */
function manifestDirectories(nodes) {
  const directories = new Map();
  for (const node of nodes) {
    const key = node.parentId || 'root';
    if (!directories.has(key)) directories.set(key, []);
    directories.get(key).push(node);
    if (node.kind === 'folder' && node.id && !directories.has(node.id)) directories.set(node.id, []);
  }
  return directories;
}

/**
 * The root folder's name from a scan report, or '' when this report cannot
 * prove one.
 *
 * Both pickers start one level above the chosen folder, so the FIRST directory
 * a scan reports is the picked folder itself: `dirs === 1` is what makes the
 * name trustworthy. Every later entry is a child and must never rename the
 * batch — which is why the row is not created until this returns a name.
 */
function scanLabel(state) {
  if (Math.max(0, Number(state.dirs) || 0) !== 1) return '';
  return state.name ? String(state.name) : '';
}

async function mergeFolderPlan(uploader, planOrFactory, parentId) {
  const isFactory = typeof planOrFactory === 'function';
  // No row yet: the OS dialog may still be open, and an open picker is not a
  // task. The row is born at the first scan report that can name the batch (the
  // handle and entry walks name it with their root folder), or from the plan
  // itself when the picker could only hand back a flat FileList.
  const prep = openPreparation(uploader);
  let plan = null;
  let summary = null;
  // The last `transfer` report, kept only to say something true on a cancel:
  // files that were already uploaded stay uploaded, and that is worth naming.
  let lastTransfer = null;
  const cancelNotice = () => {
    const detail = lastTransfer && Math.max(0, Number(lastTransfer.uploaded) || 0) > 0
      ? '已完成的 ' + Math.max(0, Number(lastTransfer.uploaded) || 0) + ' 个文件已保留。'
      : undefined;
    toast('已取消这次上传。', { type: 'info', timeout: 2400, detail });
  };
  const report = (state) => {
    if (!state) return;
    // A report that arrives after retirement must not reopen a row, advance a
    // count or draw an indeterminate bar into a page that has moved on.
    if (isRetired(uploader) || prep.aborted) return;
    const patch = presentProgress(state);
    if (state.stage === 'transfer') lastTransfer = state;
    // A scan names the batch with its root folder, so the row can appear the
    // moment one directory has been counted. Earlier reports only buffer.
    if (state.stage === 'scan') {
      const label = scanLabel(state);
      if (label) prep.ensure(label, patch.count);
    }
    prep.update(patch);
  };
  const directories = new Map();
  // The exact-children route, once this plan has proven the server has it. A
  // plan that met a 404/405, or answered with an envelope that could not be
  // trusted, never asks again: every later lookup goes straight to the
  // per-directory listing fallback, which an old server can always answer.
  let lookupRoute = true;
  const wsId = !parentId ? activeSharedWorkspaceId() : null;
  const markLookupUnavailable = () => { lookupRoute = false; };
  /**
   * The ordinary per-directory read, shared with prepareFolderFiles.
   *
   * Returns this plan's bucket when it already has one; `options.live` forces a
   * fresh read. Every bucket in this Map is a COMPLETE snapshot of its parent —
   * a complete merge manifest, a full legacy listing, or a folder this plan just
   * created (empty) — so a name absent from one is honestly absent.
   */
  const readForLookup = async (targetParent, options = {}) => {
    const key = bucketKey(targetParent);
    const fresh = options.live === true;
    let bucket = directories.get(key);
    if (fresh || !bucket) {
      const wsQuery = wsId && key === 'root' ? '&workspace=' + encodeURIComponent(wsId) : '';
      const live = await request('/nodes?parentId=' + encodeURIComponent(key) + wsQuery, { signal: prep.signal, timeoutMs: 20_000 });
      if (isRetired(uploader) || prep.aborted) throw abortError();
      bucket = Array.isArray(live.nodes) ? live.nodes : [];
      directories.set(key, bucket);
    }
    return bucket;
  };

  /**
   * The original per-directory fallback, for a route that is unavailable.
   *
   * Reads are cached per plan, so one answer serves every lookup in that
   * directory; a name that is absent from a complete listing stays absent. Two
   * names in the same directory therefore cost one request, not two. Every
   * answered item counts as settled — a miss is an answer too — and the report
   * fires per directory/item while the fallback is still awaiting.
   */
  const listLookups = async (batch, results, options = {}, onSettled) => {
    let answered = 0;
    for (const item of batch) {
      if (isRetired(uploader) || prep.aborted) throw abortError();
      const bucket = await readForLookup(item.lookup.parentId || null, options);
      if (isRetired(uploader) || prep.aborted) throw abortError();
      results[item.index] = bucketNode(bucket, item.lookup.name, item.lookup.kind);
      answered += 1;
      if (onSettled) onSettled(answered);
    }
    return answered;
  };

  /**
   * Exact children for one batch, never more than LOOKUP_BATCH at a time.
   *
   * Resolves one aligned entry per lookup. A known `directories` bucket answers
   * both ways locally — a hit IS the node, and a miss in a complete bucket is a
   * real absence — so a plan that already holds the snapshot settles the whole
   * batch without a request. Only the remainder goes to the server, in
   * sequential batches of at most LOOKUP_BATCH.
   *
   * Progress counts settled ITEMS, misses included, because a percentage must
   * say how many names were really answered, not how many were found. It fires
   * once after the local pass and once after every fully answered batch (or per
   * directory/item while a legacy listing fallback is still working), never
   * after an abort and never after cancellation.
   */
  const lookupChildren = async (lookups, options = {}) => {
    const opts = options || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    // `live` is the createFolder 409 probe: the conflict just proved a snapshot
    // wrong, so no cached bucket may answer it.
    const live = opts.live === true;
    const list = Array.isArray(lookups) ? lookups : [];
    const normalized = list.map((lookup) => {
      if (!lookup || (lookup.kind !== 'file' && lookup.kind !== 'folder')) return null;
      const name = normalizeName(lookup.name);
      if (!name) return null;
      return { parentId: lookup.parentId || null, name, kind: lookup.kind };
    });
    const results = new Array(list.length).fill(null);
    const pending = [];
    let settled = 0;
    for (let index = 0; index < normalized.length; index += 1) {
      const lookup = normalized[index];
      // An unusable request item has no answer to ask for; it settles at null so
      // the caller's one-per-item alignment still holds.
      if (!lookup) { settled += 1; continue; }
      const bucket = live ? null : directories.get(bucketKey(lookup.parentId));
      if (!bucket) { pending.push({ index, lookup }); continue; }
      results[index] = bucketNode(bucket, lookup.name, lookup.kind);
      settled += 1;
    }
    const reportProgress = () => {
      if (!onProgress) return;
      try { onProgress(settled, list.length); } catch { /* a broken listener */ }
    };
    reportProgress();
    if (!pending.length) return results;

    /**
     * Safe full-listing fallback for one batch: the route is unavailable from
     * here on, and every item is answered from a complete directory listing.
     */
    const fallback = async (batch) => {
      markLookupUnavailable();
      return listLookups(batch, results, live ? { live: true } : undefined, (answered) => {
        settled += 1;
        reportProgress();
      });
    };

    for (let start = 0; start < pending.length; start += LOOKUP_BATCH) {
      if (isRetired(uploader) || prep.aborted) throw abortError();
      const batch = pending.slice(start, start + LOOKUP_BATCH);
      // A route already proven unavailable is never asked again: the full
      // listing answers the batch directly.
      if (!lookupRoute) {
        await fallback(batch);
        continue;
      }
      let payload;
      try {
        const body = lookupBody(batch.map((item) => item.lookup));
        if (wsId && body && typeof body === 'object' && !Array.isArray(body)) {
          body.workspaceId = wsId;
        }
        payload = await request('/nodes/merge-children', {
          method: 'POST',
          body,
          signal: prep.signal,
          timeoutMs: 20_000,
        });
      } catch (error) {
        // Abort is never a fallback: it must not read or mutate anything else.
        if (isRetired(uploader) || isAbort(error) || prep.aborted) throw abortError();
        // Anything but a missing route propagates: a 500 or a dead connection is
        // a failure of this merge, not proof that nothing matches.
        if (!lookupUnsupported(error)) throw error;
        await fallback(batch);
        continue;
      }
      if (isRetired(uploader) || prep.aborted) throw abortError();
      let aligned;
      try {
        // A payload that is not the documented, complete envelope is treated as
        // a route that cannot answer honestly: full listing for this batch.
        aligned = alignMatches(batch.map((item) => item.lookup), payload && payload.matches);
      } catch (error) {
        if (isAbort(error) || isRetired(uploader) || prep.aborted) throw abortError();
        if (error && error.code === 'MALFORMED_LOOKUP') {
          await fallback(batch);
          continue;
        }
        throw error;
      }
      for (let i = 0; i < batch.length; i += 1) results[batch[i].index] = aligned[i] || null;
      // One valid network result answers the whole batch, so it settles it in
      // one step: this is what makes the row's counts match the request batch.
      settled += batch.length;
      reportProgress();
    }
    return results;
  };
  /** One exact lookup with the plan's own rules: local buckets first, then batches. */
  const lookupOne = async (targetParent, name, kind, options = {}) => {
    const results = await lookupChildren([{ parentId: targetParent || null, name, kind }], options);
    return results[0] || null;
  };
  try {
    if (isFactory) {
      plan = await planOrFactory({ signal: prep.signal, onProgress: report });
    } else {
      plan = planOrFactory;
    }
    if (isRetired(uploader)) return;
    if (prep.aborted) throw abortError();
    if (!plan) {
      // Cancelled at the OS picker: no row was created, and an empty toast
      // would be a lie about a folder the user never chose.
      prep.finish();
      return;
    }
    if (!plan.files.length && plan.dirs.size <= 1) {
      if (isRetired(uploader) || prep.aborted) return;
      toast('这个文件夹是空的，没有可上传的内容。', { type: 'info' });
      prep.finish();
      return;
    }
    const label = plan.name || '文件夹';
    const total = plan.files.length;
    prep.ensure(label, total);
    prep.update({ count: total, detail: '共 ' + total + ' 个文件，正在准备上传', progress: null });

    // The plan's single top-level folder may already exist under the parent.
    // One exact lookup answers that — no listing of the parent, so a current
    // server is never asked for a directory page just to find one name. When the
    // root is found, its merge manifest can describe the whole subtree in one
    // more request, which turns the per-directory listings below into a map
    // lookup. A manifest the server caps (complete:false) is never used, so an
    // oversized tree keeps the honest per-directory walk.
    const topLevel = [...plan.dirs].filter((path) => path && !path.includes('/'));
    const rootDir = topLevel.length === 1 ? topLevel[0] : '';
    const rootName = rootDir ? rootDir.trim().replace(/\s+/g, ' ') : '';
    if (rootName) {
      prep.update({ detail: '正在核对已存在的“' + rootName + '”文件夹', progress: null });
      let root = await lookupOne(parentId, rootName, 'folder');
      if (isRetired(uploader) || prep.aborted) throw abortError();
      if (root) {
        try {
          const nodes = await readMergeManifest(root, prep.signal);
          if (isRetired(uploader) || prep.aborted) throw abortError();
          if (nodes) {
            // A capped manifest returns null above, which keeps the targeted walk;
            // it must never be mistaken for "the folder is empty".
            const fromManifest = manifestDirectories(nodes);
            for (const [key, list] of fromManifest) {
              if (!directories.has(key)) directories.set(key, list);
            }
            // An existing EMPTY root has no child row, so it needs its bucket
            // seeded explicitly: otherwise the preflight would look it up again.
            if (!directories.has(root.id)) directories.set(root.id, []);
          }
        } catch (error) {
          // A manifest is an optimisation: no route, an old server, a network
          // blip or a cancelled request all leave the exact lookup in charge.
          if (isRetired(uploader) || isAbort(error) || prep.aborted) throw abortError();
        }
      }
    }
    if (isRetired(uploader) || prep.aborted) throw abortError();

    summary = await uploadPlan(plan, {
      parentId,
      signal: prep.signal,
      onProgress: report,
      // Read-only: the bulk form of the directory preflight. It is the plan's own
      // lookupChildren, so a complete manifest/listing bucket answers locally and
      // only the remainder costs one batched request — never a listing of a parent
      // just to resolve one child. Nothing is mutated here; the first mkdir happens
      // only after the file comparison and the user's decision, which is what keeps
      // a cancel from leaving folders behind.
      lookupChildren: (lookups, options) => lookupChildren(lookups, options),
      createFolder: async (targetParent, name) => {
        if (isRetired(uploader) || prep.aborted) throw abortError();
        const cleanName = normalizeName(name);
        // The read-only preflight already resolved every existing folder from a
        // cached bucket; only a genuine cache hit is refused here, without a
        // network read before the POST. A cache that says "absent" is not proof:
        // the server's own 409 below is, and that one is re-checked live.
        const knownBucket = directories.get(bucketKey(targetParent));
        const knownFolder = knownBucket ? bucketNode(knownBucket, cleanName, 'folder') : null;
        if (knownFolder) {
          const conflict = new Error('exists');
          conflict.status = 409;
          conflict.existing = knownFolder;
          throw conflict;
        }
        try {
          // The folder request is the first mutating call of the walk: it
          // carries the combined signal so a cancel cannot leave a half-created
          // tree, and only a response naming the created node is accepted.
          const payload = await request('/nodes', {
            method: 'POST',
            body: {
              name: cleanName,
              kind: 'folder',
              parentId: targetParent || undefined,
              ...(!targetParent && activeSharedWorkspaceId() ? { workspaceId: activeSharedWorkspaceId() } : {}),
            },
            signal: prep.signal,
            timeoutMs: 20_000,
          });
          const created = payload && payload.node;
          if (isRetired(uploader) || prep.aborted) throw abortError();
          if (!created) {
            const missing = new Error('文件夹创建没有返回节点');
            missing.status = 502;
            throw missing;
          }
          // The real node is what the rest of THIS plan must see: a folder the
          // preflight missed is now known, so a later lookup is a cache hit. The
          // index notices the push through the bucket's length.
          const bucket = directories.get(bucketKey(targetParent));
          if (bucket) bucket.push(created);
          // A folder created under its own path gets an empty bucket: its
          // children cannot exist yet, so a lookup of any name in it is honestly
          // absent and needs no request.
          if (created.id && !directories.has(created.id)) directories.set(created.id, []);
          return created;
        } catch (error) {
          if (isRetired(uploader) || prep.aborted) throw abortError();
          // Mirror what the server says: a same-named folder is reusable, not
          // fatal. The 409 proves the snapshot right here is stale (a bucket said
          // absent), so the answer must come from a FRESH exact lookup, never
          // from the plan's cache — and only a FOLDER is reusable.
          if (error && error.status === 409) {
            const existing = await lookupOne(targetParent, cleanName, 'folder', { live: true });
            if (isRetired(uploader) || prep.aborted) throw abortError();
            if (existing && existing.kind === 'folder') {
              const conflict = new Error('exists');
              conflict.status = 409;
              conflict.existing = existing;
              throw conflict;
            }
          }
          throw error;
        }
      },
      // Six files queued ahead of the shared scheduler, one per possible slot:
      // the scheduler itself decides how many of them transfer, so this number
      // only has to be big enough to keep every slot fed — including after the
      // user raises the limit while this folder is still uploading. It used to
      // be 1, which made a folder upload a strict relay of single requests.
      concurrency: FOLDER_UPLOAD_SLOTS,
      prepareFiles: async (entries) => {
        prep.update({ count: entries.length, detail: '正在比对文件内容和变更 · 共 ' + entries.length + ' 个文件', progress: null });
        const prepared = await prepareFolderFiles(entries, {
          // The walk's own abort AND the account's lifetime, so a sign-out stops
          // hashing and comparison instead of leaving them to finish silently.
          signal: combineSignals(prep.signal, accountSignal(uploader)) || prep.signal,
          onProgress: report,
          // The legacy listing walk, for a hook-less path only. Every bucket this
          // plan holds is already a complete snapshot; the hook below is what the
          // compare uses.
          listFiles: (targetParent) => readForLookup(targetParent),
          // Exact file lookups: known manifest/listing buckets answer locally, the
          // rest go out in sequential batches of at most LOOKUP_BATCH, so a current
          // server is never asked for a whole directory page per destination.
          lookupChildren,
          hashFile: (file, options) => sha256(file, options),
          chooseConflict: (count) => {
            prep.update({ detail: '有 ' + count + ' 个文件需要确认如何处理', progress: null });
            return askConflictStrategy(count, true, {
              signal: combineSignals(prep.signal, accountSignal(uploader)),
              onOpen: (close) => prep.setDialog(close),
              onSettled: (close) => prep.clearDialog(close),
            });
          },
        });
        if (isRetired(uploader) || prep.aborted) throw abortError();
        if (prepared) prep.update({ detail: '准备完成，共 ' + prepared.length + ' 个文件，开始上传', progress: null });
        return prepared;
      },
      uploadFile: (file, targetParent, options) => {
        if (isRetired(uploader) || prep.aborted) throw abortError();
        // The row stays in charge of the whole batch, transfer included: the
        // preparation row is NOT ended here. `prep.signal` rides along as the
        // fifth argument so this one file's abort is isolated — enqueueAndWait
        // implements that — while the row and its cancel keep owning the batch
        // until the finally below settles it.
        const wsId = !targetParent ? activeSharedWorkspaceId() : null;
        return uploader.enqueueAndWait(file, targetParent, options.onConflict, { ...options, ...(wsId ? { workspaceId: wsId } : {}) }, prep.signal);
      },
    });
    if (isRetired(uploader)) {
      prep.finish();
      return;
    }
    if (summary.canceled || prep.aborted) {
      prep.finish();
      cancelNotice();
      await refreshQuietly();
      return;
    }
    const failed = summary.total - summary.uploaded - summary.skipped;
    const detail = summary.skipped ? '已跳过 ' + summary.skipped + ' 个文件（其中 ' + summary.unchanged + ' 个内容未变，无需重传）。' : undefined;
    // The transfer is already settled: a shell refresh that fails must not turn
    // a successful merge into an error report.
    try { await runtime.refreshData(); } catch { /* the toast below reports the transfer */ }
    if (isRetired(uploader) || prep.aborted) {
      prep.finish();
      return;
    }
    if (failed || summary.failedFolders) {
      toast('已上传 ' + summary.uploaded + ' 个文件，' + failed + ' 个文件、' + summary.failedFolders + ' 个文件夹未完成', { type: 'warning', detail });
    } else {
      toast('“' + label + '”已合并：上传 ' + summary.uploaded + ' 个文件，跳过 ' + summary.skipped + ' 个文件', { type: 'success', detail });
    }
    if (plan.name) {
      // The refresh just changed the tree, so this is the only way to learn the
      // new root's id. One exact lookup on the plan's signal — an old server is
      // answered by the cached listing fallback — and never a listing of the
      // parent on a current one. Expansion is a convenience: a failed lookup, a
      // broken tree payload or an unavailable route leaves the tree as it is and
      // must never surface as a failed upload after the files are already there.
      try {
        const rootNode = await lookupOne(parentId, plan.name, 'folder');
        if (isRetired(uploader) || prep.aborted) {
          prep.finish();
          return;
        }
        if (rootNode) {
          store.state.expanded.add(rootNode.id);
          runtime.renderShell();
        }
      } catch { /* optional browsing metadata: the transfer is what matters */ }
    }
  } catch (error) {
    if (isRetired(uploader)) {
      prep.finish();
      return;
    }
    if (isAbort(error) || prep.aborted) {
      prep.finish();
      cancelNotice();
      await refreshQuietly();
      return;
    }
    throw error;
  } finally {
    // Covers the error path, the canceled plan and a tree where every file was
    // skipped or blocked: the row never outlives the walk that owns it.
    prep.finish();
  }
}


/**
 * Names already taken in one folder, as a Set.
 *
 * Only live files are compared: a same-named FOLDER is a different thing the
 * server will happily coexist with, and a trashed file is not in the way. The
 * index answers this synchronously — no request, so the conflict check cannot
 * delay the drop or the picker.
 */
export function existingFileNames(index, parentId) {
  const names = new Set();
  for (const name of existingFilesIn(index, parentId).keys()) names.add(name);
  return names;
}

/** name -> node for the live files of one folder (last one wins, as a Set would). */
export function existingFilesIn(index, parentId) {
  const files = new Map();
  const children = (index && index.children && index.children.get(parentId || 'root')) || [];
  for (const node of children) {
    if (node && node.kind === 'file' && typeof node.name === 'string') files.set(node.name, node);
  }
  return files;
}

/** The names of the picked files that collide with something already there. */
export function conflictingNames(existing, files) {
  const taken = new Set();
  for (const file of Array.from(files || [])) {
    if (file && existing.has(file.name)) taken.add(file.name);
  }
  return taken;
}

const CONFLICT_CHOICES = [
  { value: 'overwrite', label: '替换（保留历史版本）', hint: '新文件成为当前版本，旧内容仍可在“历史版本”中恢复。' },
  { value: 'rename', label: '保留两者（自动重命名）', hint: '新文件改名为“名称 (1)”这样的形式，两份都留下。' },
  { value: 'skip', label: '跳过同名', hint: '同名文件保持原样，不写入这次上传。' },
];

/**
 * Asks what should happen to same-named files, and resolves to the strategy.
 *
 * A single choice for the whole batch is the default because the alternative —
 * one decision per file — makes dropping ten photos an interrogation. The
 * checkbox is there for the batch that is genuinely mixed.
 * Resolves null when the dialog is dismissed, which cancels the upload rather
 * than silently picking overwrite.
 *
 * `{ signal, onOpen, onSettled }` is how a folder walk owns the question: the
 * signal closes the dialog when the preparation row is cancelled (resolving
 * null — exactly what the 取消上传 button does), and the callbacks hand the
 * caller a way to close it that does not require holding the whole options
 * bag. Both fire once; a dialog the user closed first stays closed.
 */
function askConflictStrategy(count, folderMerge = false, options = {}) {
  const opts = options || {};
  return new Promise((resolve) => {
    let settled = false;
    let closeDialog = () => {};
    let detachAbort = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (detachAbort) { detachAbort(); detachAbort = null; }
      if (typeof opts.onSettled === 'function') {
        try { opts.onSettled(closeDialog); } catch { /* a broken listener must not strand the promise */ }
      }
      resolve(value);
    };
    const name = 'mdrive-upload-conflict';
    const radios = CONFLICT_CHOICES.map((choice, index) => h('input', {
      class: 'visually-hidden',
      attrs: { type: 'radio', name, value: choice.value, id: name + '-' + choice.value },
      checked: index === 0,
    }));
    const choiceRows = CONFLICT_CHOICES.map((choice, index) => {
      const row = h('label', {
        class: 'ios-choice-row' + (index === 0 ? ' is-selected' : ''),
        attrs: { for: name + '-' + choice.value },
      },
      radios[index],
      h('span', { class: 'ios-choice-copy' },
        h('b', { text: choice.label }),
        h('small', { text: choice.hint }),
      ),
      h('span', { class: 'ios-choice-check', 'aria-hidden': 'true' }, raw(icon('check', 15))));
      radios[index].addEventListener('change', () => {
        choiceRows.forEach((r, idx) => r.classList.toggle('is-selected', idx === index));
      });
      return row;
    });
    const body = h('div', { class: 'field' },
      h('p', { class: 'muted', text: folderMerge
        ? '文件夹中有 ' + count + ' 个同名文件内容不同或无法核对，请选择处理方式。内容未变的文件会自动跳过，云端独有文件会保留。'
        : '当前文件夹里已有 ' + count + ' 个同名的文件，请选择这次上传的处理方式。' }),
      h('div', { class: 'ios-choice-group', attrs: { role: 'radiogroup', 'aria-label': '同名文件处理方式' } }, ...choiceRows),
    );
    const forAll = h('input', { class: 'visually-hidden', attrs: { type: 'checkbox' }, checked: true });
    const forAllSwitch = h('button', {
      type: 'button',
      class: 'lg-switch',
      role: 'switch',
      'aria-checked': 'true',
      'aria-label': '对本批全部 ' + count + ' 个文件使用此选择',
      on: {
        click: () => {
          forAll.checked = !forAll.checked;
          forAllSwitch.setAttribute('aria-checked', forAll.checked ? 'true' : 'false');
        },
      },
    });
    body.appendChild(h('div', { class: 'ios-toggle-row' },
      forAll,
      h('span', { text: '对本批全部 ' + count + ' 个文件使用此选择' }),
      forAllSwitch,
    ));
    const chosen = () => {
      // Read the option, not the reflection: a radio built with `attrs.value`
      // carries the strategy on its attribute, and only a real input mirrors
      // that onto `.value`. Falling back keeps the answer correct either way.
      const hit = radios.find((radio) => radio.checked);
      if (!hit) return 'overwrite';
      const value = hit.value || (typeof hit.getAttribute === 'function' ? hit.getAttribute('value') : '');
      return value || 'overwrite';
    };
    // The footer is a factory: dialog() drops an empty footer, so buttons added
    // after it returns would land in a detached node.
    const dlg = dialog({
      title: '有同名文件',
      description: '这一批里有文件和当前文件夹重名。',
      body,
      onClose: () => finish(null),
      footer: (handle) => [
        h('button', { class: 'btn', attrs: { type: 'button' }, text: '取消上传', on: { click: () => handle.close() } }),
        h('span', { class: 'push' }),
        h('button', {
          class: 'btn btn-primary', attrs: { type: 'button' }, text: '继续上传',
          on: { click: () => { finish(chosen()); handle.close(); } },
        }),
      ],
    });
    mountAllGlass(body);
    closeDialog = () => dlg.close();
    // An already-cancelled walk never gets to ask: resolve null and leave the
    // dialog unopened rather than flashing a question nobody is waiting for.
    if (opts.signal && opts.signal.aborted) { finish(null); dlg.close(); return; }
    if (typeof opts.onOpen === 'function') {
      try { opts.onOpen(closeDialog); } catch { /* the question still works */ }
    }
    if (opts.signal && typeof opts.signal.addEventListener === 'function') {
      const onAbort = () => { finish(null); closeDialog(); };
      opts.signal.addEventListener('abort', onAbort, { once: true });
      detachAbort = () => opts.signal.removeEventListener('abort', onAbort);
    }
  });
}

export async function uploadFiles(uploader, files) {
  // The gesture captured an uploader: once that account is gone, the pick and
  // the queue it would touch belong to a page that no longer exists.
  if (isRetired(uploader)) return;
  const route = store.state.route;
  if (route.name !== 'drive') {
    toast('请先回到某个文件夹再上传。', { type: 'warning' });
    return;
  }
  const parentId = route.folderId || null;
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;
  // One signal for the whole gesture: the list request, the conflict question
  // and the queue hand-off all stop together when the account is retired.
  const signal = accountSignal(uploader);
  try {
    // The visible page is deliberately incomplete. Check the target directory
    // before asking about collisions so an off-page name cannot be overwritten
    // without offering the same replace / keep-both / skip choice.
    const wsId = !parentId ? activeSharedWorkspaceId() : null;
    const payload = await request(
      '/nodes?parentId=' + encodeURIComponent(parentId || 'root') + '&kind=file' + (wsId ? '&workspace=' + encodeURIComponent(wsId) : ''),
      { signal, timeoutMs: 15000 },
    );
    if (isRetired(uploader)) return;
    const existing = new Map((payload.nodes || []).map((node) => [node.name, node]));
    const conflicts = conflictingNames(new Set(existing.keys()), list);
    if (!conflicts.size) { startUpload(uploader, list, parentId, null, existing); return; }
    const strategy = await askConflictStrategy(conflicts.size, false, { signal });
    if (isRetired(uploader)) return;
    if (!strategy) { toast('已取消这次上传。', { type: 'info', timeout: 2400 }); return; }
    startUpload(uploader, list, parentId, strategy, existing);
  } catch (error) {
    // A retired account gets no toast: it would surface in the next account.
    if (isRetired(uploader) || isAbort(error)) return;
    toast('无法检查同名文件，本次上传尚未开始。', { type: 'error', detail: error.message });
  }
}

/** How many names in the batch were already taken before the upload started. */
function wasTakenCount(list, existing) {
  let count = 0;
  for (const file of list) if (file && existing.has(file.name)) count += 1;
  return count;
}

/** Queues the batch, watches it, and reports what the conflict strategy did. */
function startUpload(uploader, list, parentId, strategy, existing) {
  if (isRetired(uploader)) return;
  // Hand the whole list to the scheduler: it keeps UPLOAD_CONCURRENCY transfers
  // in flight and refills a slot as soon as one settles, so dropping 200 files
  // no longer means 200 parallel requests.
  const wsId = !parentId ? activeSharedWorkspaceId() : null;
  const tasks = uploader.enqueueAll(list, parentId, strategy, wsId ? { workspaceId: wsId } : {});
  // A finished upload has no reason to keep a filesystem handle alive: the
  // entry is what the next page would offer to resume.
  for (const task of tasks) {
    task.on('state', (event) => {
      // A task row settled after the account died must not be matched against
      // this session's list or delete a handle the next account now owns.
      if (isRetired(uploader)) return;
      if (event.state !== 'done' && event.state !== 'canceled') return;
      try {
        forgetHandle({ name: task.name, size: task.size, lastModified: task.lastModified }, uploader.userId);
      } catch { /* a handle store that is gone must not break the task row */ }
    });
  }
  uploader.whenIdle().then(async () => {
    if (isRetired(uploader)) return;
    const settled = tasks.filter((task) => task.state === 'done');
    const failed = tasks.length - settled.length;
    // A skipped completion comes back as the node that was already there, so
    // "done, same name, same id" is a skip and "done, other name" is a rename —
    // both read off the response instead of being assumed from the strategy.
    const wasTaken = (task) => existing.has(task.name);
    const skipped = strategy === 'skip'
      ? settled.filter((task) => wasTaken(task) && task.node && task.node.id === existing.get(task.name).id).length
      : 0;
    const renamed = settled.filter((task) => wasTaken(task) && task.node && task.node.name && task.node.name !== task.name).length;
    let detail;
    if (strategy === 'overwrite' && wasTakenCount(list, existing)) {
      detail = '同名文件已更新为新版本，旧版本可在“历史版本”中恢复。';
    } else if (strategy === 'rename' && renamed) {
      detail = renamed + ' 个同名文件已自动重命名，两份都保留在列表中。';
    } else if (strategy === 'skip' && skipped) {
      detail = skipped + ' 个同名文件已跳过，原文件保持不动。';
    }
    const uploaded = settled.length - skipped;
    if (failed) {
      toast(uploaded + ' 个上传完成，' + failed + ' 个未完成（可在队列中重试）', { type: 'warning', detail });
    } else if (skipped) {
      toast('已上传 ' + uploaded + ' 个文件，' + skipped + ' 个同名文件已跳过', { type: 'success', detail });
    } else {
      toast('已上传 ' + uploaded + ' 个文件', { type: 'success', detail });
    }
    await runtime.refreshData();
  }).catch((error) => {
    // An ordinary abort is quiet; anything else is only reported while the
    // account that started the batch is still the live one.
    if (isRetired(uploader) || isAbort(error)) return;
    toast('上传结果未能汇总，请刷新页面查看。', { type: 'warning', detail: error && error.message });
  });
  toast('开始上传 ' + list.length + ' 个文件', { type: 'info', timeout: 1800 });
}

/**
 * Boot-time recovery for uploads the last page did not finish.
 *
 * Two different things are recovered, and the difference matters:
 *
 *   - finished rows come back as history (they carry no file, only a summary);
 *   - unfinished *sessions* stay alive on the server for 24 h, so they are
 *     claimed and offered as resumable. Where the browser kept a filesystem
 *     handle (showOpenFilePicker was used), resuming needs no interaction at
 *     all; otherwise the row asks for the file again and matches it by
 *     name + size + sha256.
 */
export function restoreUploads(uploader) {
  if (session.uploadsRestored) return;
  if (isRetired(uploader)) return;
  session.uploadsRestored = true;
  const interrupted = uploader.restore();
  claimResumables(uploader).then((claimed) => {
    // The boot recovery belongs to the account that started it: a late answer
    // must not toast into a page that already signed out or switched.
    if (isRetired(uploader)) return;
    if (claimed === 0) {
      if (interrupted > 0) {
        toast('上次有 ' + interrupted + ' 个上传未完成', {
          type: 'warning',
          detail: '浏览器不能保留文件本身，请重新选择文件上传。',
          timeout: 6000,
        });
      }
      return;
    }
    toast('有 ' + claimed + ' 个上传可以继续', {
      type: 'info',
      detail: '文件已在服务器上分段保存，点队列里的“继续”即可，不必重传。',
      timeout: 6000,
    });
  }).catch(() => { /* recovery is best-effort: a retired or failed pass is silent */ });
}

/** Matches stored handles to live sessions and parks them in the queue. */
async function claimResumables(uploader) {
  if (isRetired(uploader)) return 0;
  let records = [];
  try {
    // Handles are stored per account: reading another account's records would
    // offer a resume whose file can never match.
    records = await listHandles(uploader.userId);
  } catch {
    records = [];
  }
  if (isRetired(uploader)) return 0;
  const result = await uploader.claimSessions({
    match: (sessions) => matchSessions(sessions, records).map((hit) => ({
      ...hit,
      label: resumeLabel(hit.session),
    })),
    // Sessions without a stored handle still get a row: the label comes from the
    // session itself, so the user sees how much is already on the server.
    ratio: (session) => {
      const size = Number(session.size) || 0;
      return size > 0 ? receivedBytes(session) / size : 0;
    },
    onResume: (item) => resumeClaimed(uploader, item),
  });
  // The claim itself is an async stage: a list that lands after the account was
  // retired must not be counted as resumable in the page that follows.
  if (isRetired(uploader)) return 0;
  return Number(result && result.claimed) || 0;
}

/**
 * Starts one claimed session.
 *
 * Check the file before touching the session. A same-size file with different
 * bytes would combine incompatible chunks; the server would then discard
 * the whole partial upload on checksum failure.
 */
async function resumeClaimed(uploader, item) {
  if (isRetired(uploader)) return;
  const record = item.record || {};
  const session = item.session || {};
  const expected = String(session.sha256 || '').toLowerCase();
  const signal = accountSignal(uploader);
  const handle = item.chooseFile ? null : record.handle;
  let file;

  if (!expected && session.receivedChunks?.length) {
    toast('这次上传未记录文件校验值，无法安全继续。', {
      type: 'warning', detail: '请从原文件重新上传。现有分段未改动。',
    });
    return;
  }
  if (handle) {
    file = await fileFromHandle(record, handle);
    if (isRetired(uploader)) return;
    if (!file) {
      // Ask on a new click, since an awaited handle read may have consumed the
      // browser gesture required to open a file picker.
      item.chooseFile = true;
      toast('无法读取原来的文件。', {
        type: 'warning', detail: '请再次点“继续”，重新选择原文件。',
      });
      return;
    }
  } else {
    file = await pickResumeFile(signal);
    if (isRetired(uploader) || !file) return;
  }

  if (Number(file.size) !== Number(session.size) || (!expected && file.name !== session.name)) {
    if (handle) item.chooseFile = true;
    toast('选择的文件不匹配，无法继续这个上传。', { type: 'warning' });
    return;
  }
  let hash = '';
  if (expected) {
    try {
      hash = await sha256(file, { signal });
    } catch (error) {
      if (isRetired(uploader) || isAbort(error)) return;
      toast('无法校验本地文件，现有分段未改动。', { type: 'warning' });
      return;
    }
    if (isRetired(uploader)) return;
    if (hash !== expected) {
      if (handle) item.chooseFile = true;
      toast('文件内容不匹配，现有分段未改动。', {
        type: 'warning', detail: '请再次点“继续”，选择原文件。',
      });
      return;
    }
  }

  const task = uploader.enqueueResume(file, session, record.parentId ?? session.parentId ?? null, hash);
  if (!task || typeof task.on !== 'function') return;
  uploader.claimSessionRow(session.id);
  // forgetHandle expects the PLAIN resumeKey() and scopes it with the account
  // itself: record.key is already "${userId}:${plain}", so passing it here would
  // delete a double-scoped row and leave this account's real handle retained.
  const key = resumeKey(file);
  task.on('state', (event) => {
    if (isRetired(uploader)) return;
    if (event.state !== 'done' && event.state !== 'canceled') return;
    // An interrupted cancellation is a sign-out or a reload, not a finished
    // upload: the handle is exactly what the next page resumes from.
    if (event.interrupted) return;
    try { forgetHandle(key, uploader.userId); } catch { /* already gone */ }
  });
  if (isRetired(uploader)) return;
  toast('继续上传“' + session.name + '”', { type: 'info', timeout: 2000 });
}

/**
 * One-file picker used when a session has no stored handle.
 *
 * The gesture belongs to the account that asked for it: `signal` is that
 * account's lifetime. An abort (sign-out or account switch) removes the hidden
 * input and resolves null. File identity is checked by the caller, for both a
 * picked file and a remembered handle.
 */
function pickResumeFile(signal) {
  return new Promise((resolve) => {
    const input = h('input', {
      attrs: { type: 'file', style: 'position:fixed;left:-9999px;opacity:0', 'aria-hidden': 'true', tabindex: '-1' },
    });
    let settled = false;
    let detachAbort = null;
    let focusTimer = null;
    let onFocus = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
      if (onFocus && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus);
        onFocus = null;
      }
      if (detachAbort) { detachAbort(); detachAbort = null; }
      input.remove();
      resolve(value);
    };
    input.addEventListener('change', () => {
      // A dialog that reports after it was already settled (abort, cancel,
      // picker dismissal) must not speak a second time.
      if (settled) return;
      const file = (input.files && input.files[0]) || null;
      // The account can be retired while the OS dialog is open: drop the input
      // and stay silent rather than toast into the page that comes next.
      if (signal && signal.aborted) { finish(null); return; }
      finish(file);
    });
    input.addEventListener('cancel', () => finish(null));
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      onFocus = () => {
        if (settled || focusTimer) return;
        focusTimer = setTimeout(() => {
          focusTimer = null;
          if (!settled) finish(null);
        }, 600);
        if (focusTimer && typeof focusTimer.unref === 'function') focusTimer.unref();
      };
      window.addEventListener('focus', onFocus);
    }
    // Guard before opening too: a picker must not appear for a retired account,
    // and its input must not be left behind in the next account's document.
    if (signal && signal.aborted) { finish(null); return; }
    document.body.appendChild(input);
    if (signal && typeof signal.addEventListener === 'function') {
      const onAbort = () => finish(null);
      signal.addEventListener('abort', onAbort, { once: true });
      detachAbort = () => signal.removeEventListener('abort', onAbort);
    }
    input.click();
  });
}